import axios from 'axios';
import type { AllocationVerdict, AssignmentNotJudgedReason } from '@/api/types';
import { extractValidationMessage } from '@/lib/apiError';
import { fmtUtcMedium } from '@/lib/formatUtcDate';

/** One sentence on a change that breaks nothing. */
export function fitsText(verdict: AllocationVerdict): string {
  const stillOver = verdict.weeks.find((w) => w.over);
  if (stillOver) {
    return `This adds nothing over the ceiling, but the person is already over it in the week of ${fmtUtcMedium(stillOver.week_start)}.`;
  }
  if (verdict.peak_pct === null) {
    return `Fits under a ceiling of ${verdict.ceiling_pct}%. The peak is withheld because it includes work on projects whose load you can't read.`;
  }
  return `Fits. Peak ${verdict.peak_pct}% against a ceiling of ${verdict.ceiling_pct}%.`;
}

const NOT_CHECKED: Record<AssignmentNotJudgedReason, string> = {
  not_on_your_roster: "they aren't on the roster of a project where you can see load",
  no_upcoming_dates: 'this task has no scheduled days from today on',
  not_counted: 'backlog, epic, recurring and complete tasks add no load',
  window_too_long: 'this task runs longer than the check covers',
};

/**
 * What a load verdict leaves out (#3882, #5290). The check reads bookings and resource
 * assignments and never `Task.assignee`, so "fits" is not a statement about that work.
 */
export const ASSIGNMENTS_ONLY_NOTE =
  'Counts bookings and resource assignments only; work held only by an assignee is not counted.';

/** Why an assignment was not judged. Worded so it cannot be read as "fits". */
export function notCheckedText(
  personName: string,
  reason: AssignmentNotJudgedReason | null,
): string {
  const why = reason ? NOT_CHECKED[reason] : 'the server gave no reason';
  return `Load not checked for ${personName}: ${why}.`;
}

/** What to say when the check itself failed. The change is held either way. */
export function checkErrorText(error: Error): string {
  if (axios.isAxiosError(error) && error.response?.status === 403) {
    return 'Assigning people needs the Resource Manager role or above. Nothing was saved.';
  }
  return extractValidationMessage(
    error,
    "Couldn't check this assignment. Nothing was saved, and your change is still here.",
  );
}
