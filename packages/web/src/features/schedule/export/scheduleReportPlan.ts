/**
 * Page plan for Layout B (issue 1439). Every row is a fixed height (names
 * ellipsize, never wrap — issue 1440), so how many fit a page is arithmetic and
 * the three sections can be cut into page-sized sheets before rasterizing.
 */
import type { SchedulePaper } from './exportSchedulePdf';

/** Chart/table row and column-header heights (CSS px), shared by both layouts. */
export const ROW_H = 22;
export const HEADER_H = 36;

/** Fixed landscape page height (CSS px) matching the print width's aspect ratio. */
export const REPORT_PAGE_H_PX: Record<SchedulePaper, number> = {
  letter: 816, // 8.5in × 96
  a4: 794, // 210mm × 96
};

/** Sheet padding + running header + running footer + table header. */
const CHROME_PX = 48 + 44 + 56 + HEADER_H;
/** Room the driving-chain strip takes on the first register page, in rows. */
const CHAIN_STRIP_ROWS = 7;
/** Room the three summary cards take on the last register page, in rows. */
const CARD_ROWS = 5;

export function reportRowsPerPage(paper: SchedulePaper): number {
  return Math.floor((REPORT_PAGE_H_PX[paper] - CHROME_PX) / ROW_H);
}

/** Split `count` rows into page slices; an empty section still gets one page. */
export function pageSlices(count: number, perPage: number): [number, number][] {
  const pages: [number, number][] = [];
  for (let start = 0; start < count; start += perPage) {
    pages.push([start, Math.min(count, start + perPage)]);
  }
  return pages.length > 0 ? pages : [[0, 0]];
}

/**
 * Register pages: the first is shorter (chain strip above the table) and the
 * last must leave room for the summary cards.
 */
export function registerSlices(count: number, paper: SchedulePaper): [number, number][] {
  const perPage = reportRowsPerPage(paper);
  const pages: [number, number][] = [];
  let start = 0;
  for (;;) {
    const capacity = perPage - (pages.length === 0 ? CHAIN_STRIP_ROWS : 0);
    const remaining = count - start;
    if (remaining <= capacity - CARD_ROWS) {
      pages.push([start, count]);
      return pages;
    }
    // Always carry a row over: the last page must not be a header with no rows.
    const take = Math.min(remaining - 1, capacity);
    pages.push([start, start + take]);
    start += take;
  }
}
