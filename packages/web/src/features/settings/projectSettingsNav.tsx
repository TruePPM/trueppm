import type { ReactNode } from 'react';
import { ROLE_ADMIN, ROLE_SCHEDULER } from '@/lib/roles';
import type { SettingsNavGroup } from './SettingsShell';
import {
  ResourcesIcon,
  SprintIcon,
  SettingsIcon,
  WarningIcon,
  CalendarIcon,
  LockIcon,
  TagIcon,
  EyeOffIcon,
  PaperclipIcon,
  ClockIcon,
  LayoutIcon,
  ShareIcon,
  PlugIcon,
  BellIcon,
  BudgetIcon,
  AgentIcon,
  CopyIcon,
  SeededUntouchedIcon,
  ToolsIcon,
  ListIcon,
} from '@/components/Icons';

function NavIcon({ children }: { children: ReactNode }) {
  return (
    <span className="w-4 h-4 inline-flex items-center justify-center shrink-0">{children}</span>
  );
}

/**
 * The retired rows' block ids inside the consolidated team-workflow section, and the
 * section's own id (#2969). Declared beside the rail so this module never imports a
 * section page: the command palette reads it, and it ships in the shell chunk.
 */
export const TEAM_WORKFLOW_SUBSECTION_IDS = ['methodology', 'workflow', 'guardrails'] as const;

/** The consolidated section's own id, and the target every retired anchor resolves to. */
export const TEAM_WORKFLOW_SECTION_ID = 'how-this-team-works';

/**
 * The project settings rail (issue 2425).
 *
 * Lifted out of the component so the glyph-uniqueness invariant can be asserted
 * directly on the data. A repeated glyph inside one group is negative information:
 * it teaches the eye to stop scanning the column, which costs the rows whose icon
 * does mean something.
 *
 * @param showTeamTab methodology is AGILE or HYBRID, so the Team and Signal
 *   privacy rows apply; both are hidden for pre-methodology projects.
 * @param iterationSingular the project's own word for an iteration ("Sprint"),
 *   which titles the guardrails row.
 */
/**
 * The rail a project member who is **not** an admin anywhere sees (#2971).
 *
 * Project settings used to be admin-only end to end: `RequireAdminSettings`
 * bounced anyone whose `can_access_admin_settings` was false, on the reasonable
 * ADR-0122 grounds that a shell full of controls they cannot use reads as "not my
 * tool". That stops being reasonable the moment one of the sections is a *report
 * about them*. #2971's requirement is not "the endpoint answers a Viewer" — it is
 * that the team can open what is said about their project, and a page they are
 * redirected off is not open.
 *
 * So the page now admits them and shows exactly the sections they can act on,
 * which today is one. Kept as its own builder rather than a filter over the admin
 * rail so the set is a **declared allow-list**: a section becomes member-visible by
 * being named here, never by a predicate somewhere else changing shape.
 */
/**
 * Retired project-settings anchors → the section that absorbed them (#2969).
 *
 * Handed to `SettingsShell`, which rewrites a stale `…/settings#<slug>` hash to
 * the live one. The route half of the same promise lives in `router.tsx` as
 * `SectionRedirect` entries; both halves are needed because a hash is not part of
 * the path a route matches, so no router config can see one.
 *
 * Entries are never removed. The cost of keeping one is a map row; the cost of
 * dropping one is somebody's bookmark landing at the top of a long page with no
 * indication why.
 */
export const PROJECT_SETTINGS_ANCHOR_ALIASES: Record<string, string> = Object.fromEntries(
  TEAM_WORKFLOW_SUBSECTION_IDS.map((id) => [id, TEAM_WORKFLOW_SECTION_ID]),
);

/** Which project-settings rail applies: a tri-state, not a boolean (#3005, rule 302). */
export type ProjectSettingsRail = 'loading' | 'admin' | 'member';

/**
 * Decides the rail from the caller's role on THIS project (`project.my_role`, the
 * server's per-project fact) rather than the org-wide `can_access_admin_settings`,
 * which is true for an Admin on any other project and so over-raised the admin rail
 * on projects where the caller is only a Member (#3005).
 *
 * - `loading` — the project payload has not resolved; no per-project verdict exists.
 * - `admin`   — `my_role >= ROLE_ADMIN`, or a workspace admin (who may hold no
 *   membership at all, so `my_role` is `null`).
 * - `member`  — everything else.
 *
 * When the payload omits `my_role` entirely (a fixture or server older than ADR-0186)
 * we fall back to the org-wide flag so the page keeps working; the real serializer
 * always emits the key.
 */
export function resolveProjectSettingsRail(input: {
  projectResolved: boolean;
  /** The project GET errored (as opposed to still in flight) and no payload exists. */
  projectFailed?: boolean;
  myRole: number | null | undefined;
  isWorkspaceAdmin: boolean | null | undefined;
  canAccessAdminSettings: boolean | undefined;
}): ProjectSettingsRail {
  if (!input.projectResolved) {
    // A FAILED project GET never resolves, so 'loading' would hide the admin sections
    // that own the error + Retry affordance forever. Fall back to the org-wide flag
    // (the pre-#3005 behavior); an in-flight query still withholds the admin rail.
    if (input.projectFailed === true) {
      return input.canAccessAdminSettings === true || input.isWorkspaceAdmin === true
        ? 'admin'
        : 'member';
    }
    return 'loading';
  }
  if (input.isWorkspaceAdmin === true) return 'admin';
  if (input.myRole === undefined) {
    return input.canAccessAdminSettings === true ? 'admin' : 'member';
  }
  return input.myRole !== null && input.myRole >= ROLE_ADMIN ? 'admin' : 'member';
}

/**
 * Whether the reduced member rail renders. Named for the OUTPUT (rule 379):
 * the full admin rail is an affordance, so anything but a resolved `admin` — including
 * `loading` — withholds it.
 */
export function shouldShowProjectMemberRail(rail: ProjectSettingsRail): boolean {
  return rail !== 'admin';
}

/**
 * May this caller download the redacted schedule export (#5197)? Scheduler or above on THIS
 * project, and nothing else: the server's `IsProjectScheduler` is a pure ProjectMembership
 * lookup with no workspace-admin bypass, so a non-member admin would be shown a button
 * the server refuses. Pessimistic on an unknown role: an affordance that 403s is worse
 * than a beat of absence.
 */
export function canExportScheduleForBugReport(input: {
  myRole: number | null | undefined;
}): boolean {
  return input.myRole != null && input.myRole >= ROLE_SCHEDULER;
}

const DIAGNOSTICS_NAV_ITEM = {
  id: 'diagnostics',
  label: 'Diagnostics',
  keywords: 'bug report export schedule download engine input redacted support issue',
  icon: (
    <NavIcon>
      <ToolsIcon aria-hidden="true" />
    </NavIcon>
  ),
};

/** Read-only, and every member may read the same facts off the project record (#3717). */
const EFFECTIVE_CONFIGURATION_NAV_ITEM = {
  id: 'effective-configuration',
  label: 'Effective configuration',
  keywords: 'why inherited resolved override scope source workspace program default policy locked',
  icon: (
    <NavIcon>
      <ListIcon aria-hidden="true" />
    </NavIcon>
  ),
};

export function buildProjectSettingsMemberNav(
  options: { canExportSchedule?: boolean } = {},
): SettingsNavGroup[] {
  const groups: SettingsNavGroup[] = [
    {
      label: 'Your project',
      items: [
        {
          id: 'template-divergence',
          label: 'Template divergence',
          keywords: 'divergence digest template drift adapted unchanged reported governance',
          icon: (
            <NavIcon>
              <SeededUntouchedIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        EFFECTIVE_CONFIGURATION_NAV_ITEM,
        // Read-only here: why the plan's reference moved is the team's to read (#4813),
        // and the server's floor for the trail is any project member.
        {
          id: 'baselines',
          label: 'Baselines',
          keywords: 'rebaseline change control trail variance commitment history',
          icon: (
            <NavIcon>
              <ClockIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
      ],
    },
  ];
  // A Scheduler is below the admin rail but is entitled to this one action, so it is the
  // single allow-listed addition to the member rail.
  if (options.canExportSchedule === true) {
    groups.push({ label: 'Support', items: [DIAGNOSTICS_NAV_ITEM] });
  }
  return groups;
}

export function buildProjectSettingsNav({
  showTeamTab,
  iterationSingular,
  canExportSchedule = false,
}: {
  showTeamTab: boolean;
  iterationSingular: string;
  canExportSchedule?: boolean;
}): SettingsNavGroup[] {
  return [
    // Common: what nearly every project has to decide before the team can use it (who is
    // in, how they work, which days count), plus the one list people return to while
    // working (labels). Everything else has a working default or is a policy, an
    // occasional act or a report, so it sits in the Advanced tier below.
    {
      label: 'Common',
      items: [
        {
          id: 'general',
          label: 'General',
          keywords: 'name description code project',
          icon: (
            <NavIcon>
              <SettingsIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'access',
          label: 'Access',
          keywords: 'members permissions roles visibility rbac',
          icon: (
            <NavIcon>
              <LockIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          // The three agile-configuration anchors collapsed into one row (#2969).
          // `keywords` carries every term the retired rows answered to — a rail
          // search for "guardrails", "statuses" or "waterfall" must still land
          // somewhere, and this row is now the only place any of them lives.
          id: TEAM_WORKFLOW_SECTION_ID,
          label: 'How this team works',
          // Both iteration nouns unconditionally, not just the configured one: the
          // retired Guardrails row carried `sprint iteration`, so a project that
          // calls its container an Iteration must still answer to "sprint" and vice
          // versa. Dropping one is an empty rail with no explanation.
          keywords: `methodology agile scrum kanban waterfall hybrid workflow fields board states phases statuses board columns lanes wip limits capacity custom fields cadence sprint iteration ${iterationSingular} guardrails policy`,
          icon: (
            <NavIcon>
              <SprintIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        ...(showTeamTab
          ? [
              {
                id: 'team',
                label: 'Team',
                keywords: 'members capacity roster assignees',
                icon: (
                  <NavIcon>
                    <ResourcesIcon aria-hidden="true" />
                  </NavIcon>
                ),
              },
            ]
          : []),
        {
          id: 'calendars',
          label: 'Working calendars',
          keywords: 'holidays working days hours timezone',
          icon: (
            <NavIcon>
              <CalendarIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'labels',
          label: 'Labels',
          keywords: 'tags colors chips categorize',
          icon: (
            <NavIcon>
              <TagIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
      ],
    },
    {
      label: 'Setup',
      tier: 'advanced',
      items: [
        {
          id: 'budget',
          label: 'Budget',
          keywords: 'cost money currency actual spend bac',
          icon: (
            <NavIcon>
              <BudgetIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'templates',
          label: 'Templates',
          keywords: 'template publish reuse shape skeleton starter',
          icon: (
            <NavIcon>
              <CopyIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          // Its own row rather than a block folded into Templates (#2971). The
          // requirement is that the team can *find* what is reported about them;
          // a rail row with its own keywords and its own `#template-divergence`
          // anchor is findable, and a paragraph below a publish form is not.
          id: 'template-divergence',
          label: 'Template divergence',
          keywords: 'divergence digest template drift adapted unchanged reported governance',
          icon: (
            <NavIcon>
              <SeededUntouchedIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
      ],
    },
    {
      label: 'Configuration',
      tier: 'advanced',
      items: [
        EFFECTIVE_CONFIGURATION_NAV_ITEM,
        ...(showTeamTab
          ? [
              {
                id: 'signal-privacy',
                label: 'Signal privacy',
                keywords: 'anonymize retro sentiment confidential',
                icon: (
                  <NavIcon>
                    <EyeOffIcon aria-hidden="true" />
                  </NavIcon>
                ),
              },
            ]
          : []),
        {
          id: 'baselines',
          label: 'Baselines',
          keywords: 'rebaseline change control trail variance commitment history',
          icon: (
            <NavIcon>
              <ClockIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'attachments',
          label: 'Attachments',
          keywords: 'files uploads storage size limit',
          icon: (
            <NavIcon>
              <PaperclipIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'surfaces',
          label: 'Surfaces',
          keywords: 'views tabs overview board schedule wbs table',
          icon: (
            <NavIcon>
              <LayoutIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'sharing',
          label: 'Sharing',
          keywords: 'public link share external guest',
          icon: (
            <NavIcon>
              <ShareIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'agents',
          label: 'Agents',
          keywords: 'ai agent mcp llm assistant read access opt out consent privacy',
          icon: (
            <NavIcon>
              <AgentIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'integrations',
          label: 'Integrations',
          keywords: 'jira gitlab connect external source',
          icon: (
            <NavIcon>
              <PlugIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'notifications',
          label: 'Notifications',
          keywords: 'email alerts mentions digest',
          icon: (
            <NavIcon>
              <BellIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        ...(canExportSchedule ? [DIAGNOSTICS_NAV_ITEM] : []),
      ],
    },
    {
      label: 'Danger',
      tier: 'advanced',
      items: [
        {
          id: 'lifecycle',
          label: 'Lifecycle',
          keywords: 'archive close delete complete status',
          icon: (
            <NavIcon>
              <WarningIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
      ],
    },
  ];
}
