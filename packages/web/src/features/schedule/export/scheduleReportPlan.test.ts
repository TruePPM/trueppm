import { describe, it, expect } from 'vitest';
import { pageSlices, registerSlices, reportRowsPerPage } from './scheduleReportPlan';

describe('Layout B page plan', () => {
  it('gives an empty section one page and splits a long one', () => {
    expect(pageSlices(0, 28)).toEqual([[0, 0]]);
    expect(pageSlices(30, 28)).toEqual([
      [0, 28],
      [28, 30],
    ]);
  });

  it('keeps a short register on one page', () => {
    expect(registerSlices(5, 'letter')).toEqual([[0, 5]]);
  });

  it('covers every register row once and leaves the cards room on the last page', () => {
    for (const paper of ['letter', 'a4'] as const) {
      for (let count = 0; count <= 90; count++) {
        const slices = registerSlices(count, paper);
        expect(slices[0][0]).toBe(0);
        expect(slices.at(-1)?.[1]).toBe(count);
        slices.slice(1).forEach(([from], i) => expect(from).toBe(slices[i][1]));
        const [from, to] = slices.at(-1) as [number, number];
        expect(to - from).toBeLessThanOrEqual(reportRowsPerPage(paper) - 5);
      }
    }
  });

  it('never ends on a table header with no rows', () => {
    // 20 rows on Letter used to put all 20 on page one and leave page two empty.
    expect(registerSlices(20, 'letter')).toEqual([
      [0, 19],
      [19, 20],
    ]);
    for (const paper of ['letter', 'a4'] as const) {
      for (let count = 1; count <= 90; count++) {
        for (const [from, to] of registerSlices(count, paper)) expect(to).toBeGreaterThan(from);
      }
    }
  });
});
