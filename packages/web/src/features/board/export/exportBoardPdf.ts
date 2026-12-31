/**
 * Client-side board → PDF rasterizer (ADR-0159, issue 326).
 *
 * Mirrors the BurnChart export helper: dynamic-import html-to-image + jspdf so
 * neither lands in the main bundle, rasterize the off-screen `BoardPrintLayout`
 * node once, then slice the single tall bitmap into A4-landscape page bands. We
 * paginate the bitmap rather than re-rendering per page so a 200-card board
 * stays well under the 5s target — one rasterize, N cheap canvas slices.
 *
 * A selectable invisible-text layer is stamped over the raster on every page
 * (ADR-0289, issue 1687): the opt-in `data-print-text` runs from BoardPrintLayout
 * (masthead, columns, lanes, cards, footer) are re-projected to PDF points so the
 * export is searchable/selectable and screen-reader-perceivable.
 */

import {
  collectPrintTextRuns,
  setPrintDocumentMetadata,
  stampTextLayerForPage,
} from '../../export/pdfTextLayer';
import { keepBoxes, planPageSlices } from '../../export/pageSlices';
import { dispatchPrintViaIframe } from '../../export/printPdf';

/**
 * Where the finished PDF goes (issue 1971, parity with the schedule's #1970).
 * `print` sends the SAME bytes to the print dialog; it never forks the render.
 */
export type BoardExportDestination = 'download' | 'print';

/** Rasterizer sampling ratio — CSS px × this = source image px (crisp card text). */
const PIXEL_RATIO = 2;

/** Load a data-URL into an HTMLImageElement, resolving once decoded. */
function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode board snapshot'));
    img.src = dataUrl;
  });
}

export interface ExportBoardPdfOptions {
  /** Download file name, including the `.pdf` extension. */
  fileName: string;
  /** `download` (default) saves a file; `print` dispatches the same bytes to the print dialog. */
  destination?: BoardExportDestination;
  /**
   * Move page breaks up so they fall between blocks. Off by default: a board's tall
   * columns leave no good place to cut, so it slices at fixed page height.
   */
  keepBlocks?: boolean;
}

/** Minimal jsPDF surface the terminal step needs (the library is dynamically imported). */
interface FinalizablePdf {
  output: (type: string) => unknown;
  save: (name: string) => void;
  autoPrint?: () => void;
}

/**
 * Run the PDF's terminal action. `destination` selects ONLY this last step: `download`
 * is `pdf.save` (unchanged); `print` embeds `autoPrint()` BEFORE the blob is read, so
 * the bytes are identical to the download plus the auto-print action, then hands the
 * blob to a hidden iframe. No blob/createObjectURL (jsdom) → nothing to dispatch.
 */
function finalizePdf(
  pdf: FinalizablePdf,
  fileName: string,
  destination: BoardExportDestination,
): void {
  if (destination !== 'print') {
    pdf.save(fileName);
    return;
  }
  if (typeof pdf.autoPrint === 'function') pdf.autoPrint();
  try {
    const blob = pdf.output('blob') as Blob;
    if (blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      dispatchPrintViaIframe(URL.createObjectURL(blob));
    }
  } catch {
    /* jsdom / mock: no real blob — nothing to print. */
  }
}

/**
 * Rasterize `node` and save (or print) a paginated A4-landscape PDF. Throws if the snapshot
 * cannot be produced (the caller surfaces a toast); nothing is persisted, so a
 * retry is the only recovery.
 */
export async function exportBoardPdf(
  node: HTMLElement,
  { fileName, destination = 'download', keepBlocks = false }: ExportBoardPdfOptions,
): Promise<void> {
  const { toPng } = await import('html-to-image');
  const { jsPDF } = await import('jspdf');

  // pixelRatio 2 keeps card text crisp in the deck; backgroundColor is left to
  // the node's own `bg-white` so the rasterizer captures a clean white page.
  const dataUrl = await toPng(node, { pixelRatio: PIXEL_RATIO });
  const img = await loadImage(dataUrl);

  // html-to-image shrinks a canvas past 16384 px, so a very tall layout is sampled
  // below PIXEL_RATIO: measure what it actually used. (0 width = not laid out.)
  const cssWidth = node.getBoundingClientRect().width;
  const ratio = cssWidth > 0 ? img.width / cssWidth : PIXEL_RATIO;

  const pdf = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();

  // Selectable text layer (ADR-0289): collect opt-in runs once; set title/language.
  const textRuns = collectPrintTextRuns(node);
  setPrintDocumentMetadata(pdf, { title: fileName.replace(/\.pdf$/i, '') });

  // Scale the bitmap to the page width; one page covers `pageImgH` source pixels.
  const scale = pageW / img.width;
  const pageImgH = pageH / scale;

  // Single page: place the whole image (height ≤ one page) without slicing.
  if (img.height <= pageImgH + 1) {
    pdf.addImage(dataUrl, 'PNG', 0, 0, pageW, img.height * scale);
    stampTextLayerForPage(pdf, textRuns, ratio, {
      srcX: 0,
      srcY: 0,
      srcW: img.width,
      srcH: img.height,
      destX: 0,
      destY: 0,
      scale,
    });
    finalizePdf(pdf, fileName, destination);
    return;
  }

  // Multi-page: slice the tall bitmap into page-height bands via an offscreen
  // canvas, one jsPDF page per band.
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    // No 2D context (e.g. headless without canvas) — fall back to a single
    // oversized page rather than failing the export outright.
    pdf.addImage(dataUrl, 'PNG', 0, 0, pageW, img.height * scale);
    stampTextLayerForPage(pdf, textRuns, ratio, {
      srcX: 0,
      srcY: 0,
      srcW: img.width,
      srcH: img.height,
      destX: 0,
      destY: 0,
      scale,
    });
    finalizePdf(pdf, fileName, destination);
    return;
  }

  const boxes = keepBlocks ? keepBoxes(node, ratio) : [];
  const slices = planPageSlices(img.height, pageImgH, boxes);
  slices.forEach(({ offset, height: sliceH }, page) => {
    canvas.width = img.width;
    canvas.height = sliceH;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, offset, img.width, sliceH, 0, 0, img.width, sliceH);
    const sliceUrl = canvas.toDataURL('image/png');
    if (page > 0) pdf.addPage();
    pdf.addImage(sliceUrl, 'PNG', 0, 0, pageW, sliceH * scale);
    stampTextLayerForPage(pdf, textRuns, ratio, {
      srcX: 0,
      srcY: offset,
      srcW: img.width,
      srcH: sliceH,
      destX: 0,
      destY: 0,
      scale,
    });
  });

  finalizePdf(pdf, fileName, destination);
}

/** Build a filesystem-safe export file name: `board-<slug>-<yyyy-mm-dd>.pdf`. */
export function boardPdfFileName(projectName: string, isoDate: string): string {
  const slug =
    projectName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      // The collapse above leaves at most one leading/trailing '-', so a
      // quantifier-free trim suffices — avoids the start-unanchored `-+$`
      // half of `/^-+|-+$/g`, which backtracks super-linearly (S5852).
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'board';
  const day = isoDate.slice(0, 10);
  return `board-${slug}-${day}.pdf`;
}
