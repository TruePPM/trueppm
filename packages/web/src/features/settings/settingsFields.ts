import { ROLE_ADMIN, ROLE_MEMBER, ROLE_SCHEDULER } from '@/lib/roles';

/**
 * The declarative settings-field registry (#2324): one row per control that the
 * rail filter and the ⌘K palette can find and deep-link to. It feeds both, so
 * they cannot drift apart.
 *
 * `label` is also the DOM anchor: `FieldRow` stamps `data-settings-field={label}`
 * on its row, and any other control carries the attribute by hand.
 * `settingsFields.test.ts` fails when a row no longer matches its source file, or
 * a settings control is neither anchored to a row here nor listed, with a
 * reason, in `settingsFieldExclusions.ts`.
 *
 * Gating is the section's: a field is offered only when its section is in the
 * caller's rail (role and methodology already applied there). `requiresSection`
 * covers a field rendered only when another section is (agile-only fields), and
 * `minRole` one the page renders only from that role up on the entity in view;
 * an unknown role withholds it, since a result that opens nothing is worse than
 * a section-level one.
 */
export type SettingsFieldScope = 'workspace' | 'project' | 'program' | 'personal';

export interface SettingsField {
  scope: SettingsFieldScope;
  /** Rail item / section anchor id the control lives in. */
  section: string;
  /** Visible label, and the `data-settings-field` anchor. */
  label: string;
  keywords: string;
  /** Source file that renders the label, relative to `src/features/settings`. */
  source: string;
  requiresSection?: string;
  /** Lowest role on the project or program that gets this control rendered. */
  minRole?: number;
}

type Row = [SettingsFieldScope, string, string, string, string, string?, number?];

const ROWS: Row[] = [
  ['workspace', 'general', 'Workspace name', '', 'workspace/WorkspaceGeneralPage.tsx'],
  ['workspace', 'general', 'Workspace logo', 'brand image', 'workspace/WorkspaceGeneralPage.tsx'],
  ['workspace', 'general', 'Default timezone', 'time zone', 'workspace/WorkspaceGeneralPage.tsx'],
  [
    'workspace',
    'general',
    'Fiscal year starts',
    'financial year',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  [
    'workspace',
    'general',
    'Work week',
    'working days weekend',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  ['workspace', 'general', 'Default project view', 'landing', 'workspace/WorkspaceGeneralPage.tsx'],
  [
    'workspace',
    'general',
    'Iteration terminology',
    'sprint iteration naming',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  ['workspace', 'general', 'Holiday calendar', 'holidays', 'workspace/WorkspaceGeneralPage.tsx'],
  ['workspace', 'general', 'Allow guests', 'external guest', 'workspace/WorkspaceGeneralPage.tsx'],
  ['workspace', 'general', 'Public sharing', 'public link', 'workspace/WorkspaceGeneralPage.tsx'],
  [
    'workspace',
    'general',
    'Story picker shows Ready stories only, by default',
    'definition of ready',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  [
    'workspace',
    'general',
    'Keep Monte Carlo run history',
    'forecast retention',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  [
    'workspace',
    'general',
    'Run history limit',
    'forecast retention monte carlo purge',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  [
    'workspace',
    'general',
    'Near-critical threshold',
    'float slack critical path',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  [
    'workspace',
    'general',
    'Run attribution visible to',
    'forecast privacy',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  [
    'workspace',
    'general',
    'Duration change → percent complete',
    'progress recalculation',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  [
    'workspace',
    'general',
    'Program & project overrides',
    'inheritance lock',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  [
    'workspace',
    'general',
    'Programs & projects',
    'inheritance',
    'workspace/WorkspaceGeneralPage.tsx',
  ],
  ['workspace', 'agents', 'Agent read access', 'mcp ai llm', 'workspace/WorkspaceAgentsPage.tsx'],
  [
    'workspace',
    'attachments',
    'File attachments',
    'uploads',
    'workspace/WorkspaceAttachmentsPage.tsx',
  ],
  [
    'workspace',
    'attachments',
    'Allowed file types',
    'mime extensions',
    'workspace/WorkspaceAttachmentsPage.tsx',
  ],
  [
    'workspace',
    'attachments',
    'Programs & projects',
    'attachment overrides',
    'workspace/WorkspaceAttachmentsPage.tsx',
  ],
  [
    'workspace',
    'email',
    'Provider',
    'smtp host port username ses gmail relay',
    'workspace/WorkspaceEmailPage.tsx',
  ],
  ['workspace', 'email', 'Public URL', 'link base address', 'workspace/WorkspaceEmailPage.tsx'],
  ['workspace', 'email', 'From name', 'sender', 'workspace/WorkspaceEmailPage.tsx'],
  ['workspace', 'email', 'From address', 'sender email', 'workspace/WorkspaceEmailPage.tsx'],
  ['workspace', 'email', 'Reply-to', 'sender email', 'workspace/WorkspaceEmailPage.tsx'],
  ['workspace', 'email', 'DKIM selector', 'dns signing', 'workspace/WorkspaceEmailPage.tsx'],
  [
    'workspace',
    'email',
    'Max queued emails per batch',
    'throttle rate',
    'workspace/WorkspaceEmailPage.tsx',
  ],
  ['workspace', 'email', 'Throttle (per minute)', 'rate limit', 'workspace/WorkspaceEmailPage.tsx'],
  [
    'workspace',
    'feedback',
    'Report a bug control',
    'issue reporting',
    'workspace/WorkspaceFeedbackPage.tsx',
  ],
  ['workspace', 'feedback', 'Tracker URL', 'issue tracker', 'workspace/WorkspaceFeedbackPage.tsx'],
  [
    'workspace',
    'schedule',
    'Build mode',
    'schedule wbs outline',
    'workspace/WorkspaceSchedulePage.tsx',
  ],
  [
    'workspace',
    'rate-limit',
    'Rate limiting',
    'throttle proxy client address',
    'workspace/systemHealth/RequestSecurityCard.tsx',
  ],
  [
    'workspace',
    'retention',
    'Retention windows',
    'retention days keep age audit history',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Purge schedule',
    'purge frequency daily weekly time cron',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  ['workspace', 'areas', 'Agile', 'area module', 'lib/capabilities.ts'],
  ['workspace', 'areas', 'Resources', 'area module', 'lib/capabilities.ts'],
  ['workspace', 'areas', 'Time & cost', 'area module time tracking budget', 'lib/capabilities.ts'],
  ['workspace', 'areas', 'Agents', 'area module ai', 'lib/capabilities.ts'],
  ['project', 'general', 'Project name', '', 'project/ProjectGeneralPage.tsx'],
  ['project', 'general', 'Description', '', 'project/ProjectGeneralPage.tsx'],
  ['project', 'general', 'Project lead', 'owner manager', 'project/ProjectGeneralPage.tsx'],
  ['project', 'general', 'Program', '', 'project/ProjectGeneralPage.tsx'],
  ['project', 'general', 'Health', 'status rag', 'project/ProjectGeneralPage.tsx'],
  ['project', 'general', 'Visibility', 'private public', 'project/ProjectGeneralPage.tsx'],
  ['project', 'general', 'Allow guests', 'external guest', 'project/ProjectGeneralPage.tsx'],
  ['project', 'general', 'Public sharing', 'public link', 'project/ProjectGeneralPage.tsx'],
  [
    'project',
    'general',
    'Story picker shows Ready stories only, by default',
    'definition of ready',
    'project/ProjectGeneralPage.tsx',
  ],
  [
    'project',
    'general',
    'Keep Monte Carlo run history',
    'forecast retention',
    'project/ProjectGeneralPage.tsx',
  ],
  [
    'project',
    'general',
    'Run history limit',
    'forecast retention monte carlo',
    'project/ProjectGeneralPage.tsx',
  ],
  [
    'project',
    'general',
    'Near-critical threshold',
    'float slack critical path',
    'project/ProjectGeneralPage.tsx',
  ],
  [
    'project',
    'general',
    'Run attribution visible to',
    'forecast privacy',
    'project/ProjectGeneralPage.tsx',
  ],
  [
    'project',
    'general',
    'Duration change → percent complete',
    'progress recalculation',
    'project/ProjectGeneralPage.tsx',
  ],
  ['project', 'general', 'Timezone', 'time zone', 'project/ProjectGeneralPage.tsx'],
  [
    'project',
    'general',
    'Working calendar',
    'holidays working days',
    'project/ProjectGeneralPage.tsx',
  ],
  ['project', 'general', 'Default view', 'landing', 'project/ProjectGeneralPage.tsx'],
  ['project', 'general', 'Start date', '', 'project/ProjectGeneralPage.tsx'],
  [
    'project',
    'general',
    'Status date (data date)',
    'progress date',
    'project/ProjectGeneralPage.tsx',
  ],
  [
    'project',
    'general',
    'Backlog scoring model',
    'wsjf rice prioritization',
    'project/ProjectGeneralPage.tsx',
  ],
  ['project', 'general', 'Stale-task nudge after', 'reminder', 'project/ProjectGeneralPage.tsx'],
  [
    'project',
    'general',
    'Notify on end-date shift of',
    'alert slip',
    'project/ProjectGeneralPage.tsx',
  ],
  [
    'project',
    'general',
    'Iteration terminology',
    'sprint iteration naming',
    'project/ProjectGeneralPage.tsx',
    'team',
  ],
  [
    'project',
    'how-this-team-works',
    'Board cadence',
    'sprint kanban continuous flow',
    'project/ProjectWorkflowPage.tsx',
  ],
  [
    'project',
    'how-this-team-works',
    'Statuses',
    'board columns age limit aging color hide column',
    'project/ProjectWorkflowPage.tsx',
  ],
  [
    'project',
    'how-this-team-works',
    'Column WIP limits',
    'column limit max in progress max in-progress wip work in progress',
    'project/ProjectWorkflowPage.tsx',
  ],
  [
    'project',
    'how-this-team-works',
    'Parent task in a sprint',
    'guardrail warn block policy sprint',
    'hooks/useProjectGuardrailPolicy.ts',
    'team',
  ],
  [
    'project',
    'how-this-team-works',
    'Phase in a sprint',
    'guardrail warn block policy sprint',
    'hooks/useProjectGuardrailPolicy.ts',
    'team',
  ],
  [
    'project',
    'how-this-team-works',
    'Task scheduled outside the sprint window',
    'guardrail warn block policy sprint',
    'hooks/useProjectGuardrailPolicy.ts',
    'team',
  ],
  [
    'project',
    'how-this-team-works',
    'Recurring task in a sprint',
    'guardrail warn block policy sprint',
    'hooks/useProjectGuardrailPolicy.ts',
    'team',
  ],
  [
    'project',
    'how-this-team-works',
    'Subtasks split across sprints',
    'guardrail warn block policy sprint',
    'hooks/useProjectGuardrailPolicy.ts',
    'team',
  ],
  ['project', 'agents', 'Agent read access', 'mcp ai llm opt out', 'project/ProjectAgentsPage.tsx'],
  ['project', 'attachments', 'File attachments', 'uploads', 'project/ProjectAttachmentsPage.tsx'],
  [
    'project',
    'attachments',
    'Allowed file types',
    'mime extensions',
    'project/ProjectAttachmentsPage.tsx',
  ],
  ['project', 'surfaces', 'Reports', '', 'project/ProjectVisibilityPage.tsx'],
  ['project', 'surfaces', 'Time tracking', 'timesheet', 'project/ProjectVisibilityPage.tsx'],
  ['project', 'surfaces', 'Baselines', '', 'project/ProjectVisibilityPage.tsx'],
  [
    'project',
    'surfaces',
    'Monte-Carlo forecast',
    'forecast risk',
    'project/ProjectVisibilityPage.tsx',
  ],
  ['program', 'general', 'Program name', '', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Accent color', 'color', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Description', '', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Target date', 'deadline', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Program lead', 'owner manager', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Health', 'status rag', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Methodology', 'agile waterfall hybrid', 'program/ProgramGeneralPage.tsx'],
  [
    'program',
    'general',
    'Iteration terminology',
    'sprint iteration naming',
    'program/ProgramGeneralPage.tsx',
  ],
  ['program', 'general', 'Allow guests', 'external guest', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Public sharing', 'public link', 'program/ProgramGeneralPage.tsx'],
  [
    'program',
    'general',
    'Story picker shows Ready stories only, by default',
    'definition of ready',
    'program/ProgramGeneralPage.tsx',
  ],
  [
    'program',
    'general',
    'Keep Monte Carlo run history',
    'forecast retention',
    'program/ProgramGeneralPage.tsx',
  ],
  [
    'program',
    'general',
    'Run history limit',
    'forecast retention monte carlo',
    'program/ProgramGeneralPage.tsx',
  ],
  [
    'program',
    'general',
    'Near-critical threshold',
    'float slack critical path',
    'program/ProgramGeneralPage.tsx',
  ],
  [
    'program',
    'general',
    'Run attribution visible to',
    'forecast privacy',
    'program/ProgramGeneralPage.tsx',
  ],
  [
    'program',
    'general',
    'Duration change → percent complete',
    'progress recalculation',
    'program/ProgramGeneralPage.tsx',
  ],
  ['program', 'general', 'Estimation scale', 'story points', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Visibility', 'private public', 'program/ProgramGeneralPage.tsx'],
  ['program', 'general', 'Export program', 'download', 'program/ProgramGeneralPage.tsx'],
  [
    'program',
    'general',
    'Export program bundle',
    'download backup',
    'program/ProgramGeneralPage.tsx',
  ],
  ['program', 'agents', 'Agent read access', 'mcp ai llm', 'program/ProgramAgentsPage.tsx'],
  ['program', 'attachments', 'File attachments', 'uploads', 'program/ProgramAttachmentsPage.tsx'],
  [
    'program',
    'attachments',
    'Allowed file types',
    'mime extensions',
    'program/ProgramAttachmentsPage.tsx',
  ],
  [
    'program',
    'calendar',
    'Working calendar',
    'holidays working days',
    'program/ProgramCalendarPage.tsx',
  ],
  [
    'program',
    'risk',
    'Counts as slipping at',
    'risk escalation threshold slip policy cross-project',
    'program/ProgramRiskPolicyPage.tsx',
  ],
  ['workspace', 'members', 'Email', 'invite member address', 'workspace/WorkspaceMembersPage.tsx'],
  ['workspace', 'members', 'Role', 'invite workspace role', 'workspace/WorkspaceMembersPage.tsx'],
  [
    'workspace',
    'members',
    'Search members by name or email',
    'find person',
    'workspace/WorkspaceMembersPage.tsx',
  ],
  ['workspace', 'members', 'Filter by role', 'member list', 'workspace/WorkspaceMembersPage.tsx'],
  [
    'workspace',
    'methodology',
    'Default methodology',
    'agile waterfall hybrid delivery model',
    'workspace/WorkspaceMethodologyPage.tsx',
  ],
  [
    'workspace',
    'methodology',
    'Default estimation scale',
    'story points fibonacci t-shirt',
    'workspace/WorkspaceMethodologyPage.tsx',
  ],
  [
    'workspace',
    'methodology',
    'Program & project override policy',
    'inheritance lock methodology',
    'workspace/WorkspaceMethodologyPage.tsx',
  ],
  [
    'workspace',
    'calendar',
    'Default calendar',
    'working days holidays',
    'workspace/WorkspaceCalendarPage.tsx',
  ],
  [
    'workspace',
    'calendar',
    'Program & project override policy',
    'inheritance lock calendar',
    'workspace/WorkspaceCalendarPage.tsx',
  ],
  [
    'workspace',
    'danger',
    'Export all data',
    'download backup',
    'workspace/WorkspaceDangerPage.tsx',
  ],
  ['workspace', 'danger', 'Transfer ownership', 'new owner', 'workspace/WorkspaceDangerPage.tsx'],
  [
    'workspace',
    'danger',
    'Delete workspace — permanent',
    'destroy remove',
    'workspace/WorkspaceDangerPage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Frequency',
    'purge schedule daily weekly off day of week',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Time of day',
    'purge schedule utc cron',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'On failure',
    'purge schedule error stop continue',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Event history',
    'retention days keep purge audit',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Task runs',
    'retention days keep purge background jobs',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Webhook deliveries',
    'retention days keep purge integration log',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Import requests',
    'retention days keep purge ms project upload',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Sync batches',
    'retention days keep purge offline hours',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'workspace',
    'retention',
    'Soft-deleted projects',
    'retention days keep purge trash recover',
    'workspace/systemHealth/RetentionPurgePage.tsx',
  ],
  [
    'project',
    'how-this-team-works',
    'Methodology',
    'agile waterfall hybrid kanban',
    'project/ProjectMethodologyPage.tsx',
  ],
  [
    'project',
    'how-this-team-works',
    'Estimation scale',
    'story points',
    'project/ProjectMethodologyPage.tsx',
  ],
  [
    'project',
    'how-this-team-works',
    'Estimate governance',
    'three-point pert approval',
    'project/ProjectMethodologyPage.tsx',
  ],
  [
    'project',
    'how-this-team-works',
    'Phases',
    'wbs summary color',
    'project/ProjectWorkflowPage.tsx',
  ],
  [
    'project',
    'calendars',
    'Working calendar override',
    'base calendar holidays',
    'project/ProjectCalendarsPage.tsx',
    undefined,
    ROLE_SCHEDULER,
  ],
  [
    'project',
    'access',
    'Default role for new members',
    'permission',
    'members/DefaultMemberRoleSetting.tsx',
    undefined,
    ROLE_ADMIN,
  ],
  [
    'project',
    'labels',
    'New label name',
    'create tag chip',
    'project/ProjectLabelsPage.tsx',
    undefined,
    ROLE_MEMBER,
  ],
  [
    'project',
    'notifications',
    'Pause all notifications',
    'mute disable project',
    'project/ProjectNotificationsPage.tsx',
  ],
  [
    'project',
    'notifications',
    'Quiet hours',
    'do not disturb from until timezone',
    'project/ProjectNotificationsPage.tsx',
  ],
  [
    'project',
    'budget',
    'Budget',
    'cost bac money',
    'project/ProjectBudgetPage.tsx',
    undefined,
    ROLE_ADMIN,
  ],
  [
    'project',
    'budget',
    'Actual cost',
    'spend',
    'project/ProjectBudgetPage.tsx',
    undefined,
    ROLE_ADMIN,
  ],
  [
    'project',
    'budget',
    'Currency',
    'money iso',
    'project/ProjectBudgetPage.tsx',
    undefined,
    ROLE_ADMIN,
  ],
  [
    'project',
    'budget',
    'Who sees cost',
    'cost visibility privacy',
    'project/ProjectBudgetPage.tsx',
    undefined,
    ROLE_ADMIN,
  ],
  [
    'project',
    'budget',
    'Show cost on share links',
    'public link money',
    'project/ProjectBudgetPage.tsx',
    undefined,
    ROLE_ADMIN,
  ],
  [
    'project',
    'integrations',
    'Git-event automation',
    'github gitlab webhook secret branch commit',
    'components/integrations/GitAutomationManager.tsx',
    undefined,
    ROLE_ADMIN,
  ],
  [
    'project',
    'integrations',
    'Inbound API tokens',
    'api key ci task push',
    'components/integrations/ApiTokensManager.tsx',
  ],
  [
    'project',
    'integrations',
    'Outbound webhooks',
    'event delivery endpoint url signing secret',
    'components/integrations/WebhooksManager.tsx',
  ],
  [
    'program',
    'integrations',
    'Program API tokens',
    'api key ci task push',
    'components/integrations/ApiTokensManager.tsx',
  ],
  [
    'program',
    'integrations',
    'Program webhooks',
    'event delivery endpoint url signing secret',
    'components/integrations/WebhooksManager.tsx',
  ],
  [
    'project',
    'lifecycle',
    'Transfer ownership',
    'new project admin',
    'project/ProjectArchivePage.tsx',
  ],
  [
    'project',
    'lifecycle',
    'Export project',
    'download json seed',
    'project/ProjectArchivePage.tsx',
  ],
  [
    'project',
    'lifecycle',
    'Export bundle',
    'download backup attachments encryption passphrase',
    'project/ProjectArchivePage.tsx',
  ],
  [
    'project',
    'lifecycle',
    'Move to Trash',
    'delete remove restore',
    'project/ProjectArchivePage.tsx',
  ],
  [
    'project',
    'lifecycle',
    'Delete project — permanent',
    'destroy remove',
    'project/ProjectArchivePage.tsx',
  ],
  [
    'program',
    'lifecycle',
    'Transfer sponsorship',
    'new program admin owner',
    'program/ProgramArchivePage.tsx',
  ],
  ['program', 'lifecycle', 'Split into sub-programs', 'divide', 'program/ProgramArchivePage.tsx'],
  ['program', 'lifecycle', 'Delete program', 'destroy remove', 'program/ProgramArchivePage.tsx'],
  [
    'program',
    'risk',
    'Cross-project dependency slip',
    'propagation policy',
    'program/ProgramRiskPolicyPage.tsx',
  ],
  ['program', 'rollup', 'Enabled KPIs', 'health signals metrics', 'program/ProgramRollupPage.tsx'],
  [
    'program',
    'rollup',
    'Health aggregation policy',
    'worst average status',
    'program/ProgramRollupPage.tsx',
  ],
  [
    'program',
    'cadence',
    'Weekly email',
    'digest recipients program member',
    'program/ProgramDigestRecipients.tsx',
    undefined,
    ROLE_ADMIN,
  ],
  [
    'personal',
    'general',
    'Default landing screen',
    'home start page',
    '../me/MyGeneralPreferencesPage.tsx',
  ],
  ['personal', 'general', 'View focus', 'role context', '../me/MyGeneralPreferencesPage.tsx'],
  ['personal', 'general', 'Home screen', 'resource manager heat map', '../me/RmHomeToggle.tsx'],
  ['personal', 'general', 'Views', 'hide show tabs visibility', '../me/ViewVisibilitySection.tsx'],
  [
    'personal',
    'general',
    'Timezone & date format',
    'time zone locale',
    '../me/TimezoneFormatSection.tsx',
  ],
  ['personal', 'general', 'Date format', 'iso day month year', '../me/TimezoneFormatSection.tsx'],
  [
    'personal',
    'notifications',
    'Do Not Disturb',
    'mute pause snooze',
    '../me/NotificationPreferencesPage.tsx',
  ],
  [
    'personal',
    'connected-accounts',
    'Available sources',
    'jira external task token host url',
    '../me/ConnectedAccountsPage.tsx',
  ],
  [
    'personal',
    'connected-accounts',
    'Show the time you log in Jira',
    'worklog hours timesheet',
    '../me/ConnectedAccountsPage.tsx',
  ],
  ['project', 'general', 'Project key', 'code identifier url', '../keys/KeySettingsRow.tsx'],
  ['program', 'general', 'Program key', 'code identifier url', '../keys/KeySettingsRow.tsx'],
  [
    'project',
    'how-this-team-works',
    'Fields',
    'custom fields required show on card',
    'project/ProjectWorkflowPage.tsx',
  ],
  [
    'project',
    'lifecycle',
    'Archive project',
    'unarchive close out',
    'project/ProjectArchivePage.tsx',
  ],
  ['program', 'lifecycle', 'Close program', 'reopen archive', 'program/ProgramArchivePage.tsx'],
];

export const SETTINGS_FIELDS: readonly SettingsField[] = ROWS.map(
  ([scope, section, label, keywords, source, requiresSection, minRole]) => ({
    scope,
    section,
    label,
    keywords,
    source,
    requiresSection,
    minRole,
  }),
);

/** The fields of one section that this rail can show. */
export function settingsFieldsFor(
  scope: SettingsFieldScope,
  sectionId: string,
  visibleSectionIds: ReadonlySet<string>,
  role: number | null = null,
): SettingsField[] {
  if (!visibleSectionIds.has(sectionId)) return [];
  return SETTINGS_FIELDS.filter(
    (f) =>
      f.scope === scope &&
      f.section === sectionId &&
      (f.minRole === undefined || (role !== null && role >= f.minRole)) &&
      (f.requiresSection === undefined || visibleSectionIds.has(f.requiresSection)),
  );
}

/** Case-insensitive substring match over label + keywords; `query` is already trimmed. */
export function settingsFieldMatches(field: SettingsField, query: string): boolean {
  return `${field.label} ${field.keywords}`.toLowerCase().includes(query.toLowerCase());
}

/** `/settings#retention` (or a bare path + section) → the same place with `?field=`. */
export function settingsFieldHref(href: string, label: string): string {
  const [path, hash] = href.split('#');
  const hashSuffix = hash ? `#${hash}` : '';
  return `${path}?field=${encodeURIComponent(label)}${hashSuffix}`;
}

// An outline, not an inset ring: a card's own background would paint over a ring.
const HIGHLIGHT_CLASSES = [
  'outline',
  'outline-2',
  '-outline-offset-2',
  'outline-brand-primary',
  'rounded-control',
];
const HIGHLIGHT_MS = 2500;
const FOCUSABLE_CONTROL =
  'input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [role=switch]:not([disabled]), [role=radio][tabindex="0"]';
/** After the shell's own section scroll, which runs on the next animation frame. */
const FIRST_LOOK_MS = 150;
const GIVE_UP_MS = 8000;

/**
 * Scroll a field into view, focus its control and ring it. The section's data may
 * still be loading, so watch `root` until the anchor appears (or give up and stay
 * at the section top). The ring is static, and scrolling is instant under
 * `prefers-reduced-motion`.
 *
 * @returns a cancel function for a reveal that has not happened yet.
 */
export function revealSettingsField(
  root: HTMLElement,
  label: string,
  onDone: () => void,
): () => void {
  let done = false;
  let observer: MutationObserver | null = null;
  const stop = () => {
    done = true;
    observer?.disconnect();
    window.clearTimeout(firstLook);
    window.clearTimeout(giveUp);
  };
  const attempt = () => {
    if (done) return;
    const el = Array.from(root.querySelectorAll<HTMLElement>('[data-settings-field]')).find(
      (node) => node.dataset.settingsField === label,
    );
    if (!el) return;
    stop();
    showField(el);
    onDone();
  };
  const firstLook = window.setTimeout(() => {
    observer = new MutationObserver(attempt);
    observer.observe(root, { childList: true, subtree: true });
    attempt();
  }, FIRST_LOOK_MS);
  const giveUp = window.setTimeout(() => {
    stop();
    onDone();
  }, GIVE_UP_MS);
  return stop;
}

function showField(el: HTMLElement): void {
  const reduceMotion =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView?.({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
  // The anchor may be the control itself. Otherwise the control first: a row's
  // label column can hold a help button.
  const control = el.matches(FOCUSABLE_CONTROL)
    ? el
    : (el.querySelector<HTMLElement>(FOCUSABLE_CONTROL) ??
      el.querySelector<HTMLElement>('button:not([disabled]), a[href]'));
  if (control) {
    control.focus({ preventScroll: true });
  } else {
    el.tabIndex = -1;
    el.focus({ preventScroll: true });
  }
  el.classList.add(...HIGHLIGHT_CLASSES);
  window.setTimeout(() => el.classList.remove(...HIGHLIGHT_CLASSES), HIGHLIGHT_MS);
}
