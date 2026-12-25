import type { Page } from '@playwright/test';

export interface AssignmentCheckMock {
  /** Load in percent the person ends up at, from the proposed percent. */
  loadFor?: (proposedPct: number) => number;
  ceiling?: number;
  notJudged?: 'not_on_your_roster' | 'no_upcoming_dates' | 'not_counted' | 'window_too_long';
}

const NO_WINDOW = {
  available: false,
  start: null,
  end: null,
  peak_pct: null,
  peak_reason: null,
};

/** The verdict body shared by the assignment check and the 409 of an assignment save. */
export function assignmentVerdict(proposed: number, load: number, ceiling = 100) {
  const fits = load <= ceiling;
  const week = {
    week_start: '2026-09-07',
    load_pct: load,
    current_load_pct: load - proposed,
    reason: null,
    ceiling_pct: ceiling,
  };
  return {
    fits,
    ceiling_pct: ceiling,
    peak_pct: load,
    peak_reason: null,
    first_breaking_week: fits
      ? null
      : {
          ...week,
          contributions: [
            {
              kind: 'this_change',
              project_id: 'e2e-this-project',
              project_name: 'This project',
              pct: proposed,
            },
            {
              kind: 'other_project',
              project_id: 'e2e-other-project',
              project_name: 'Apollo',
              pct: load - proposed,
            },
          ],
        },
    weeks: [{ ...week, over: !fits, breaks: !fits }],
    resolutions: fits
      ? null
      : {
          shorten: NO_WINDOW,
          move: NO_WINDOW,
          accept: {
            ...NO_WINDOW,
            available: true,
            start: '2026-09-07',
            end: '2026-09-18',
            peak_pct: load,
          },
        },
    as_of: '2026-09-01T09:00:00Z',
    definitions: { 'allocation.load_pct': 'Weekly load as a percent of full time.' },
  };
}

/**
 * `GET /projects/{id}/assignment-check/`, which every assignee picker asks before it
 * saves. By default the person has nothing else on, so what is proposed is what they carry.
 */
export async function mockAssignmentCheck(
  page: Page,
  { loadFor = (pct) => pct, ceiling = 100, notJudged }: AssignmentCheckMock = {},
) {
  await page.route('**/api/v1/projects/*/assignment-check/**', (route) => {
    const units = Number(new URL(route.request().url()).searchParams.get('units') ?? '1');
    const proposed = Math.round(units * 100);
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        judged: !notJudged,
        not_judged_reason: notJudged ?? null,
        proposed_pct: proposed,
        verdict: notJudged ? null : assignmentVerdict(proposed, loadFor(proposed), ceiling),
      }),
    });
  });
}
