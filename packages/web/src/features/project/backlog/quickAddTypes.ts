/**
 * Work-item types the backlog quick-add offers (#2917). `epic` has its own create
 * path and `task` is schedule vocabulary, so neither is listed. All four sit at the
 * ordinary task-write permission (ADR-0105 §6) — none trips the structural gate.
 */
export const QUICK_ADD_TYPES = [
  { value: 'story', label: 'Story', noun: 'story' },
  { value: 'bug', label: 'Bug', noun: 'bug' },
  { value: 'spike', label: 'Spike', noun: 'spike' },
  { value: 'tech_debt', label: 'Tech debt', noun: 'tech debt item' },
] as const;

export type QuickAddType = (typeof QUICK_ADD_TYPES)[number]['value'];

export function quickAddNoun(type: QuickAddType): string {
  return QUICK_ADD_TYPES.find((t) => t.value === type)?.noun ?? 'story';
}
