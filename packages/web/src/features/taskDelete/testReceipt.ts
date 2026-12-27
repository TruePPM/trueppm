import type { DeletedTask, DeleteReceipt } from './deleteReceipt';

/** A receipt for unit tests. Everything not named is empty. */
export function makeReceipt(
  tasks: (Partial<DeletedTask> & { name: string })[],
  overrides: Partial<DeleteReceipt> = {},
): DeleteReceipt {
  return {
    deleted: tasks.map((t, i) => ({
      id: `t${i + 1}`,
      type: 'task',
      wbs_path: String(i + 1),
      cascaded: false,
      ...t,
    })),
    links_removed: [],
    epic_children: [],
    sprint_impact: [],
    forecast_change: null,
    actor: { id: 1, name: 'Rae' },
    retention_days: 90,
    undo_token: 'tok-1',
    expires_at: '2026-12-27T10:01:00Z',
    ...overrides,
  };
}
