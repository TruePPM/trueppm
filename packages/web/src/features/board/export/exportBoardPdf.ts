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
import { dispatchPrintViaIframe } from '../../export/printPdf';

/**
 * Where the finished PDF goes (issue 1971, parity with the schedule's #1970).
 * `print` sends the SAME bytes to the print dialog; it never forks the render.
 */
export type BoardExportDestination = 'download' | 'print';

/** Rasterizer sampling ratio — CSS px × this = source image px (crisp card text). */
const PIXEL_RATIO = 2;

/** A block that a page break must not cross, in source-image px. */
export interface KeepBox {
  top: number;
  height: number;
}

/**
 * Cut a tall bitmap into page bands, moving each cut up to the top of whatever block it
 * would otherwise slice through. A block over half a page is a container (or cannot be
 * kept whole), so it does not move the cut.
 */
export function planPageSlices(
  imgH: number,
  pageH: number,
  boxes: readonly KeepBox[],
): { offset: number; height: number }[] {
  const atomic = boxes.filter((b) => b.height <= pageH / 2);
  const slices: { offset: number; height: number }[] = [];
  let offset = 0;
  while (offset < imgH) {
    let end = Math.min(offset + pageH, imgH);
    if (end < imgH) {
      let cut = end;
      let crossing: KeepBox | undefined;
      while ((crossing = atomic.find((b) => b.top < cut && b.top + b.height > cut))) {
        cut = crossing.top;
      }
      if (cut > offset) end = cut;
    }
    slices.push({ offset, height: end - offset });
    offset = end;
  }
  return slices;
}

/** The blocks of a print surface to keep whole; a heading is kept with what follows it. */
function keepBoxes(node: HTMLElement, ratio: number): KeepBox[] {
  const rootTop = node.getBoundingClientRect().top;
  const els = Array.from(
    node.querySelectorAll<HTMLElement>('[data-print-text], [data-print-keep]'),
  );
  return els.flatMap((el, i) => {
    const r = el.getBoundingClientRect();
    if (r.height <= 0) return [];
    const next = el.dataset.printText === 'heading' ? els[i + 1]?.getBoundingClientRect() : null;
    const bottom = next ? Math.max(r.bottom, next.bottom) : r.bottom;
    return [{ top: (r.top - rootTop) * ratio, height: (bottom - r.top) * ratio }];
  });
}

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
  { fileName, destination = 'download' }: ExportBoardPdfOptions,
): Promise<void> {
  const { toPng } = await import('html-to-image');
  const { jsPDF } = await import('jspdf');

  // pixelRatio 2 keeps card text crisp in the deck; backgroundColor is left to
  // the node's own `bg-white` so the rasterizer captures a clean white page.
  const dataUrl = await toPng(node, { pixelRatio: PIXEL_RATIO });
  const img = await loadImage(dataUrl);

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
    stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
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
    stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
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

  const slices = planPageSlices(img.height, pageImgH, keepBoxes(node, PIXEL_RATIO));
  slices.forEach(({ offset, height: sliceH }, page) => {
    canvas.width = img.width;
    canvas.height = sliceH;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, offset, img.width, sliceH, 0, 0, img.width, sliceH);
    const sliceUrl = canvas.toDataURL('image/png');
    if (page > 0) pdf.addPage();
    pdf.addImage(sliceUrl, 'PNG', 0, 0, pageW, sliceH * scale);
    stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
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
