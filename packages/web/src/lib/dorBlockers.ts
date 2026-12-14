/** Machine-stable reason codes (product_backlog_services.dor_blockers) → the plain
 *  English every surface shows for them, so a story reads identically in the
 *  sprint picker and at the backlog's commit toggle. */
const BLOCKER_COPY: Record<string, string> = {
  unestimated: 'needs an estimate',
  no_acceptance_criteria: 'add at least one acceptance criterion',
  acceptance_criteria_unmet: 'all acceptance criteria must be met',
};

export function blockerSummary(blockers: string[] | undefined): string {
  return (blockers ?? []).map((b) => BLOCKER_COPY[b] ?? b).join('; ');
}
