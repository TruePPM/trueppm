/**
 * The declarative settings-field registry (#2324): one row per control that the
 * rail filter and the ⌘K palette can find and deep-link to. It feeds both, so
 * they cannot drift apart.
 *
 * `label` is also the DOM anchor: `FieldRow` stamps `data-settings-field={label}`
 * on its row, and any other control carries the attribute by hand.
 * `settingsFields.test.ts` fails when a row no longer matches its source file, or
 * a new literal `FieldRow` label is missing here.
 *
 * Gating is the section's: a field is offered only when its section is in the
 * caller's rail (role and methodology already applied there). `requiresSection`
 * covers a field rendered only when another section is (agile-only fields).
 *
 * A control that only renders for some saved state (an email provider's host or
 * region, the SSO drawer) is deliberately left out; its words are keywords on the
 * control that reveals it.
 */
export type SettingsFieldScope = 'workspace' | 'project' | 'program';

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
}

type Row = [SettingsFieldScope, string, string, string, string, string?];

const ROWS: Row[] = [
  ['workspace', 'general', 'Workspace name', '', 'workspace/WorkspaceGeneralPage.tsx'],
  ['workspace', 'general', 'Subdomain', 'url address', 'workspace/WorkspaceGeneralPage.tsx'],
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
  ['project', 'budget', 'Budget', 'cost bac', 'project/ProjectBudgetPage.tsx'],
  ['project', 'budget', 'Actual cost', 'spend', 'project/ProjectBudgetPage.tsx'],
  ['project', 'budget', 'Currency', 'money', 'project/ProjectBudgetPage.tsx'],
  [
    'project',
    'budget',
    'Who sees cost',
    'cost visibility privacy',
    'project/ProjectBudgetPage.tsx',
  ],
  ['project', 'budget', 'Show cost on share links', 'public cost', 'project/ProjectBudgetPage.tsx'],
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
    'Auto-escalate after',
    'risk escalation slip',
    'program/ProgramRiskPolicyPage.tsx',
  ],
];

export const SETTINGS_FIELDS: readonly SettingsField[] = ROWS.map(
  ([scope, section, label, keywords, source, requiresSection]) => ({
    scope,
    section,
    label,
    keywords,
    source,
    requiresSection,
  }),
);

/** The fields of one section that this rail can show. */
export function settingsFieldsFor(
  scope: SettingsFieldScope,
  sectionId: string,
  visibleSectionIds: ReadonlySet<string>,
): SettingsField[] {
  if (!visibleSectionIds.has(sectionId)) return [];
  return SETTINGS_FIELDS.filter(
    (f) =>
      f.scope === scope &&
      f.section === sectionId &&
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
  return `${path}?field=${encodeURIComponent(label)}${hash ? `#${hash}` : ''}`;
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
  // The control first: a row's label column can hold a help button.
  const control =
    el.querySelector<HTMLElement>(
      'input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [role=switch]:not([disabled]), [role=radio][tabindex="0"]',
    ) ?? el.querySelector<HTMLElement>('button:not([disabled]), a[href]');
  if (control) {
    control.focus({ preventScroll: true });
  } else {
    el.tabIndex = -1;
    el.focus({ preventScroll: true });
  }
  el.classList.add(...HIGHLIGHT_CLASSES);
  window.setTimeout(() => el.classList.remove(...HIGHLIGHT_CLASSES), HIGHLIGHT_MS);
}
