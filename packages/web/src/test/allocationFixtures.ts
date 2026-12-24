import type {
  AllocationVerdict,
  AssignmentCheck,
  AssignmentNotJudgedReason,
} from '@/api/types';

/** A verdict in the server's shape: `load` percent in one week against `ceiling`. */
export function makeVerdict(load: number, ceiling = 100): AllocationVerdict {
  const fits = load <= ceiling;
  const week = {
    week_start: '2026-03-16',
    load_pct: load,
    current_load_pct: 30,
    reason: null,
    ceiling_pct: ceiling,
  };
  const none = { available: false, start: null, end: null, peak_pct: null, peak_reason: null };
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
            { kind: 'this_change', project_id: 'p1', project_name: 'Omega', pct: load - 30 },
            { kind: 'other_project', project_id: 'p2', project_name: 'Apollo', pct: 30 },
          ],
        },
    weeks: [{ ...week, over: !fits, breaks: !fits }],
    resolutions: fits
      ? null
      : {
          shorten: none,
          move: none,
          accept: { ...none, available: true, start: '2026-03-16', end: '2026-03-27', peak_pct: load },
        },
    as_of: '2026-03-02T09:00:00Z',
    definitions: {},
  };
}

export function judgedAt(load: number, ceiling = 100): AssignmentCheck {
  return {
    judged: true,
    not_judged_reason: null,
    proposed_pct: load - 30,
    verdict: makeVerdict(load, ceiling),
  };
}

export function notJudged(reason: AssignmentNotJudgedReason): AssignmentCheck {
  return { judged: false, not_judged_reason: reason, proposed_pct: 100, verdict: null };
}
