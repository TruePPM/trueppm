/**
 * What the server says a delete removed, and the words for it (ADR-1719).
 *
 * Every sentence here reads the receipt and nothing else. A view never adds what it
 * thinks went with the task: it does not know which links or sprint rows did.
 */

export interface DeletedTask {
  id: string;
  name: string;
  type: string;
  wbs_path: string;
  /** Went because a task above it was deleted. */
  cascaded: boolean;
}

export interface DeleteSprintImpact {
  scope_change_id: string;
  kind: 'injection' | 'removal';
  sprint: string;
  sprint_name: string;
  task: string;
  points: number | null;
  points_before: number;
  points_after: number;
}

export interface DeleteReceipt {
  deleted: DeletedTask[];
  links_removed: { id: string; predecessor: string; successor: string; dep_type: string }[];
  epic_children: string[];
  sprint_impact: DeleteSprintImpact[];
  forecast_change: unknown;
  actor: { id: number; name: string };
  retention_days: number | null;
  undo_token: string;
  expires_at: string;
}

export interface DeleteWords {
  message: string;
  /** The second line, or null while the toast shows the forecast there instead. */
  detail: string | null;
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** "a", "a and b", "a, b and c". */
function list(parts: string[]): string {
  if (parts.length < 2) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

export const quoted = (name: string) => `“${name || 'Untitled'}”`;

/** The tasks the user deleted, as opposed to those that went with them. */
export function deleteRoots(receipt: DeleteReceipt): DeletedTask[] {
  return receipt.deleted.filter((t) => !t.cascaded);
}

/** One sentence per sprint that lost committed work, or null when none did. */
function sprintWords(receipt: DeleteReceipt): string | null {
  const removals = receipt.sprint_impact.filter((i) => i.kind === 'removal');
  if (removals.length === 0) return null;
  const sprints = new Map<string, { name: string; before: number; after: number }>();
  for (const r of removals) {
    const seen = sprints.get(r.sprint);
    // A batch lists its deletes in order, so the first "before" and the last "after"
    // are the sprint's points on either side of the whole batch.
    sprints.set(r.sprint, {
      name: r.sprint_name,
      before: seen?.before ?? r.points_before,
      after: r.points_after,
    });
  }
  return list([...sprints.values()].map((s) => `${s.name} · ${s.before} → ${s.after} pts`));
}

const SCOPE_NOTE = 'Recorded as a scope change. The PO and SM are notified.';

export function describeDelete(receipt: DeleteReceipt): DeleteWords {
  const roots = deleteRoots(receipt);
  const sprint = sprintWords(receipt);
  const scope = sprint ? `${sprint}. ${SCOPE_NOTE}` : null;
  if (roots.length !== 1) {
    return {
      message: `Deleted ${count(receipt.deleted.length, 'task')} as one change.`,
      detail: scope,
    };
  }
  const [root] = roots;
  const name = quoted(root.name);
  const carried = receipt.deleted.length - 1;
  const links = receipt.links_removed.length;
  if (root.type === 'epic') {
    const n = receipt.epic_children.length;
    return {
      message: `Deleted epic ${name}.`,
      detail:
        n > 0
          ? `Its ${count(n, 'task')} ${n === 1 ? 'keeps' : 'keep'} the link until it is purged.`
          : null,
    };
  }
  if (sprint && carried === 0) {
    return { message: `Removed ${name} from ${sprint}.`, detail: SCOPE_NOTE };
  }
  return {
    message: `Deleted ${list([
      name,
      ...(carried > 0 ? [count(carried, 'task')] : []),
      ...(links > 0 ? [count(links, 'link')] : []),
    ])}.`,
    detail: scope,
  };
}

/** What Undo brought back. */
export function describeUndo(receipt: DeleteReceipt): string {
  const roots = deleteRoots(receipt);
  return roots.length === 1
    ? `Restored ${quoted(roots[0].name)}.`
    : `Restored ${count(receipt.deleted.length, 'task')}.`;
}

export function retentionSentence(days: number | null | undefined): string {
  if (days === undefined) return 'Deleted tasks stay here until they are purged';
  return days === null ? 'Kept until you restore it' : `Kept ${count(days, 'day')}, then purged`;
}
