import type { GovernanceClass, RollupBasis, TaskType, WorkMode } from '@/types';

/** The kinds of work a task can be, in the order every surface lists them. */
export const TASK_TYPES: readonly TaskType[] = [
  'task',
  'story',
  'bug',
  'spike',
  'tech_debt',
  'epic',
];

const TASK_TYPE_LABEL: Record<TaskType, string> = {
  task: 'Task',
  story: 'Story',
  bug: 'Bug',
  spike: 'Spike',
  tech_debt: 'Tech debt',
  epic: 'Epic',
};

/** A stored `type` in words. */
export function taskTypeLabel(value: string): string {
  return TASK_TYPE_LABEL[value as TaskType] ?? 'Unknown';
}

/** The delivery modes a task of work can carry, in the order every surface lists them. */
export const WORK_MODES: readonly WorkMode[] = ['waterfall', 'scrum', 'kanban'];

const WORK_MODE_LABEL: Record<WorkMode, string> = {
  waterfall: 'Waterfall',
  scrum: 'Scrum',
  kanban: 'Kanban',
};

/** Every `governance_class` the server stores. Pickers use `governanceChoices` instead. */
export const GOVERNANCE_CLASSES: readonly GovernanceClass[] = ['flow', 'gated', 'hybrid'];

const GOVERNANCE_LABEL: Record<GovernanceClass, string> = {
  flow: 'Flow',
  gated: 'Gated',
  hybrid: 'Hybrid',
};

/**
 * The values a picker offers (ADR-1794). `hybrid` is no longer offered, but a task that
 * already holds it keeps it as a choice, so the control shows the stored value and an
 * untouched save does not change it. Pass every value the control may be showing.
 */
export function governanceChoices(
  ...current: ReadonlyArray<string | null | undefined>
): readonly GovernanceClass[] {
  // A stored Hybrid is listed first, as the current value.
  return current.includes('hybrid') ? ['hybrid', 'flow', 'gated'] : ['flow', 'gated'];
}

/** "4 Flow · 2 Hybrid", most common first. Empty when nothing was counted. */
export function governanceCountsText(
  counts: Record<GovernanceClass, number>,
  separator = ' · ',
): string {
  return GOVERNANCE_CLASSES.filter((g) => counts[g] > 0)
    .sort((a, b) => counts[b] - counts[a])
    .map((g) => `${counts[g]} ${GOVERNANCE_LABEL[g]}`)
    .join(separator);
}

/** A stored `governance_class` in words. */
export function governanceLabel(value: string): string {
  return GOVERNANCE_LABEL[value as GovernanceClass] ?? 'Unknown';
}

const ROLLUP_LABEL: Record<RollupBasis, string> = {
  entered_percent: 'Percent complete you enter',
  burndown: 'Burndown of points',
  throughput: 'Done ÷ total items',
  gate: 'Zero-duration gate',
  mixed: 'A mix, each task by its own mode',
};

/** The server's `rolls_up_as`, as a reader would say it. */
export function rollupLabel(basis: string): string {
  return ROLLUP_LABEL[basis as RollupBasis] ?? 'Unknown';
}

/** "4 Scrum · 2 Waterfall", most common first. Empty when nothing was counted. */
export function modeCountsText(counts: Record<WorkMode, number>): string {
  return WORK_MODES.filter((m) => counts[m] > 0)
    .sort((a, b) => counts[b] - counts[a])
    .map((m) => `${counts[m]} ${WORK_MODE_LABEL[m]}`)
    .join(' · ');
}

export const GOVERNANCE_HELP =
  'Governance is a label that says which way of working this follows. It blocks nothing and changes no dates.';

export const HYBRID_NOT_OFFERED = 'Hybrid is no longer offered. Pick another to replace it.';

/** What each label a picker offers means. */
export const GOVERNANCE_DESCRIPTION = {
  flow: 'Work is pulled as the team is ready',
  gated: 'Work follows planned phases and gates',
} as const;

/** The line under a chosen label: what it means, or why Hybrid is not a choice. */
export function governanceHint(value: string | undefined): string | undefined {
  if (value === 'hybrid') return HYBRID_NOT_OFFERED;
  if (value === 'flow' || value === 'gated') return GOVERNANCE_DESCRIPTION[value];
  return undefined;
}

/** A stored label as the task drawer reads it: Hybrid also says it is only a label. */
export function governanceValueText(value: string): string {
  return value === 'hybrid' ? `${GOVERNANCE_LABEL.hybrid} · a label` : governanceLabel(value);
}

export const DELIVERY_MODE_DOC =
  'features/task-classification/#delivery-mode--how-the-work-executes-and-rolls-up';
