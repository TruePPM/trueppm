import type { TaskClassificationState } from '@/hooks/useTaskClassification';

/** A valid `GET /projects/{id}/tasks/{task}/classification/` answer. */
export function classificationState(
  overrides: Partial<TaskClassificationState> = {},
): TaskClassificationState {
  return {
    task_id: 't1',
    delivery_mode: 'waterfall',
    governance_class: 'gated',
    default_delivery_mode: 'waterfall',
    default_governance_class: 'flow',
    rolls_up_as: 'entered_percent',
    governance_counts: { flow: 1, gated: 0, hybrid: 0 },
    mode_counts: { waterfall: 0, scrum: 0, kanban: 0 },
    milestones_not_counted: 0,
    delivery_mode_changed_by: null,
    delivery_mode_changed_at: null,
    governance_class_changed_by: null,
    governance_class_changed_at: null,
    options: {
      delivery_mode: { waterfall: 0, scrum: 1, kanban: 1 },
      governance_class: { flow: 1, gated: 0, hybrid: 1 },
    },
    preview: null,
    _provenance: { computed_at: '2026-12-26T09:40:00Z' },
    ...overrides,
  };
}
