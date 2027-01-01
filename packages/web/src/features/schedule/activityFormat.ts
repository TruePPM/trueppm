import { governanceLabel } from '@/lib/taskClassification';
import type { TaskActivityEntry } from '@/hooks/useTaskHistory';
import { INHERIT_SOURCE, inheritedFrom } from '@/features/settings/components/provenance';
import { fmtUtcShort } from '@/lib/formatUtcDate';

/**
 * Shared per-event copy for the task activity feed (#1883, #2315 slice 3).
 *
 * `summaryVerb` renders the terse "what happened" phrase after the actor name
 * ("changed duration", "recalculated the schedule", …). Extracted here so the
 * full `ActivityTimeline` (Activity tab) and the compact inline audit trail at
 * the top of the Details tab (`DrawerRecentActivity`) share ONE source and can
 * never drift on wording.
 */

/**
 * Human labels for the fields a history diff can name.
 *
 * One map for every history surface (#3435): the task drawer's Activity tab, the
 * project Activity page (`ProjectActivityPage`), and anything else that renders a
 * server field diff. The server keys every diff row by model **field name**
 * (`assignee`, never `assignee_id`) precisely so this map can be the only one —
 * the project page used to print `c.field` raw because it had no map of its own.
 * Curated entries name the change rather than the column (`Outline position`, not
 * `wbs_path`); anything unmapped falls through to `humanizeField`, so a newly
 * tracked field is at worst rendered as prose, never as an identifier.
 */
const FIELD_LABEL: Record<string, string> = {
  name: 'Name',
  duration: 'Duration',
  status: 'Status',
  percent_complete: 'Progress',
  planned_start: 'Start date',
  actual_start: 'Actual start',
  actual_finish: 'Actual finish',
  deadline: 'Deadline',
  assignee: 'Assignee',
  sprint: 'Sprint',
  parent_epic: 'Epic',
  notes: 'Notes',
  color: 'Color',
  wbs_path: 'Outline position',
  is_milestone: 'Milestone',
  is_subtask: 'Subtask',
  is_recurring: 'Recurring',
  type: 'Type',
  dor: 'Definition of Ready',
  blocker_type: 'Blocker',
  blocked_by: 'Blocked by',
  blocking_task: 'Waiting on',
  story_points: 'Story points',
  remaining_points: 'Remaining points',
  optimistic_duration: 'Optimistic (O)',
  most_likely_duration: 'Most likely (M)',
  pessimistic_duration: 'Pessimistic (P)',
  estimate_status: 'Estimate status',
  priority_rank: 'Priority',
  governance_class: 'Governance',
  // #3306. The server surfaces this bit only when it is a record's ONLY change — a
  // cascade onto a subtree already at the requested governance class, which breaks
  // the root's inheritance and moves nothing else. "Governance source" rather than
  // the column name: what changed is where the task's governance comes from, not a
  // boolean the planner has ever seen named.
  parent_governance_inherited: 'Governance source',
  delivery_mode: 'Delivery mode',
  business_value: 'Business value',
  time_criticality: 'Time criticality',
  risk_reduction: 'Risk reduction',
  job_size: 'Job size',
  reach: 'Reach',
  impact: 'Impact',
  confidence: 'Confidence',
  value: 'Value',
  effort: 'Effort',
  effort_estimate: 'Effort estimate',
  planned_finish: 'Finish date',
  // A soft delete is a `~` row whose only change is this flag; the project Activity
  // page keeps it so the delete has a record (the drawer hides it — a deleted task
  // has no drawer). "Deleted", so the row reads "updated Task · Deleted".
  is_deleted: 'Deleted',
  // Non-task sources of the project Activity page whose humanized column would
  // mislead or read as jargon.
  dep_type: 'Dependency type',
  wip_limit: 'WIP limit',
  mcp_enabled: 'MCP access',
  mc_history_enabled: 'Monte Carlo history',
  mc_history_retention_cap: 'Monte Carlo history retention',
  mc_history_attribution_audience: 'Monte Carlo history attribution',
  lead: 'Project lead',
  code: 'Project code',
};

/**
 * Fallback for a field with no curated label: `goal_outcome` → "Goal outcome".
 * Sentence case (first word only) because labels sit mid-sentence in
 * `changeVerb` ("changed governance class") and lower-casing a Title Case label
 * would also flatten the acronyms the curated entries protect.
 */
export function humanizeField(field: string): string {
  const words = field.replaceAll('_', ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : field;
}

/** Display label for a diff field key — curated when known, humanized otherwise. */
export function fieldLabel(field: string): string {
  return FIELD_LABEL[field] ?? humanizeField(field);
}

const STATUS_LABELS: Record<string, string> = {
  BACKLOG: 'Backlog',
  NOT_STARTED: 'Not started',
  IN_PROGRESS: 'In progress',
  REVIEW: 'Review',
  ON_HOLD: 'On hold',
  COMPLETE: 'Complete',
};

const DATE_FIELDS = new Set([
  'planned_start',
  'planned_finish',
  'actual_start',
  'actual_finish',
  'start_date',
  'finish_date',
  'mitigation_due_date',
  'deadline',
]);

/**
 * #3306. The drawer sends this bit through the generic `str(value)` path, so it
 * arrives as Django's `"True"`/`"False"`; the project changelog sends the JSON
 * boolean. Rendered raw it would read `Governance source  True → False`, which
 * states the column and not the change. The two states are "this task takes its
 * parent's governance" and "this task declares its own".
 */
const GOVERNANCE_SOURCE_LABELS: Record<string, string> = {
  True: inheritedFrom(INHERIT_SOURCE.parentTask),
  False: 'Set on this task',
};

/**
 * Display text for one side of a field diff, shared by the task drawer and the
 * project Activity page (#3612) so a value reads the same on both.
 *
 * The drawer's values arrive as strings (the server `str()`s them and resolves
 * relations to labels); the project changelog's arrive as JSON (booleans,
 * numbers, ISO dates), so both shapes are accepted. A missing side is an em dash.
 */
function scalarText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'bigint') return String(val);
  return JSON.stringify(val) ?? '';
}

export function formatDiffValue(field: string, val: unknown): string {
  if (val == null || val === '') return '—';
  if (field === 'parent_governance_inherited') {
    const key = typeof val === 'boolean' ? (val ? 'True' : 'False') : scalarText(val);
    return GOVERNANCE_SOURCE_LABELS[key] ?? key;
  }
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  const text = scalarText(val);
  if (field === 'status') return STATUS_LABELS[text] ?? text;
  if (field === 'governance_class') return governanceLabel(text);
  if (field === 'percent_complete') {
    const n = Number(text);
    return Number.isFinite(n) ? `${Math.round(n)}%` : text;
  }
  if (DATE_FIELDS.has(field)) return fmtUtcShort(text);
  return text;
}

/** A change record that conveys nothing the user can read — an empty `~` diff —
 *  is the bare "Updated" pill (issue 874). Filtered on every activity surface. */
export function isEmptyChange(entry: TaskActivityEntry): boolean {
  return entry.event_type === 'fields_changed' && (entry.diff?.length ?? 0) === 0;
}

/** Verb for a field-diff event: names the single changed field, or a count. */
export function changeVerb(entry: TaskActivityEntry): string {
  if (entry.event_type === 'task_created') return 'created this task';
  if (entry.event_type === 'task_deleted') return 'deleted this task';
  const diff = entry.diff ?? [];
  if (diff.length === 1) return `changed ${fieldLabel(diff[0].field).toLowerCase()}`;
  return `updated ${diff.length} fields`;
}

/** The summary verb rendered after the actor name. Field-diff verbs live in
 *  `changeVerb`; everything else is a fixed phrase (a couple vary on detail). */
export function summaryVerb(entry: TaskActivityEntry): string {
  const { event_type: et, detail } = entry;
  switch (et) {
    case 'task_created':
      return 'created this task';
    case 'task_deleted':
      return 'deleted this task';
    case 'fields_changed':
      return changeVerb(entry);
    case 'comment_added':
      return 'commented';
    case 'comment_edited':
      return 'edited a comment';
    case 'comment_deleted':
      return 'deleted a comment';
    case 'time_logged':
      return 'logged time';
    case 'time_deleted':
      return 'deleted a time entry';
    case 'attachment_uploaded':
      return detail.kind === 'url' ? 'attached a link' : 'attached a file';
    case 'attachment_deleted':
      return 'deleted an attachment';
    case 'cpm_recalculated':
      return 'recalculated the schedule';
    case 'baseline_drift_detected':
      return 'detected baseline drift';
    case 'risk_linked':
      return 'linked a risk';
    case 'risk_unlinked':
      return 'unlinked a risk';
    case 'assignee_added':
      return 'assigned a resource';
    case 'assignee_removed':
      return 'removed a resource';
    case 'assignee_units_changed':
      return 'changed an allocation';
    default:
      return et.replaceAll('_', ' ');
  }
}
