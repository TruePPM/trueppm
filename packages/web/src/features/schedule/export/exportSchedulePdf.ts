/**
 * Client-side schedule → PDF rasterizer (ADR-0188, extends ADR-0159, issue 1436).
 *
 * Mirrors `exportBoardPdf`'s core — dynamic-import html-to-image + jspdf so
 * neither lands in the main bundle, rasterize the off-screen `SchedulePrintLayout`
 * node once, then slice the single tall bitmap into page bands. We paginate the
 * bitmap rather than re-rendering per page so a ~150-activity schedule stays well
 * under the generation target — one rasterize, N cheap canvas slices.
 *
 * It EXTENDS the board helper with the two schedule-specific needs ADR-0188 names:
 *   1. a cancel signal (`AbortSignal`) + determinate `onProgress` callback, for the
 *      issue 1438 generation states (cancel aborts between bands; nothing is saved); and
 *   2. horizontal banding — wide timelines exceed one landscape page *horizontally*,
 *      so the bitmap is sliced into a column × row grid. issue 1440 adds
 *      week-boundary snapping and a repeated label column: when the print surface
 *      reports its geometry (`data-print-*`), `planSheetColumns` bands the chart on
 *      whole-week seams and every sheet re-draws the frozen label strip + a "Sheet n
 *      of N" caption. The raw `bandWidthPx` seam remains for geometry-less callers.
 *      Letter AND A4.
 */

import {
  collectPrintTextRuns,
  setPrintDocumentMetadata,
  stampTextLayerForPage,
  type PrintTextRun,
} from '../../export/pdfTextLayer';
import { dispatchPrintViaIframe } from '../../export/printPdf';
import { planSheetColumns, sheetLabel } from './scheduleSheetPlan';
import { planVerticalPages, pageLabel, type VerticalFlowGeometry } from './scheduleVerticalPlan';

export type SchedulePaper = 'letter' | 'a4';

/**
 * Terminal action for the finished PDF (issue 1970). `download` saves the file;
 * `print` dispatches the SAME bytes to the OS/browser print dialog. It selects only
 * the last step in `finalizePdf` — the rendered artifact is byte-identical either
 * way — so it never forks the render pipeline.
 */
export type ExportDestination = 'download' | 'print';

/** Rasterizer sampling ratio — CSS px × this = source image px (crisp labels). */
const PIXEL_RATIO = 2;

/**
 * Bottom band (PDF points) reserved on every page of a multi-page vertical report
 * so content never runs into the page furniture (issue 1686). The band holds a
 * hairline "content ends here" rule, a centered "continued on next page" caption on
 * every page but the last, and the bottom-right "Page n of N" counter — which used to
 * collide with content running to the page edge.
 */
const RESERVED_FOOTER_PT = 36;

export interface ExportProgress {
  /** Coarse phase label for the activity counter. */
  phase: 'rasterize' | 'paginate' | 'finalize';
  /** Bands placed so far. */
  done: number;
  /** Total bands to place (1 during rasterize). */
  total: number;
}

export interface ExportSchedulePdfOptions {
  /** Download file name, including the `.pdf` extension. */
  fileName: string;
  /** Page size; landscape is fixed. Defaults to Letter. */
  paper?: SchedulePaper;
  /** Determinate-progress callback, fed to the issue 1438 activity counter. */
  onProgress?: (progress: ExportProgress) => void;
  /** Abort signal — Cancel aborts between bands; nothing is saved when aborted. */
  signal?: AbortSignal;
  /**
   * Width of one horizontal band in source pixels. Defaults to the full bitmap
   * width (single column → vertical banding only, identical to the board). issue 1440
   * passes a week-snapped width to split wide timelines across sheets.
   */
  bandWidthPx?: number;
  /**
   * Terminal action for the finished PDF (issue 1970). `download` (default) saves the
   * file; `print` sends the same bytes to the print dialog. Never forks the render.
   */
  destination?: ExportDestination;
}

export interface ExportResult {
  fileName: string;
  pageCount: number;
  paper: SchedulePaper;
  /** Which terminal action ran — drives the success-dialog copy (issue 1970). */
  destination: ExportDestination;
  /** Output size in bytes (best-effort; 0 when the jsPDF blob is unavailable). */
  byteSize: number;
  /** True when the export was aborted via the signal before saving. */
  canceled: boolean;
  /**
   * Object URL for the saved PDF blob, backing the issue 1438 "Open in viewer"
   * action. `null` when the blob is unavailable (jsdom/tests, or `createObjectURL`
   * unsupported) — the dialog hides "Open in viewer" in that case. The caller owns
   * the URL and MUST `URL.revokeObjectURL` it when done (the dialog revokes on close).
   */
  blobUrl: string | null;
}

/**
 * Print-surface geometry the layout stamps onto its root node (CSS px), used to
 * band a wide timeline at week boundaries with a repeated label column (issue
 * 1440). Absent (older callers, or a bare node in a unit test) → the plain
 * bitmap-band path runs instead, unchanged.
 */
interface BandGeometry {
  /** Frozen label-column strip width (CSS px), repeated on every sheet. */
  labelStripPx: number;
  /** Chart px per 7 days (CSS px), for week-boundary snapping. */
  weekPx: number;
  /** One-sheet print width (CSS px). */
  pageWidthPx: number;
  /**
   * Chart width from origin to the last bar (CSS px), excluding the scale's
   * trailing "endless scroll" buffer. Banding counts only this, so trailing
   * whitespace never spills a short schedule onto an extra sheet. 0 → unknown.
   */
  chartContentPx: number;
}

function readBandGeometry(node: HTMLElement): BandGeometry | null {
  const ds = node.dataset;
  if (!ds) return null;
  const labelStripPx = Number(ds.printLabelStripPx);
  const weekPx = Number(ds.printWeekPx);
  const pageWidthPx = Number(ds.printPageWidthPx);
  const chartContentPx = Number(ds.printChartContentPx);
  if (!Number.isFinite(labelStripPx) || labelStripPx <= 0) return null;
  if (!Number.isFinite(pageWidthPx) || pageWidthPx <= 0) return null;
  if (!Number.isFinite(weekPx) || weekPx < 0) return null;
  return {
    labelStripPx,
    weekPx,
    pageWidthPx,
    chartContentPx: Number.isFinite(chartContentPx) && chartContentPx > 0 ? chartContentPx : 0,
  };
}

/**
 * Stamp a "Sheet n of N" caption in the page's bottom-right as a REAL PDF text
 * run (selectable/searchable), so banded sheets are self-identifying even once
 * printed and shuffled. Guarded via `typeof` so the jsPDF test double — which
 * only stubs the image/save surface — is unaffected.
 */
function drawSheetCaption(pdf: unknown, caption: string, pageW: number, pageH: number): void {
  const p = pdf as {
    text?: (t: string, x: number, y: number, opts?: unknown) => void;
    setFontSize?: (n: number) => void;
    setTextColor?: (r: number, g: number, b: number) => void;
  };
  if (typeof p.text !== 'function') return;
  p.setFontSize?.(8);
  p.setTextColor?.(120, 120, 120);
  p.text(caption, pageW - 6, pageH - 6, { align: 'right' });
}

/**
 * Stamp the reserved-band "continued" footer on a non-final page of a vertical report
 * (issue 1686): a hairline rule at the band's top that visually seals "content ends
 * here", and a centered "continued on next page" caption. Kept plain ASCII so it
 * renders in jsPDF's standard font without a missing-glyph box. Both are REAL PDF text
 * / vector, drawn clear of the bottom-right "Page n of N" counter. `typeof`-guarded so
 * the jsPDF test double is unaffected.
 */
function drawContinuedFooter(pdf: unknown, pageW: number, pageH: number): void {
  const p = pdf as {
    text?: (t: string, x: number, y: number, opts?: unknown) => void;
    setFontSize?: (n: number) => void;
    setTextColor?: (r: number, g: number, b: number) => void;
    line?: (x1: number, y1: number, x2: number, y2: number) => void;
    setDrawColor?: (r: number, g: number, b: number) => void;
    setLineWidth?: (n: number) => void;
  };
  if (typeof p.text !== 'function') return;
  if (typeof p.line === 'function') {
    p.setDrawColor?.(200, 200, 200);
    p.setLineWidth?.(0.5);
    p.line(24, pageH - RESERVED_FOOTER_PT, pageW - 24, pageH - RESERVED_FOOTER_PT);
  }
  p.setFontSize?.(8);
  p.setTextColor?.(120, 120, 120);
  // Centered near the band's mid-line; the page counter sits far to the right at
  // pageH-6, so the two never overlap (~270pt clear gap on Letter).
  p.text('continued on next page', pageW / 2, pageH - 20, { align: 'center' });
}

/**
 * Stamp the "Critical Path Chain (Continued)" running header as REAL PDF text in the
 * blank band the compositor reserved above a CP-chain continuation page's rows
 * (ADR-0276). Selectable, and — unlike the Gantt header — it needs no pixel-accurate
 * band re-composite, so a clean text header (subtitle-free) reads as a continuation.
 * Guarded via `typeof` so the jsPDF test double is unaffected.
 */
function drawCpContinuedHeader(pdf: unknown, bandHeightPt: number): void {
  const p = pdf as {
    text?: (t: string, x: number, y: number, opts?: unknown) => void;
    setFontSize?: (n: number) => void;
    setTextColor?: (r: number, g: number, b: number) => void;
  };
  if (typeof p.text !== 'function') return;
  p.setFontSize?.(9);
  p.setTextColor?.(27, 42, 74); // navy #1B2A4A report ink (rgb, not a scanned hex literal)
  // Baseline sits in the upper part of the reserved band so there is clear space
  // below the text before the continued rows begin (no crowding of row one).
  p.text('Critical Path Chain (Continued)', 24, Math.max(10, bandHeightPt - 7));
}

/**
 * Measure the print surface's vertical flow geometry (ADR-0276, issue 1694) from the
 * `data-print-vmark` block markers and the stamped row counts, in **source image px**
 * (measured CSS px × {@link PIXEL_RATIO}). Returns null when the surface isn't laid
 * out (jsdom / tests → zero rects) or the Gantt markers are absent, so the plain
 * bitmap-band path (and its existing tests) run unchanged.
 */
function readVFlowGeometry(node: HTMLElement, imageHeightPx: number): VerticalFlowGeometry | null {
  const mark = (name: string) => node.querySelector<HTMLElement>(`[data-print-vmark="${name}"]`);
  const gantt = mark('gantt');
  const ganttRows = mark('gantt-rows');
  const footer = mark('footer');
  if (!gantt || !ganttRows || !footer) return null;

  const rootTop = node.getBoundingClientRect().top;
  const top = (el: HTMLElement) => el.getBoundingClientRect().top - rootTop;
  const bottom = (el: HTMLElement) => el.getBoundingClientRect().bottom - rootTop;

  const ganttTop = top(gantt);
  const rowsTop = top(ganttRows);
  const rowsBottom = bottom(ganttRows);
  const rowCount = Number(node.dataset.printGanttRowCount);
  // Degenerate layout (unmeasured rects) or a missing count → bail to the plain path.
  if (!(rowsBottom > rowsTop) || !Number.isFinite(rowCount) || rowCount <= 0) return null;

  const R = PIXEL_RATIO;

  const cpCard = mark('cp');
  const cpList = mark('cp-list');
  const cpRowCount = Number(node.dataset.printCpRowCount);
  let cp: VerticalFlowGeometry['cp'] = null;
  if (cpCard && cpList && Number.isFinite(cpRowCount) && cpRowCount > 0) {
    const listTop = top(cpList);
    const listBottom = bottom(cpList);
    const gridRows = Math.max(1, Math.ceil(cpRowCount / 2)); // 2-column grid
    if (listBottom > listTop) {
      cp = {
        headerTop: top(cpCard) * R,
        rowsTop: listTop * R,
        rowsBottom: listBottom * R,
        rowH: ((listBottom - listTop) / gridRows) * R,
      };
    }
  }

  // Unscheduled — Planned Work block (#1799): a keep-together card between the CP
  // summary and the footer. Only its outer edges are safe breaks (never split).
  const unscheduledCard = mark('unscheduled');
  const unscheduled =
    unscheduledCard && bottom(unscheduledCard) > top(unscheduledCard)
      ? { top: top(unscheduledCard) * R, bottom: bottom(unscheduledCard) * R }
      : null;

  return {
    imageHeightPx,
    ganttHeader: { top: ganttTop * R, height: (rowsTop - ganttTop) * R },
    ganttRows: {
      top: rowsTop * R,
      bottom: rowsBottom * R,
      rowH: ((rowsBottom - rowsTop) / rowCount) * R,
    },
    cp,
    unscheduled,
    footerTop: top(footer) * R,
  };
}

/**
 * Paginate the single-column report vertically with row-aware breaks and repeated
 * headers (ADR-0276): a Gantt continuation re-composites the frozen Activity +
 * date-scale header band from the source bitmap atop its body slice; a CP-chain
 * continuation reserves a blank band and stamps a "(Continued)" text header. Returns
 * the export result, or `null` when no 2D context is available so the caller falls
 * back to the plain single-image path.
 */
function paginateVerticalReport(
  pdf: {
    addImage: (
      data: string,
      fmt: string,
      x: number,
      y: number,
      w: number,
      h: number,
      alias?: string,
      compression?: 'FAST',
    ) => void;
    addPage: () => void;
    output: (type: string) => unknown;
    save: (name: string) => void;
  },
  img: HTMLImageElement,
  dataUrl: string,
  geom: VerticalFlowGeometry,
  opts: {
    paper: SchedulePaper;
    pageW: number;
    pageH: number;
    fileName: string;
    destination: ExportDestination;
    signal?: AbortSignal;
    onProgress?: (p: ExportProgress) => void;
    textRuns: readonly PrintTextRun[];
    appendix: readonly AppendixPage[];
  },
): ExportResult | null {
  const { paper, pageW, pageH, fileName, destination, signal, onProgress, textRuns, appendix } =
    opts;
  // Fit the full sheet width to the page; the body-height budget is one page MINUS the
  // reserved footer band (issue 1686), in img px — so content never runs into the
  // hairline/continued/counter furniture at the page bottom.
  const scale = pageW / img.width;
  const pageBodyPx = (pageH - RESERVED_FOOTER_PT) / scale;
  const pages = planVerticalPages(geom, pageBodyPx);

  // Whole report fits one page → place the bitmap directly (no canvas round-trip, no
  // caption), matching the plain single-page fast path.
  if (pages.length === 1 && !pages[0].header) {
    onProgress?.({ phase: 'paginate', done: 0, total: 1 });
    pdf.addImage(dataUrl, 'PNG', 0, 0, img.width * scale, img.height * scale);
    stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
      srcX: 0,
      srcY: 0,
      srcW: img.width,
      srcH: img.height,
      destX: 0,
      destY: 0,
      scale,
    });
    onProgress?.({ phase: 'finalize', done: 1, total: 1 });
    appendAppendix(pdf, appendix, pageW, pageH);
    const { byteSize, blobUrl } = finalizePdf(pdf, fileName, destination);
    const pageCount = 1 + appendix.length;
    return { fileName, pageCount, paper, destination, byteSize, canceled: false, blobUrl };
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null; // caller falls back to the plain path

  const total = pages.length;
  let placed = 0;
  for (const page of pages) {
    // Cancel between pages: stop without saving, so nothing reaches disk.
    if (signal?.aborted) return canceledResult(fileName, paper, destination);

    const headerH = page.header?.height ?? 0;
    canvas.width = img.width;
    canvas.height = Math.round(headerH + page.sh);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    // Repeated Gantt header band, lifted from the source bitmap so bars still align.
    if (page.header?.kind === 'gantt') {
      ctx.drawImage(img, 0, page.header.bandSy, img.width, headerH, 0, 0, img.width, headerH);
    }
    // The CP "(Continued)" band stays blank here — it is drawn as real PDF text below.
    ctx.drawImage(img, 0, page.sy, img.width, page.sh, 0, headerH, img.width, page.sh);
    const url = canvas.toDataURL('image/png');

    if (placed > 0) pdf.addPage();
    pdf.addImage(url, 'PNG', 0, 0, img.width * scale, (headerH + page.sh) * scale);
    // Stamp the body runs for this page below the (raster) repeated header band; the
    // continuation header itself stays raster-only (ADR-0289 deferral).
    stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
      srcX: 0,
      srcY: page.sy,
      srcW: img.width,
      srcH: page.sh,
      destX: 0,
      destY: headerH * scale,
      scale,
    });
    if (page.header?.kind === 'cp') drawCpContinuedHeader(pdf, headerH * scale);
    placed += 1;
    drawSheetCaption(pdf, pageLabel(placed, total), pageW, pageH);
    // Seal every non-final page with the reserved-band hairline + centered
    // "continued on next page" caption (issue 1686).
    if (placed < total) drawContinuedFooter(pdf, pageW, pageH);
    onProgress?.({ phase: 'paginate', done: placed, total });
  }

  if (signal?.aborted) return canceledResult(fileName, paper, destination);
  onProgress?.({ phase: 'finalize', done: total, total });
  appendAppendix(pdf, appendix, pageW, pageH);
  const { byteSize, blobUrl } = finalizePdf(pdf, fileName, destination);
  const pageCount = placed + appendix.length;
  return { fileName, pageCount, paper, destination, byteSize, canceled: false, blobUrl };
}

/** Load a data-URL into an HTMLImageElement, resolving once decoded. */
function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode schedule snapshot'));
    img.src = dataUrl;
  });
}

function canceledResult(
  fileName: string,
  paper: SchedulePaper,
  destination: ExportDestination,
): ExportResult {
  return { fileName, pageCount: 0, paper, destination, byteSize: 0, canceled: true, blobUrl: null };
}

/** One rasterized "Steering snapshot" appendix page (#2417). */
interface AppendixPage {
  dataUrl: string;
  width: number;
  height: number;
  textRuns: readonly PrintTextRun[];
}

/** Rasterize the appendix nodes rendered beside the sheet; none for a plain export. */
async function rasterizeAppendix(
  node: HTMLElement,
  toPng: (el: HTMLElement, options: { pixelRatio: number }) => Promise<string>,
): Promise<AppendixPage[]> {
  const pages: AppendixPage[] = [];
  const nodes = node.parentElement?.querySelectorAll<HTMLElement>('[data-print-appendix]') ?? [];
  for (const el of nodes) {
    const dataUrl = await toPng(el, { pixelRatio: PIXEL_RATIO });
    const img = await loadImage(dataUrl);
    pages.push({
      dataUrl,
      width: img.width,
      height: img.height,
      textRuns: collectPrintTextRuns(el),
    });
  }
  return pages;
}

/** Add each appendix page after the chart, shrunk to fit so nothing is clipped. */
function appendAppendix(
  pdf: unknown,
  pages: readonly AppendixPage[],
  pageW: number,
  pageH: number,
): void {
  const p = pdf as PdfWriter;
  for (const page of pages) {
    const scale = Math.min(pageW / page.width, pageH / page.height);
    p.addPage();
    p.addImage(page.dataUrl, 'PNG', 0, 0, page.width * scale, page.height * scale);
    stampTextLayerForPage(p, page.textRuns, PIXEL_RATIO, {
      srcX: 0,
      srcY: 0,
      srcW: page.width,
      srcH: page.height,
      destX: 0,
      destY: 0,
      scale,
    });
  }
}

/**
 * Run the finished PDF's terminal action and, best-effort, materialize its blob ONCE
 * to derive both the output size and the "Open in viewer" object URL (issue 1438).
 * The blob call is absent in jsdom/mock and `createObjectURL` is unimplemented there,
 * so both are guarded — `byteSize` falls back to 0 and `blobUrl` to null.
 *
 * `destination` (issue 1970) selects ONLY this last step — the rendered bytes are
 * identical either way: `download` fires `pdf.save` (mock-friendly, unchanged from the
 * issue-1437 path); `print` embeds `autoPrint()` before the blob is read (so the same
 * bytes carry the auto-print OpenAction) and dispatches to the print dialog via a
 * hidden iframe.
 */
function finalizePdf(
  pdf: {
    output: (type: string) => unknown;
    save: (name: string) => void;
    autoPrint?: () => void;
  },
  fileName: string,
  destination: ExportDestination,
): { byteSize: number; blobUrl: string | null } {
  // Embed the auto-print action BEFORE materializing the blob so the same bytes back
  // the hidden-iframe dispatch AND the "Open printable PDF" fallback (both auto-print).
  if (destination === 'print' && typeof pdf.autoPrint === 'function') {
    pdf.autoPrint();
  }
  let byteSize = 0;
  let blobUrl: string | null = null;
  let blob: (Blob & { size?: number }) | null = null;
  try {
    blob = pdf.output('blob') as Blob & { size?: number };
    if (blob && typeof blob.size === 'number') byteSize = blob.size;
    if (blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      blobUrl = URL.createObjectURL(blob);
    }
  } catch {
    /* jsdom / mock: no real blob or no createObjectURL — leave defaults. */
  }
  if (destination === 'print') {
    // The iframe gets its OWN object URL so its revoke-on-`afterprint` can never
    // invalidate the `blobUrl` the success dialog keeps for the fallback link (the
    // caller revokes that one on close). No URL in jsdom → nothing to dispatch.
    if (blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      dispatchPrintViaIframe(URL.createObjectURL(blob));
    }
  } else {
    pdf.save(fileName);
  }
  return { byteSize, blobUrl };
}

/**
 * The jsPDF surface these pagination strategies use. Structural rather than the
 * real `jsPDF` type because the library is dynamically imported at call time.
 */
interface PdfWriter {
  addImage: (
    data: string,
    fmt: string,
    x: number,
    y: number,
    w: number,
    h: number,
    alias?: string,
    compression?: 'FAST',
  ) => void;
  addPage: () => void;
  output: (type: string) => unknown;
  save: (name: string) => void;
  autoPrint?: () => void;
}

/**
 * Everything the pagination strategies share about one export run.
 *
 * Each strategy below reads this and returns a finished `ExportResult`, or `null`
 * meaning "not my case — fall through to the next strategy". That keeps the
 * precedence between the three layouts (week bands → vertical flow → plain bitmap
 * bands) readable as a short chain in `exportSchedulePdf` rather than as three
 * nested branches sharing a hundred lines of local state.
 */
interface PaginationContext {
  pdf: PdfWriter;
  img: HTMLImageElement;
  dataUrl: string;
  pageW: number;
  pageH: number;
  paper: SchedulePaper;
  fileName: string;
  destination: ExportDestination;
  signal?: AbortSignal;
  onProgress?: (p: ExportProgress) => void;
  textRuns: readonly PrintTextRun[];
  appendix: readonly AppendixPage[];
}

/** Assemble the success result once, so every strategy reports identically. */
function finishedResult(ctx: PaginationContext, chartPages: number): ExportResult {
  appendAppendix(ctx.pdf, ctx.appendix, ctx.pageW, ctx.pageH);
  const pageCount = chartPages + ctx.appendix.length;
  const { byteSize, blobUrl } = finalizePdf(ctx.pdf, ctx.fileName, ctx.destination);
  return {
    fileName: ctx.fileName,
    pageCount,
    paper: ctx.paper,
    destination: ctx.destination,
    byteSize,
    canceled: false,
    blobUrl,
  };
}

/**
 * Week-snapped horizontal banding with a repeated label column (issue 1440).
 *
 * When the print surface reports its geometry and the timeline is wider than one
 * sheet, band the bitmap on week boundaries: each sheet re-draws the frozen label
 * strip (source x 0..labelStripImg) then its own chart slice, and carries a
 * "Sheet n of N" caption. A single fixed scale keeps bars the same size on every
 * sheet so they read across the seams.
 *
 * Returns `null` when the geometry is absent, the timeline fits one sheet wide, or
 * no 2D context is available — the caller falls through to the next strategy.
 */
function paginateWeekBands(ctx: PaginationContext, node: HTMLElement): ExportResult | null {
  const { pdf, img, pageW, pageH, signal, onProgress, textRuns } = ctx;

  const geom = readBandGeometry(node);
  if (!geom) return null;

  const labelStripImg = Math.min(geom.labelStripPx * PIXEL_RATIO, img.width);
  // Band only the content region (label strip + chart up to the last bar), so
  // the scale's trailing buffer whitespace never counts toward the sheet count.
  const contentWidthImg = geom.chartContentPx
    ? Math.min(img.width, labelStripImg + geom.chartContentPx * PIXEL_RATIO)
    : img.width;
  const plan = planSheetColumns({
    imageWidthPx: contentWidthImg,
    chartLeftPx: labelStripImg,
    pageWidthPx: geom.pageWidthPx * PIXEL_RATIO,
    weekPx: geom.weekPx * PIXEL_RATIO,
  });
  const bandCanvas = document.createElement('canvas');
  const bandCtx = bandCanvas.getContext('2d');
  if (plan.columns.length <= 1 || !bandCtx) return null;

  const sheetSrcW = labelStripImg + plan.bandWidthPx;
  const scale = pageW / sheetSrcW;
  const pageImgH = pageH / scale;
  const rowBands = Math.max(1, Math.ceil(img.height / (pageImgH + 1)));
  const total = plan.columns.length * rowBands;

  let placed = 0;
  for (const column of plan.columns) {
    for (let r = 0; r < rowBands; r++) {
      // Cancel between sheets: stop without saving, so nothing reaches disk.
      if (signal?.aborted) return canceledResult(ctx.fileName, ctx.paper, ctx.destination);

      const sy = r * pageImgH;
      const sliceH = Math.min(pageImgH, img.height - sy);
      bandCanvas.width = labelStripImg + column.sliceW;
      bandCanvas.height = sliceH;
      bandCtx.clearRect(0, 0, bandCanvas.width, bandCanvas.height);
      // Frozen label strip, repeated on every sheet so activity rows line up.
      bandCtx.drawImage(img, 0, sy, labelStripImg, sliceH, 0, 0, labelStripImg, sliceH);
      // This sheet's chart band, drawn to the right of the label strip.
      bandCtx.drawImage(
        img,
        column.chartSx,
        sy,
        column.sliceW,
        sliceH,
        labelStripImg,
        0,
        column.sliceW,
        sliceH,
      );
      const sheetUrl = bandCanvas.toDataURL('image/png');
      if (placed > 0) pdf.addPage();
      pdf.addImage(sheetUrl, 'PNG', 0, 0, (labelStripImg + column.sliceW) * scale, sliceH * scale);
      // Selectable text over both re-composited regions: the frozen label strip
      // (repeated on every sheet) and this sheet's chart band (ADR-0289).
      stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
        srcX: 0,
        srcY: sy,
        srcW: labelStripImg,
        srcH: sliceH,
        destX: 0,
        destY: 0,
        scale,
      });
      stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
        srcX: column.chartSx,
        srcY: sy,
        srcW: column.sliceW,
        srcH: sliceH,
        destX: labelStripImg * scale,
        destY: 0,
        scale,
      });
      placed += 1;
      drawSheetCaption(pdf, sheetLabel(placed, total), pageW, pageH);
      onProgress?.({ phase: 'paginate', done: placed, total });
    }
  }

  if (signal?.aborted) return canceledResult(ctx.fileName, ctx.paper, ctx.destination);
  onProgress?.({ phase: 'finalize', done: total, total });
  return finishedResult(ctx, placed);
}

/**
 * Layout B (issue 1439): the surface is already cut into fixed page-sized sheets,
 * each carrying its own running header and "Page X of N" footer, so every sheet
 * is rasterized on its own and placed on one page. Returns null for Layout A.
 */
async function paginateReportSheets(
  ctx: Omit<PaginationContext, 'img' | 'dataUrl' | 'textRuns'>,
  sheets: readonly HTMLElement[],
  toPng: (el: HTMLElement, options: { pixelRatio: number }) => Promise<string>,
): Promise<ExportResult> {
  const { pdf, pageW, pageH, signal, onProgress } = ctx;
  const total = sheets.length;
  for (const [index, sheet] of sheets.entries()) {
    if (signal?.aborted) return canceledResult(ctx.fileName, ctx.paper, ctx.destination);
    const dataUrl = await toPng(sheet, { pixelRatio: PIXEL_RATIO });
    const img = await loadImage(dataUrl);
    if (signal?.aborted) return canceledResult(ctx.fileName, ctx.paper, ctx.destination);
    const scale = Math.min(pageW / img.width, pageH / img.height);
    if (index > 0) pdf.addPage();
    // FAST = deflate the raster. Unset, jsPDF stores it raw: about 10 MB a page.
    pdf.addImage(dataUrl, 'PNG', 0, 0, img.width * scale, img.height * scale, undefined, 'FAST');
    stampTextLayerForPage(pdf, collectPrintTextRuns(sheet), PIXEL_RATIO, {
      srcX: 0,
      srcY: 0,
      srcW: img.width,
      srcH: img.height,
      destX: 0,
      destY: 0,
      scale,
    });
    onProgress?.({ phase: 'paginate', done: index + 1, total });
  }
  onProgress?.({ phase: 'finalize', done: total, total });
  return finishedResult({ ...ctx, img: new Image(), dataUrl: '', textRuns: [] }, total);
}

/**
 * Plain bitmap banding — the fallback that always produces a document.
 *
 * One horizontal band is `columnWidth` source px wide, scaled to the page width.
 * Default (full width) → a single column, so this degenerates to the board's
 * fit-to-width vertical banding.
 */
function paginateBitmapBands(
  ctx: PaginationContext,
  bandWidthPx: number | undefined,
): ExportResult {
  const { pdf, img, dataUrl, pageW, signal, onProgress, textRuns } = ctx;

  const columnWidth = Math.min(bandWidthPx ?? img.width, img.width);
  const scale = pageW / columnWidth;
  const pageImgH = ctx.pageH / scale;

  const cols = Math.max(1, Math.ceil(img.width / columnWidth));
  const rows = Math.max(1, Math.ceil(img.height / (pageImgH + 1)));
  const total = cols * rows;

  // Fast path: the whole bitmap fits one page (single column, single row).
  if (total === 1) {
    onProgress?.({ phase: 'paginate', done: 0, total: 1 });
    pdf.addImage(dataUrl, 'PNG', 0, 0, columnWidth * scale, img.height * scale);
    stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
      srcX: 0,
      srcY: 0,
      srcW: columnWidth,
      srcH: img.height,
      destX: 0,
      destY: 0,
      scale,
    });
    onProgress?.({ phase: 'finalize', done: 1, total: 1 });
    return finishedResult(ctx, 1);
  }

  // Multi-band: slice the bitmap into a col × row grid via an offscreen canvas.
  const canvas = document.createElement('canvas');
  const ctx2d = canvas.getContext('2d');
  if (!ctx2d) {
    // No 2D context (headless without canvas) — fall back to a single oversized
    // page rather than failing the export outright (mirrors the board helper).
    pdf.addImage(dataUrl, 'PNG', 0, 0, pageW, img.height * scale);
    stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
      srcX: 0,
      srcY: 0,
      srcW: img.width,
      srcH: img.height,
      destX: 0,
      destY: 0,
      scale: pageW / img.width,
    });
    onProgress?.({ phase: 'finalize', done: 1, total: 1 });
    return finishedResult(ctx, 1);
  }

  let placed = 0;
  for (let col = 0; col < cols; col++) {
    const sx = col * columnWidth;
    const sliceW = Math.min(columnWidth, img.width - sx);
    for (let row = 0; row < rows; row++) {
      // Cancel between bands: stop without saving, so nothing reaches disk.
      if (signal?.aborted) return canceledResult(ctx.fileName, ctx.paper, ctx.destination);

      const sy = row * pageImgH;
      const sliceH = Math.min(pageImgH, img.height - sy);
      canvas.width = sliceW;
      canvas.height = sliceH;
      ctx2d.clearRect(0, 0, canvas.width, canvas.height);
      ctx2d.drawImage(img, sx, sy, sliceW, sliceH, 0, 0, sliceW, sliceH);
      const sliceUrl = canvas.toDataURL('image/png');
      if (placed > 0) pdf.addPage();
      pdf.addImage(sliceUrl, 'PNG', 0, 0, sliceW * scale, sliceH * scale);
      stampTextLayerForPage(pdf, textRuns, PIXEL_RATIO, {
        srcX: sx,
        srcY: sy,
        srcW: sliceW,
        srcH: sliceH,
        destX: 0,
        destY: 0,
        scale,
      });
      placed += 1;
      onProgress?.({ phase: 'paginate', done: placed, total });
    }
  }

  if (signal?.aborted) return canceledResult(ctx.fileName, ctx.paper, ctx.destination);
  onProgress?.({ phase: 'finalize', done: total, total });
  return finishedResult(ctx, placed);
}

/**
 * Rasterize `node` and save a paginated landscape PDF, reporting progress and
 * honoring cancellation. Throws if the snapshot cannot be produced (the issue 1438
 * dialog surfaces the machine code); nothing is persisted, so a retry is the only
 * recovery.
 *
 * Three pagination strategies are tried in order — each returns `null` when it
 * does not apply, and the last one always produces a document:
 *
 *  1. week-snapped horizontal bands with a repeated label column (issue 1440)
 *  2. row-aware vertical flow with repeated headers (ADR-0276, issue 1694)
 *  3. plain bitmap bands
 */
export async function exportSchedulePdf(
  node: HTMLElement,
  {
    fileName,
    paper = 'letter',
    onProgress,
    signal,
    bandWidthPx,
    destination = 'download',
  }: ExportSchedulePdfOptions,
): Promise<ExportResult> {
  if (signal?.aborted) return canceledResult(fileName, paper, destination);

  const { toPng } = await import('html-to-image');
  const { jsPDF } = await import('jspdf');

  onProgress?.({ phase: 'rasterize', done: 0, total: 1 });
  const sheets = Array.from(node.querySelectorAll?.<HTMLElement>('[data-print-report-page]') ?? []);
  if (sheets.length > 0) {
    const report = new jsPDF({ orientation: 'landscape', unit: 'pt', format: paper });
    setPrintDocumentMetadata(report, { title: fileName.replace(/\.pdf$/i, '') });
    return paginateReportSheets(
      {
        pdf: report,
        pageW: report.internal.pageSize.getWidth(),
        pageH: report.internal.pageSize.getHeight(),
        paper,
        fileName,
        destination,
        signal,
        onProgress,
        appendix: [],
      },
      sheets,
      toPng,
    );
  }
  // pixelRatio 2 keeps row labels and the date scale crisp; backgroundColor is
  // left to the node's own `bg-white` so the rasterizer captures a clean page.
  const dataUrl = await toPng(node, { pixelRatio: PIXEL_RATIO });
  if (signal?.aborted) return canceledResult(fileName, paper, destination);
  const img = await loadImage(dataUrl);
  if (signal?.aborted) return canceledResult(fileName, paper, destination);

  const pdf = new jsPDF({ orientation: 'landscape', unit: 'pt', format: paper });

  // Selectable invisible-text layer (ADR-0289, issue 1687): collect the opt-in
  // `data-print-text` runs from the surface once, and set the document title/language.
  // Each pagination strategy stamps the runs that fall on its page over the raster.
  const textRuns = collectPrintTextRuns(node);
  setPrintDocumentMetadata(pdf, { title: fileName.replace(/\.pdf$/i, '') });

  const appendix = await rasterizeAppendix(node, toPng);
  if (signal?.aborted) return canceledResult(fileName, paper, destination);

  const ctx: PaginationContext = {
    pdf,
    img,
    dataUrl,
    pageW: pdf.internal.pageSize.getWidth(),
    pageH: pdf.internal.pageSize.getHeight(),
    paper,
    fileName,
    destination,
    signal,
    onProgress,
    textRuns,
    appendix,
  };

  const banded = paginateWeekBands(ctx, node);
  if (banded) return banded;

  // The common single-column report (chart fits one page wide) is taller than one
  // landscape page: break it only on safe row/block boundaries and repeat the
  // Activity + date-scale header (and a "Critical Path Chain (Continued)" header) so
  // continuation pages read standalone. Skipped when the surface isn't laid out
  // (jsdom → zero rects → null geometry) or the markers are absent.
  const vflow = readVFlowGeometry(node, img.height);
  if (vflow) {
    const vResult = paginateVerticalReport(pdf, img, dataUrl, vflow, {
      paper,
      pageW: ctx.pageW,
      pageH: ctx.pageH,
      fileName,
      destination,
      signal,
      onProgress,
      textRuns,
      appendix,
    });
    // Null only when no 2D context is available (before anything was placed) — fall
    // through to the plain bitmap-band path below.
    if (vResult) return vResult;
  }

  return paginateBitmapBands(ctx, bandWidthPx);
}

/**
 * Build the export file name: `<Project>_Schedule_<yyyy-mm-dd>.pdf`. Non-alphanumeric
 * runs in the project name collapse to `_`; an unslug-able name falls back to
 * `Project` (so the default reads `Project_Schedule_<date>.pdf`).
 */
export function scheduledPdfFileName(projectName: string, isoDate: string): string {
  const slug =
    projectName
      .trim()
      .replace(/[^A-Za-z0-9]+/g, '_')
      // The collapse above leaves at most one leading/trailing '_', so a
      // quantifier-free trim suffices — avoids the start-unanchored `_+$`
      // half of `/^_+|_+$/g`, which backtracks super-linearly (S5852).
      .replace(/^_|_$/g, '')
      .slice(0, 48) || 'Project';
  const day = isoDate.slice(0, 10);
  return `${slug}_Schedule_${day}.pdf`;
}
