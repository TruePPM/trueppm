/**
 * The real OSS webhook event catalog (#638, ADR-0083) — every event the backend
 * can fire, grouped for the event picker.
 *
 * This list MUST stay in step with `WebhookEventType` in
 * `packages/api/src/trueppm_api/apps/webhooks/models.py`. It went stale by eight
 * real events (the #1073 sprint trio and the #1082 risk/baseline/comment five,
 * both of which shipped backend-only) because nothing compared the two — the
 * Python gate and the TS build each passed in isolation (#2883). The gate now
 * exists: `test_web_event_catalog_covers_every_backend_event` in
 * `packages/api/tests/apps/webhooks/test_webhook_format.py` reads *this file* and
 * fails in both directions — a backend event with no entry here, and an entry here
 * the backend cannot emit.
 *
 * Adding an event is therefore two edits, and the pytest gate is what tells you
 * about the second one.
 *
 * `time_entry.changed` and `timesheet.status_changed` are left out on purpose: only a
 * personal webhook (`/me/webhooks/`, API only) takes them, and the API refuses them on the
 * project and program webhooks this picker edits. The same test checks that.
 *
 * `isNew` marks the most recently added cohort (the sprint / risk / baseline /
 * comment events). It is a "look here" badge, not a version claim — retire it from
 * a cohort once a later one lands.
 */

export interface WebhookEventDef {
  id: string;
  label: string;
  isNew?: boolean;
  /** Delivery condition shown under the checkbox, when subscribing alone is not enough. */
  hint?: string;
  /** A program-level object: a project webhook can never receive it, so it is not offered. */
  programOnly?: boolean;
}

export interface WebhookEventGroup {
  category: string;
  events: WebhookEventDef[];
}

export const WEBHOOK_EVENT_CATALOG: WebhookEventGroup[] = [
  {
    category: 'Task',
    events: [
      { id: 'task.created', label: 'Task created' },
      { id: 'task.updated', label: 'Task updated' },
      { id: 'task.deleted', label: 'Task deleted' },
      { id: 'task.restored', label: 'Task restored' },
      { id: 'task.assigned', label: 'Task assigned' },
      { id: 'task.assignee_changed', label: 'Task reassigned' },
      { id: 'task.mentioned', label: 'Mentioned in a comment' },
      { id: 'task.due_date_changed', label: 'Deadline changed' },
    ],
  },
  {
    category: 'Workspace',
    events: [{ id: 'capabilities.changed', label: 'Areas turned on or off' }],
  },
  {
    category: 'Dependency',
    events: [
      { id: 'dependency.created', label: 'Dependency added' },
      { id: 'dependency.deleted', label: 'Dependency removed' },
    ],
  },
  {
    category: 'Schedule',
    events: [
      { id: 'schedule.recalculated', label: 'Schedule recalculated' },
      { id: 'schedule.change_undone', label: 'Schedule change undone', isNew: true },
      {
        id: 'schedule.finish_changed',
        label: 'Headline forecast changed',
        isNew: true,
        hint: 'Sent only when the team shares velocity outward.',
      },
    ],
  },
  {
    category: 'Project',
    events: [{ id: 'project.created', label: 'Project created' }],
  },
  {
    category: 'Sprint',
    events: [
      { id: 'sprint.activated', label: 'Sprint started', isNew: true },
      { id: 'sprint.closed', label: 'Sprint closed', isNew: true },
      { id: 'sprint.scope_changed', label: 'Scope change decided', isNew: true },
      {
        id: 'sprint.scope_change_requested',
        label: 'Scope change awaiting a decision',
        isNew: true,
      },
      {
        id: 'sprint.commitment_at_risk',
        label: 'Committed tasks at risk of missing the sprint end',
        isNew: true,
      },
    ],
  },
  {
    category: 'Risk',
    events: [
      { id: 'risk.opened', label: 'Risk opened', isNew: true },
      { id: 'risk.escalated', label: 'Risk severity increased', isNew: true },
      { id: 'risk.closed', label: 'Risk closed', isNew: true },
    ],
  },
  {
    category: 'Baseline',
    events: [
      { id: 'baseline.captured', label: 'Baseline captured', isNew: true },
      { id: 'baseline.kept', label: 'Baseline kept (variance stands)', isNew: true },
      { id: 'changeset.opened', label: 'Baseline changeset opened', isNew: true },
      { id: 'changeset.entry_added', label: 'Baseline changeset entry added', isNew: true },
      { id: 'changeset.entry_reasoned', label: 'Changeset entry given a reason', isNew: true },
    ],
  },
  {
    category: 'Comment',
    events: [{ id: 'comment.created', label: 'Comment added', isNew: true }],
  },
  {
    category: 'Time, resources and decisions',
    events: [
      { id: 'time_entry.logged', label: 'Time logged', isNew: true },
      { id: 'resource.assigned', label: 'Resource assigned to a task', isNew: true },
      { id: 'resource.unassigned', label: 'Resource unassigned from a task', isNew: true },
      { id: 'decision.recorded', label: 'Decision recorded', isNew: true },
    ],
  },
  {
    category: 'Program backlog',
    events: [
      {
        id: 'backlog_item.status_changed',
        label: 'Backlog item status changed',
        isNew: true,
        programOnly: true,
      },
    ],
  },
];

/**
 * Flat list of every event id this build knows how to render.
 *
 * Used to *partition* a saved webhook's subscriptions into rendered and
 * unrendered — never to filter the unrendered ones away. See
 * `WebhookEditorModal`: narrowing a saved webhook to this list and PATCHing the
 * result silently deleted every subscription the picker had not caught up with.
 */
export const ALL_WEBHOOK_EVENT_IDS: string[] = WEBHOOK_EVENT_CATALOG.flatMap((g) =>
  g.events.map((e) => e.id),
);

export interface WebhookFormatDef {
  value: string;
  label: string;
  /** Every listed format ships in OSS; one-way outbound delivery is not the Enterprise integration hub (#4617). */
  available: boolean;
  hint: string;
}

export const WEBHOOK_FORMATS: WebhookFormatDef[] = [
  { value: 'generic', label: 'Generic (JSON)', available: true, hint: 'Raw event envelope.' },
  {
    value: 'slack',
    label: 'Slack',
    available: true,
    // NOT Block Kit — the renderer emits `text` + one legacy `attachments` entry,
    // which is exactly why it also works with Discord and Mattermost (#2885).
    // Claiming Block Kit set an expectation the payload does not meet.
    hint: 'Slack message with an attachment (also works with Discord & Mattermost).',
  },
  // Discord and PagerDuty are deliberately absent: the API has no renderer for
  // them (Discord incoming webhooks accept the Slack-compatible payload above),
  // and listing them as disabled "Enterprise" chips is an upsell teaser in the
  // OSS daily path (web rule 231). Add one here only when a renderer ships.
];
