/**
 * The classification endpoints over a set of task rows: what the cascade writes to one
 * row, and what `GET /projects/{id}/tasks/{task}/classification/` says about it.
 */
type Row = Record<string, unknown>;

/** `/projects/<id>/tasks/<task>/classification/`, with or without a query. */
export const TASK_CLASSIFICATION_PATH =
  /\/api\/v1\/projects\/[^/]+\/tasks\/([^/]+)\/classification\/(?:\?.*)?$/;

/**
 * The classification cascade's PATCH body, as the popover sends it.
 *
 * A `type` and not an `interface` on purpose: only a type alias gets an implicit
 * index signature, which is what lets the parsed body go straight into the
 * `Record<string, unknown>[]` the handle exposes as `classifications`.
 */
export type ClassificationRequest = {
  subtree?: string;
  cascade?: boolean;
  governance_class?: string | null;
  delivery_mode?: string | null;
  preserve_governance_overrides?: boolean;
  skip_milestones?: boolean;
};

/** What one row's classification pass wrote — the caller sums these into its report. */
interface ClassifyOutcome {
  /** Axes the milestone gate held back; a non-empty list puts the row in `skipped`. */
  withheld: string[];
  govApplied: number;
  govKept: number;
  deliveryApplied: number;
}

/**
 * The ids a cascade covers: `rootId` plus every descendant of it within `rows`.
 *
 * Repeats to depth because a child can appear before its parent in the array, so a
 * single pass would miss a grandchild whose parent is only added later in that pass.
 * Passing an empty `rows` yields the seed alone, which is the non-cascading request.
 */
export function expandSubtree(rows: Row[], rootId: string | undefined): Set<string> {
  const ids = new Set<string>(rootId ? [rootId] : []);
  for (let pass = 0; pass < rows.length; pass++) {
    for (const row of rows) {
      const parent = row.parent_id as string | null | undefined;
      if (parent && ids.has(parent)) ids.add(row.id as string);
    }
  }
  return ids;
}

/**
 * One row's half of the classification cascade — the mirror of the server's
 * `task_classification._classify_row`. Mutates `row` in place the way the endpoint
 * does and reports what it wrote, so the caller can sum the counters for its report.
 */
export function classifyRow(
  row: Row,
  body: ClassificationRequest,
  isRoot: boolean,
): ClassifyOutcome {
  const isMilestone = Boolean(row.is_milestone);
  const withheld: string[] = [];
  let govApplied = 0;
  let govKept = 0;
  let deliveryApplied = 0;

  if (body.governance_class != null) {
    const inherited = (row.parent_governance_inherited as boolean | undefined) ?? true;
    if (isMilestone && body.skip_milestones !== false) {
      withheld.push('governance_class');
    } else if (!isRoot && body.preserve_governance_overrides !== false && !inherited) {
      govKept += 1;
    } else {
      row.governance_class = body.governance_class;
      row.parent_governance_inherited = !isRoot;
      govApplied += 1;
    }
  }

  if (body.delivery_mode != null) {
    if (isMilestone) {
      withheld.push('delivery_mode');
    } else {
      row.delivery_mode = body.delivery_mode;
      deliveryApplied += 1;
    }
  }

  return { withheld, govApplied, govKept, deliveryApplied };
}

const WORK_MODES = ['waterfall', 'scrum', 'kanban'] as const;
const BASIS: Record<string, string> = {
  waterfall: 'entered_percent',
  scrum: 'burndown',
  kanban: 'throughput',
  milestone: 'gate',
};

const modeOf = (row: Row): string =>
  (row.delivery_mode as string | undefined) ?? (row.is_milestone ? 'milestone' : 'waterfall');

function basisOf(leaves: Row[]): string {
  const work = new Set(leaves.map((r) => BASIS[modeOf(r)]).filter((b) => b !== 'gate'));
  return work.size > 1 ? 'mixed' : ([...work][0] ?? 'gate');
}

/** The answer for task `id` among `rows`. An id with no row reads as a plain task. */
export function classificationAnswer(rows: Row[], id: string, params: URLSearchParams): Row {
  const root = rows.find((r) => r.id === id) ?? { id };
  const cascade = params.get('cascade') !== 'false';
  const all = [
    root,
    ...rows.filter((r) => r !== root && expandSubtree(rows, id).has(r.id as string)),
  ];
  const parents = new Set(all.map((r) => r.parent_id));

  const dryRun = (body: ClassificationRequest) => {
    const after = all.map((r) => ({ ...r }));
    const leavesOf = (set: Row[]) => set.filter((r) => !parents.has(r.id));
    const sampled = (set: Row[]) =>
      leavesOf(set).filter((r) => modeOf(r) === 'scrum' && r.story_points != null).length;
    let changed = 0;
    let skipped = 0;
    let kept = 0;
    for (const row of cascade ? after : after.slice(0, 1)) {
      const was = JSON.stringify([
        modeOf(row),
        row.governance_class,
        row.parent_governance_inherited,
      ]);
      const outcome = classifyRow(row, body, row === after[0]);
      const now = JSON.stringify([
        modeOf(row),
        row.governance_class,
        row.parent_governance_inherited,
      ]);
      if (was !== now) changed += 1;
      if (outcome.withheld.length > 0) skipped += 1;
      kept += outcome.govKept;
    }
    return {
      rows_changed: changed,
      milestones_skipped: skipped,
      overrides_kept: kept,
      rolls_up_as: { before: basisOf(leavesOf(all)), after: basisOf(leavesOf(after)) },
      velocity_sampled_tasks: { before: sampled(all), after: sampled(after) },
    };
  };

  const preserve = params.get('preserve_governance_overrides') !== 'false';
  const named = {
    governance_class: params.get('governance_class'),
    delivery_mode: params.get('delivery_mode'),
    preserve_governance_overrides: preserve,
  };
  const inside = all.slice(1).filter((r) => !parents.has(r.id));
  const count = (mode: string) => inside.filter((r) => modeOf(r) === mode).length;
  return {
    task_id: id || '00000000-0000-0000-0000-000000000000',
    delivery_mode: modeOf(root),
    governance_class: root.governance_class ?? 'flow',
    default_delivery_mode: 'waterfall',
    default_governance_class: 'flow',
    governance_counts: {
      flow: inside.filter((r) => (r.governance_class ?? 'flow') === 'flow').length,
      gated: inside.filter((r) => r.governance_class === 'gated').length,
      hybrid: inside.filter((r) => r.governance_class === 'hybrid').length,
    },
    rolls_up_as: basisOf(all.filter((r) => !parents.has(r.id))),
    mode_counts: { waterfall: count('waterfall'), scrum: count('scrum'), kanban: count('kanban') },
    milestones_not_counted: count('milestone'),
    delivery_mode_changed_by: null,
    delivery_mode_changed_at: null,
    governance_class_changed_by: null,
    governance_class_changed_at: null,
    options: {
      delivery_mode: Object.fromEntries(
        WORK_MODES.map((m) => [m, dryRun({ delivery_mode: m }).rows_changed]),
      ),
      governance_class: Object.fromEntries(
        ['flow', 'gated', 'hybrid'].map((g) => [
          g,
          dryRun({ governance_class: g, preserve_governance_overrides: preserve }).rows_changed,
        ]),
      ),
    },
    preview: named.governance_class || named.delivery_mode ? dryRun(named) : null,
    _provenance: {
      schema_version: 1,
      engine_version: '0.5.0',
      api_version: '0.5.0',
      input_hash: 'sha256:e2e',
      computed_at: '2026-12-26T09:40:00Z',
    },
  };
}
