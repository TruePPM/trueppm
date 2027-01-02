import { reachablePath } from '@/lib/capabilities';
import { useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router';

import type { useProjects } from '@/hooks/useProjects';
import { useSearchableProjects } from '@/hooks/useSearchableProjects';
import { usePrograms } from '@/hooks/usePrograms';
import { useCarriedFilters } from '@/features/shell/useCarriedFilters';
import { useProjectId } from '@/hooks/useProjectId';
import { useProgramId } from '@/hooks/useProgramId';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { kindLabel, tileKind } from '@/features/resources/resourceKind';
import { useResourceSearch } from '@/hooks/useResourceSearch';
import { useOmniSearch } from '@/hooks/useOmniSearch';
import { useRecentProjects } from '@/hooks/useRecentProjects';
import { useActiveSprint } from '@/hooks/useSprints';
import { formatRelative } from '@/lib/formatRelative';
import { useCurrentSprintTargets } from '@/hooks/useCurrentSprintTargets';
import { useCanManageBacklog } from '@/hooks/useMyFacets';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { canEditTask } from '@/lib/roles';
import { readLastTask, type LastTask } from '@/lib/lastTask';
import { WORKSPACE_ADMIN_ROLE } from '@/hooks/useIsWorkspaceAdmin';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useLabels } from '@/hooks/useLabels';
import { usePinned, useTogglePin } from '@/hooks/usePins';
import { isMemberProgram, isMemberProject } from '@/lib/projectMembership';
import { useShellStore } from '@/stores/shellStore';
import { useThemeStore, type Theme } from '@/stores/themeStore';
import { useTimeEditStore, type LogTimeTask } from '@/features/timeentry/timeEditStore';
import { useCommandPaletteStore } from '@/stores/commandPaletteStore';
import { useTaskDrawerStore } from '@/stores/taskDrawerStore';
import { isTabVisibleForMethodology } from '@/features/shell/methodologyTabs';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useFeatureFlag } from '@/lib/featureFlags';
import { VIEW_TAB_META } from '@/features/shell/viewMeta';
import type { Methodology } from '@/types';
import type { CommandItem, PinTarget } from './commandItems';
import { buildOmniSearchItems } from './omniSearch';
import { buildRefItems } from './refSearch';
import { buildSettingsFields, buildSettingsSections } from './settingsItems';
import {
  RECENT_SETTINGS_SHOWN,
  useRecentSettingIds,
  useRecordSettingsVisits,
} from './recentSettings';
import { useEntitySettings } from './useEntitySettings';
import { usePaletteRefLookup } from '@/hooks/usePaletteRefLookup';
import { useFeedbackStore } from '@/stores/feedbackStore';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { useWorkspaceSettings } from '@/features/settings/hooks/useWorkspaceSettings';
import { programPath, projectPath } from '@/lib/refPath';

const THEME_CYCLE: Record<Theme, Theme> = { light: 'dark', dark: 'auto', auto: 'light' };

/** Humanize a TaskStatus enum ("IN_PROGRESS" → "In progress") for the task detail
 *  line. Tolerates a missing status — nested/WS-delta task payloads can omit it,
 *  in which case the detail line just drops the status segment. */
function formatStatus(status: string | null | undefined): string {
  if (!status) return '';
  const lower = status.replaceAll('_', ' ').toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

// Action wrappers threaded through every section builder: `act` closes the
// overlay before running an effect; `go` is `act` specialized to a route push.
type Act = (fn: () => void) => () => void;
type Go = (path: string) => () => void;

// Hook-derived data shapes, so the section builders below can live at module
// scope (keeping the useMemo body's cognitive complexity low, issue 2369) while
// still tracking the hooks' real return types.
type ScheduleTasks = ReturnType<typeof useScheduleTasks>['tasks'];
type TaskItem = NonNullable<ScheduleTasks>[number];
type ActiveSprintData = ReturnType<typeof useActiveSprint>['sprint'];
type SprintTargets = ReturnType<typeof useCurrentSprintTargets>;
type ProjectsData = ReturnType<typeof useProjects>['data'];
type ProgramsData = ReturnType<typeof usePrograms>['data'];
type ProjectItem = NonNullable<ProjectsData>[number];
type PeopleData = ReturnType<typeof useResourceSearch>['data'];
type RecentProjectsData = ReturnType<typeof useRecentProjects>['data'];
type PinnedData = ReturnType<typeof usePinned>['data'];
type CurrentUser = ReturnType<typeof useCurrentUser>['user'];
type IterationLabel = ReturnType<typeof useIterationLabel>;
type LabelsData = ReturnType<typeof useLabels>['data'];

// ---- Jump to current sprint (first-class, top-ranked) ----------------------
// The issue 1594 headline action: one entry per team with a live ACTIVE sprint,
// each landing directly on that sprint's board (`?sprint=` scope). Works from
// anywhere (not just a project route) so a multi-team Scrum Master reaches any
// of their boards without hunting through the SPRINT view tabs.
function buildSprintJumps(sprintTargets: SprintTargets, go: Go): CommandItem[] {
  return sprintTargets.map((t) => ({
    id: `sprint:${t.sprintId}`,
    label: `Current sprint — ${t.sprintName}`,
    group: 'sprint',
    tag: 'Sprint',
    detail: t.projectName,
    keywords: `jump current active sprint board ${t.projectName}`,
    run: go(t.path),
  }));
}

// ---- Tier 2: Tasks (current project) ---------------------------------------
// Built for every current-project task; the palette query filters them and caps
// the visible set. Split into two disjoint groups (ADR-0508/#1557): tasks in the
// current project's ACTIVE sprint land in `sprintTask` (raised cap 25), everything
// else in `task` (cap 8). A task is in exactly one group, so keyboard nav stays
// single-listed. With no active sprint, `sprintTaskItems` is empty and `taskItems`
// holds every task — unchanged behavior for Waterfall / no-sprint projects.
function buildTaskItems(
  tier2Id: string | undefined,
  tasks: ScheduleTasks,
  activeSprint: ActiveSprintData,
  act: Act,
  openTask: (task: TaskItem, projectId: string) => void,
): { sprintTaskItems: CommandItem[]; taskItems: CommandItem[] } {
  const sprintTaskItems: CommandItem[] = [];
  const taskItems: CommandItem[] = [];
  if (!tier2Id) return { sprintTaskItems, taskItems };
  const activeSprintId = activeSprint?.id ?? null;
  for (const task of tasks ?? []) {
    const detail = [task.wbs, formatStatus(task.status)].filter(Boolean).join(' · ');
    const inActiveSprint = activeSprintId !== null && task.sprintId === activeSprintId;
    (inActiveSprint ? sprintTaskItems : taskItems).push({
      id: `task:${task.id}`,
      label: `Open task: ${task.name}`,
      group: inActiveSprint ? 'sprintTask' : 'task',
      tag: 'Task',
      detail,
      keywords: `${task.qualifiedId ?? task.shortIdDisplay ?? ''} ${task.shortId ?? ''} ${task.wbs ?? ''} ${task.status ?? ''}`,
      run: act(() => openTask(task, tier2Id)),
    });
  }
  return { sprintTaskItems, taskItems };
}

// ---- Tier 2: Current project (sprint retro + role-gated grooming + hidden) --
function buildCurrentItems(
  tier2Id: string | undefined,
  currentProject: ProjectItem | null,
  activeSprint: ActiveSprintData,
  canManageBacklog: boolean,
  user: CurrentUser,
  iteration: IterationLabel,
  go: Go,
  carried: (toView: string) => string,
): CommandItem[] {
  const currentItems: CommandItem[] = [];
  if (!tier2Id) return currentItems;
  const projectName = currentProject?.name ?? 'this project';
  // The in-context active sprint's *board* jump lives in the top-ranked `sprint`
  // group (issue 1594); the retro jump stays here as an in-context target.
  if (activeSprint) {
    currentItems.push({
      id: `current:retro:${tier2Id}`,
      label: `Open ${activeSprint.name} retro`,
      group: 'current',
      tag: 'Sprint',
      keywords: 'retrospective sprint',
      // Deep-link the active sprint so the view selects it directly (#2046),
      // rather than landing on the default selection.
      run: go(`/projects/${tier2Id}/sprints?sprint=${activeSprint.id}`),
    });
  }
  // The Decisions log is a tab inside Reports with no nav entry of its own, so
  // ⌘K is how it is found by name (#1783).
  currentItems.push({
    id: `current:decisions:${tier2Id}`,
    label: 'Go to Decisions',
    group: 'current',
    tag: 'View',
    keywords: 'decision log reports',
    run: go(`/projects/${tier2Id}/reports?tab=decisions`),
  });
  // Role/facet-gated: backlog grooming is Product-Owner-facet or Admin+ only, and
  // only meaningful on a methodology that has a backlog (ADR-0105). The gate reads
  // the server-provided role/facets — never an invented client rule.
  if (canManageBacklog && currentProject?.methodology !== 'WATERFALL') {
    currentItems.push({
      id: `current:groom:${tier2Id}`,
      label: `Groom backlog — ${projectName}`,
      group: 'current',
      tag: 'Backlog',
      keywords: 'product backlog grooming prioritize',
      run: go(`/projects/${tier2Id}/product-backlog`),
    });
  }
  // Hidden views stay reachable via ⌘K (ADR-0139). Surface a "Go to {label}" jump
  // for each view the user has personally hidden that *would* be visible for this
  // project's methodology — methodology-hidden views are excluded (the user can't
  // hide those, and they communicate "not how we work here").
  const hiddenViews = new Set(user?.hidden_views ?? []);
  if (hiddenViews.size === 0) return currentItems;
  const methodology: Methodology = currentProject?.methodology ?? 'HYBRID';
  for (const view of hiddenViews) {
    if (!isTabVisibleForMethodology(view, methodology)) continue;
    const label = view === 'sprints' ? iteration.plural : VIEW_TAB_META[view]?.label;
    if (!label) continue;
    currentItems.push({
      id: `current:hidden-view:${tier2Id}:${view}`,
      label: `Go to ${label}`,
      group: 'current',
      tag: 'View',
      keywords: `view hidden ${view}`,
      run: go(`/projects/${tier2Id}/${view}${carried(view)}`),
    });
  }
  return currentItems;
}

// ---- People (global, query-gated) ------------------------------------------
// Server-searched resources (ADR-0401/#1940). Selecting one opens the Directory
// pre-filtered to that name (`/resources?q=`) — there is no per-resource
// detail route, so the Directory + seeded search is the destination.
function buildPeopleItems(peopleEnabled: boolean, people: PeopleData, go: Go): CommandItem[] {
  if (!peopleEnabled) return [];
  return (people ?? []).map((person) => ({
    id: `person:${person.id}`,
    label: person.name,
    group: 'person',
    tag: kindLabel(person.kind ?? 'person'),
    resourceKind: person.kind,
    keywords: tileKind(person.kind)
      ? `resource ${kindLabel(person.kind!)} ${person.name}`
      : `person resource member teammate ${person.name}`,
    run: go(`/resources?q=${encodeURIComponent(person.name)}`),
  }));
}

// ---- Recent (cold-only recently-visited projects) --------------------------
// ADR-0508/#1557. Bare project name + "{program} · {relative}" recency hint. Cold,
// a project can appear in BOTH `recent` and the full `jump` list — the intentional
// Spotlight shortcut-strip pattern (web-rule 268). Deep-links to project overview
// (the one view present for every methodology).
function buildRecentItems(
  recentEnabled: boolean,
  recentProjects: RecentProjectsData,
  go: Go,
): CommandItem[] {
  if (!recentEnabled) return [];
  return (recentProjects ?? []).map((rp) => ({
    id: `recent:${rp.id}`,
    label: rp.name,
    group: 'recent' as const,
    tag: 'Project',
    detail: [rp.program_name, formatRelative(new Date(rp.visited_at))].filter(Boolean).join(' · '),
    keywords: `recent recently visited project ${rp.program_name ?? ''}`,
    run: go(`/projects/${rp.id}`),
  }));
}

// ---- Pinned (cold-only, the caller's own pins) -----------------------------
// #2390, design §4.6. Sits ABOVE `recent` cold: a pin is a standing intent, a
// recent visit is an accident of history. Reads the same `/me/pinned/`
// cache the rail does, so the two can never disagree. A project pin opens the bare
// project URL (rule 499), so it lands on the view last used there; a program has
// no such memory and opens its Overview.
function buildPinnedItems(
  pinnedEnabled: boolean,
  pinned: PinnedData,
  projects: ProjectsData,
  go: Go,
): CommandItem[] {
  if (!pinnedEnabled) return [];
  // A WORKSPACE project opens for a non-member, but its pin needs membership.
  const readOnly = new Set((projects ?? []).filter((p) => !isMemberProject(p)).map((p) => p.id));
  return (pinned ?? []).map((p) => ({
    id: `pinned:${p.kind}:${p.id}`,
    label: p.name,
    group: 'pinned' as const,
    tag: p.kind === 'program' ? 'Program' : 'Project',
    detail: p.program_name ?? undefined,
    keywords: `pinned pin ${p.code ?? ''} ${p.program_name ?? ''}`,
    pinTarget: readOnly.has(p.id)
      ? undefined
      : { kind: p.kind, id: p.id, name: p.name, pinned: true },
    run: go(p.kind === 'program' ? `/programs/${p.id}/overview` : `/projects/${p.id}`),
  }));
}

// ---- Pin / unpin as searchable commands ------------------------------------
// #2390, design §4.6: "the keyboard-only path that needs no glyph at all".
// Query-gated — a cold palette listing an Unpin command for every project the
// user can reach would bury the navigation it exists to provide.
function buildPinActions(
  enabled: boolean,
  projects: ProjectsData,
  programs: ProgramsData,
  togglePin: (target: PinTarget) => void,
  act: Act,
): CommandItem[] {
  if (!enabled) return [];
  const targets: PinTarget[] = [
    ...(projects ?? []).filter(isMemberProject).map((p) => ({
      kind: 'project' as const,
      id: p.id,
      name: p.name,
      pinned: p.isPinned ?? false,
    })),
    ...(programs ?? []).filter(isMemberProgram).map((p) => ({
      kind: 'program' as const,
      id: p.id,
      name: p.name,
      pinned: p.is_pinned,
    })),
  ];
  return targets.map((t) => ({
    id: `action:pin:${t.kind}:${t.id}`,
    label: `${t.pinned ? 'Unpin' : 'Pin'} ${t.name}`,
    group: 'action' as const,
    tag: 'Action',
    keywords: `pin unpin pinned favorite ${t.name}`,
    pinTarget: t,
    run: act(() => togglePin(t)),
  }));
}

// ---- Tier 1: Jump to (global) + always-findable Settings landings ----------
function buildJumps(
  programs: ProgramsData,
  projects: ProjectsData,
  isWorkspaceAdmin: boolean,
  go: Go,
): CommandItem[] {
  const jumps: CommandItem[] = [
    { id: 'jump:my-work', label: 'My Work', group: 'jump', tag: 'View', run: go('/me/work') },
    // The cross-project files-and-links page (#5568). Shell v2 has no rail row for
    // it, so this and the My Work header link are its in-app routes.
    {
      id: 'jump:my-assets',
      label: 'My Assets',
      group: 'jump',
      tag: 'View',
      keywords: 'files links attachments documents assets',
      run: go('/me/assets'),
    },
    {
      id: 'jump:inbox',
      label: 'Notifications',
      group: 'jump',
      tag: 'View',
      keywords: 'notifications inbox',
      run: go('/me/notifications'),
    },
    { id: 'jump:programs', label: 'Programs', group: 'jump', tag: 'View', run: go('/programs') },
  ];
  // A program whose pages refuse this person is left out, not shown dead (ADR-1740 §4).
  for (const program of (programs ?? []).filter(isMemberProgram)) {
    jumps.push({
      id: `jump:program:${program.id}`,
      label: program.name,
      group: 'jump',
      tag: 'Program',
      keywords: program.code,
      // Carries a pin target so the accelerator works on any navigable row, not
      // only on rows that exist because they are pinned (#2390).
      pinTarget: {
        kind: 'program',
        id: program.id,
        name: program.name,
        pinned: program.is_pinned,
      },
      run: go(programPath(program, 'overview')),
    });
  }
  for (const project of projects ?? []) {
    jumps.push({
      id: `jump:project:${project.id}`,
      label: project.name,
      group: 'jump',
      tag: 'Project',
      // The key (#3888), so typing `PLAT` finds the project as well as its name.
      keywords: project.code,
      pinTarget: isMemberProject(project)
        ? {
            kind: 'project',
            id: project.id,
            name: project.name,
            pinned: project.isPinned ?? false,
          }
        : undefined,
      // The bare project URL resolves the view (last used, lens default, Overview).
      run: go(projectPath(project)),
    });
  }
  // Cold-visible top-level landings (#2298). Workspace settings + Trash are
  // admin-only, so they are HIDDEN (not shown-disabled) for members — a palette
  // entry a member can never act on is noise. Personal settings is any-role.
  if (isWorkspaceAdmin) {
    jumps.push({
      id: 'jump:workspace-settings',
      label: 'Workspace settings',
      group: 'jump',
      tag: 'Settings',
      keywords: 'settings preferences configuration admin workspace members sso email retention',
      run: go('/settings'),
    });
  }
  jumps.push({
    id: 'jump:personal-settings',
    label: 'Personal settings',
    group: 'jump',
    tag: 'Settings',
    keywords: 'settings preferences profile account me notifications tokens connected',
    run: go('/me/settings/general'),
  });
  if (isWorkspaceAdmin) {
    jumps.push({
      id: 'jump:trash',
      label: 'Trash',
      group: 'jump',
      tag: 'Settings',
      keywords: 'trash deleted restore recover projects',
      run: go('/settings/trash'),
    });
  }
  return jumps;
}

// ---- Recent settings (cold-only, #2325) ------------------------------------
// Stored ids are resolved against the sections built for this user right now, so
// a removed or no-longer-permitted section drops out instead of dead-ending.
function buildRecentSettings(ids: string[], sections: CommandItem[]): CommandItem[] {
  const byId = new Map(sections.map((s) => [s.id, s]));
  return ids
    .flatMap((id) => byId.get(id) ?? [])
    .slice(0, RECENT_SETTINGS_SHOWN)
    .map((s) => ({ ...s, id: `recent-${s.id}`, group: 'recentSettings' as const }));
}

// ---- Tier 2: Labels (#2334) ------------------------------------------------
// The project's label catalog as a query-gated group that deep-links into the
// Board with the label facet pre-applied. Tier-2 by necessity, not by choice:
// the catalog is only reachable as `GET /projects/{id}/labels/` (ADR-0400) —
// there is no workspace-wide label endpoint — so a cross-project "tasks with
// label X" view needs new API surface and is tracked separately (#2333).
//
// The Board is the only destination: it already parses `?fl=` today
// (`boardFacets.PARAM_LABELS`) and BoardView lets a URL that carries facets win
// over stored state, so no new filter plumbing is needed. Table/Grid and
// Schedule label filtering land separately (#2383, #2384).
function buildLabelItems(
  enabled: boolean,
  projectId: string | undefined,
  labels: LabelsData,
  go: Go,
): CommandItem[] {
  if (!enabled || !projectId || !labels) return [];
  return labels.map((label) => ({
    id: `label:${label.id}`,
    label: label.name,
    group: 'label' as const,
    tag: 'Label',
    // A zero-count label is still listed — hiding it would leave the user
    // wondering why a label they know exists never appears; the Board's own
    // zero-match state is the honest answer.
    detail: label.taskCount === 1 ? '1 task' : `${label.taskCount} tasks`,
    keywords: 'label tag filter',
    swatch: label.color,
    run: go(`/projects/${projectId}/board?fl=${encodeURIComponent(label.id)}`),
  }));
}

// ---- Tier 1: Backlog + Board (global) --------------------------------------
function buildBacklogAndBoard(
  projects: ProjectsData,
  go: Go,
  currentId: string | undefined,
  carried: (toView: string) => string,
): { backlog: CommandItem[]; board: CommandItem[] } {
  const backlog: CommandItem[] = [];
  const board: CommandItem[] = [];
  for (const project of projects ?? []) {
    // Backlog exists only for Agile/Hybrid projects (ADR-0105); methodology is on
    // the list payload, so this gates with no extra fetch.
    if (project.methodology !== 'WATERFALL') {
      backlog.push({
        id: `backlog:${project.id}`,
        label: `Backlog: ${project.name}`,
        group: 'backlog',
        tag: 'Backlog',
        keywords: 'product backlog',
        run: go(projectPath(project, 'product-backlog')),
      });
    }
    board.push({
      id: `board:${project.id}`,
      label: `Board: ${project.name}`,
      group: 'board',
      tag: 'Board',
      keywords: 'kanban sprint board',
      // Filters name this project's people and labels, so only its own jump keeps them.
      run: go(
        `${projectPath(project, 'board')}${project.id === currentId ? carried('board') : ''}`,
      ),
    });
  }
  return { backlog, board };
}

// ---- "Log time on <last task>" (#1211) --------------------------------------
/**
 * The one-row quick action for the task the user last opened. Omitted unless a
 * last task is known AND the user can log time on its project (Member+, the same
 * `canEditTask` gate the server's `CanLogTime` mirrors). Running it closes the
 * palette and opens the log time form with that task chosen (ADR-1810 §1).
 */
function buildLogTimeAction(
  lastTask: LastTask | null,
  canLog: boolean,
  startLogTime: (task: LogTimeTask) => void,
): CommandItem[] {
  if (!lastTask || !canLog) return [];
  return [
    {
      id: 'action:log-time-last-task',
      label: `Log time on ${lastTask.name}`,
      group: 'action',
      tag: 'Action',
      detail: lastTask.ref ?? undefined,
      keywords: 'log time hours minutes timesheet track last task',
      run: () =>
        startLogTime({
          id: lastTask.taskId,
          name: lastTask.name,
          ref: lastTask.ref,
          projectId: lastTask.projectId,
        }),
    },
  ];
}

// ---- "Log time…" (shell v2) ------------------------------------------------
/**
 * The log time form with its task picker. Shell v2 only: v1 has the top bar's Log time
 * button, and v2's bar takes no further control (ADR-1298).
 */
function buildQuickLogAction(available: boolean, openQuickLog: () => void): CommandItem[] {
  if (!available) return [];
  return [
    {
      id: 'action:log-time',
      label: 'Log time…',
      group: 'action',
      tag: 'Action',
      keywords: 'log time hours minutes timesheet track any task date note quick log',
      run: openQuickLog,
    },
  ];
}

// ---- Global actions --------------------------------------------------------
function buildActions(
  theme: Theme,
  setTheme: (theme: Theme) => void,
  toggleSidebar: () => void,
  act: Act,
  openFeedback: (() => void) | null,
): CommandItem[] {
  return [
    {
      id: 'action:cycle-theme',
      label: `Switch theme (now: ${theme})`,
      group: 'action',
      tag: 'Action',
      keywords: 'dark light auto appearance',
      run: act(() => setTheme(THEME_CYCLE[theme])),
    },
    {
      id: 'action:toggle-sidebar',
      label: 'Toggle sidebar',
      group: 'action',
      tag: 'Action',
      keywords: 'collapse expand rail',
      run: act(toggleSidebar),
    },
    // Omitted entirely when the operator disabled the control (#2392) — the
    // palette must not offer a route a locked-down install has closed.
    ...(openFeedback
      ? [
          {
            id: 'action:report-bug',
            label: 'Report a bug',
            group: 'action' as const,
            tag: 'Action',
            keywords: 'feedback report a bug support issue problem',
            run: act(openFeedback),
          },
        ]
      : []),
  ];
}

/**
 * Assembles the live command-palette items (ADR-0138, issue 647) in two tiers:
 *
 * - **Tier 1** (global): every reachable program/project → overview, plus
 *   methodology-gated Backlog and Board targets. Built from the already-loaded
 *   project/program lists — no per-project fetches.
 * - **Tier 2** (current project only, when on a `/projects/:id` route): task
 *   search → inline drawer, active-sprint + retro targets, and a role/facet-gated
 *   backlog-grooming target. Each is a single (often already-cached) fetch for the
 *   one in-context project, so there is no N+1 fan-out.
 *
 * The detail hooks (tasks, sprints, role/facets) are disabled while the palette is
 * closed (`enabled === false`) so the feature stays inert until it is opened. Each
 * item closes the palette before acting so focus returns cleanly.
 *
 * `query` drives the global people tier (ADR-0401/#1940): a server-side
 * `/resources/?search=` fires only while the palette is open AND the query is
 * non-empty, so a cold or closed palette never pulls the whole catalog. People
 * results deep-link to the Directory pre-filtered.
 */
export function useCommandItems(enabled = true, query = ''): CommandItem[] {
  const navigate = useNavigate();
  const { data: projects } = useSearchableProjects(query);
  const { data: programs } = usePrograms();
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const toggleSidebar = useShellStore((s) => s.toggleSidebar);
  // Same operator gate as the user-menu row (#2392): when feedback is disabled
  // the palette offers nothing, rather than a dead entry.
  const setFeedbackOpen = useFeedbackStore((s) => s.setOpen);
  const { data: workspaceSettings } = useWorkspaceSettings();
  const { isPathOff } = useCapabilities();
  const openFeedback =
    workspaceSettings?.feedbackEnabled !== false ? () => setFeedbackOpen(true) : null;
  // Held in a ref so the items memo does not rebuild on every render just
  // because this closure is new each time; the store setter is stable.
  const openFeedbackRef = useRef(openFeedback);
  openFeedbackRef.current = openFeedback;
  const setOpen = useCommandPaletteStore((s) => s.setOpen);
  const openTask = useTaskDrawerStore((s) => s.openTask);
  const openLogTime = useTimeEditStore((s) => s.openNew);
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);

  // Current project context (Tier 2). Undefined off a project route — every
  // Tier-2 hook below is no-op'd in that case, and while the palette is closed.
  const currentProjectId = useProjectId();
  const carried = useCarriedFilters();
  const tier2Id = enabled ? currentProjectId : undefined;
  const { tasks } = useScheduleTasks(tier2Id);
  const { sprint: activeSprint } = useActiveSprint(tier2Id);
  // First-class "jump to current sprint" targets (issue 1594) — the current project's
  // active sprint plus every other team's, shared with the pinned shell control.
  const sprintTargets = useCurrentSprintTargets(tier2Id);
  const canManageBacklog = useCanManageBacklog(tier2Id);
  const { user } = useCurrentUser();
  const iteration = useIterationLabel(tier2Id ?? null);
  // Last-opened task (#1211): read each time the palette opens (the drawer writes
  // it between opens), and gated on the role in THAT task's project, which need
  // not be the current route's. `role` is null while loading or on a failed read,
  // so the action stays hidden until the gate is settled.
  const lastTask = useMemo(() => (enabled ? readLastTask(user?.id) : null), [enabled, user?.id]);
  const { role: lastTaskRole } = useCurrentUserRole(lastTask?.projectId);
  // Label catalog (#2334). Gated on `tier2Id` like every other Tier-2 read, so a
  // closed palette or a non-project route never fetches it. Usually already warm
  // from the Board, which reads the same `['labels', projectId]` cache key.
  const { data: labels } = useLabels(tier2Id);
  const currentProgramId = useProgramId();
  useRecordSettingsVisits(user?.id, currentProjectId, currentProgramId);
  const recentSettingIds = useRecentSettingIds(enabled ? user?.id : undefined);
  // Settings sections of the project/program in context (#2322).
  const entitySettings = useEntitySettings(enabled);

  const currentProject = useMemo(
    () => projects?.find((p) => p.id === currentProjectId) ?? null,
    [projects, currentProjectId],
  );

  // Global people tier (ADR-0401/#1940): server-side resource search, gated on an
  // open palette with a non-empty query so it never fetches the catalog cold.
  const trimmedQuery = query.trim();
  const peopleEnabled = enabled && trimmedQuery.length > 0;
  const { data: people } = useResourceSearch(trimmedQuery, peopleEnabled);

  // Global Epic/Story omni-search tier (ADR-0508 D4/#2103): a debounced,
  // membership-scoped cross-program search. Gated on an open palette with a
  // non-empty query — the hook additionally holds the request below its 2-char
  // floor — so a cold palette never fetches. The endpoint enforces access scope
  // server-side; the client only renders what it is handed.
  const omniEnabled = enabled && trimmedQuery.length > 0;
  const { data: omniResults, hasMore: omniHasMore } = useOmniSearch(trimmedQuery, omniEnabled);
  // Find-by-key tier (#3888): a key or `PLAT-T-10` reference, resolved server-side.
  const resolvedRef = usePaletteRefLookup(trimmedQuery, enabled);

  // Recent-projects tier (ADR-0508/#1557): the cold-only "recently visited"
  // strip. Gated on an open palette with an EMPTY query — the inverse of the
  // query-gated task/people tiers — so it renders only cold and never fires
  // while the user is typing a search.
  const recentEnabled = enabled && trimmedQuery.length === 0;
  const { data: recentProjects } = useRecentProjects(recentEnabled);

  // Pinned tier (#2390): cold-only like `recent`, reading the same cache the rail
  // does. The mutation is shared too, so a pin made from the palette lands
  // everywhere at once.
  const pinnedEnabled = enabled && trimmedQuery.length === 0;
  const { data: pinnedItems } = usePinned();
  const togglePinMutation = useTogglePin();
  const togglePin = useCallback(
    (t: PinTarget) =>
      togglePinMutation.mutate({ kind: t.kind, id: t.id, name: t.name, next: !t.pinned }),
    [togglePinMutation],
  );

  return useMemo(() => {
    // Wrap every action so the overlay closes first, then the effect runs; `go`
    // is `act` specialized to a route push.
    const act: Act = (fn) => () => {
      setOpen(false);
      fn();
    };
    // Each jump remembers its path, so one filter below can drop every row that
    // leads into a workspace-off area (ADR-1460), whichever builder made it.
    const targets = new WeakMap<() => void, string>();
    const go: Go = (path) => {
      const run = act(() => {
        void navigate(path);
      });
      targets.set(run, path);
      return run;
    };

    // Each tier is assembled by a module-scope builder so this callback stays a
    // thin orchestration seam (issue 2369). Gating notes preserved on the builders.
    const sprintJumps = buildSprintJumps(sprintTargets, go);
    // Gated on `tier2Id` (not `currentProjectId`) so Tier-2 items build only while
    // the palette is open — `useScheduleTasks` falls back to the route project when
    // handed `undefined`, so gating on the raw route id would build task items (and
    // read possibly-partial task data) on every project route even when closed.
    const { sprintTaskItems, taskItems } = buildTaskItems(
      tier2Id,
      tasks,
      activeSprint,
      act,
      openTask,
    );
    const currentItems = buildCurrentItems(
      tier2Id,
      currentProject,
      activeSprint,
      canManageBacklog,
      user,
      iteration,
      go,
      carried,
    );
    // Task and label rows move to the Schedule when their view's area is off,
    // rather than being dropped by the filter below (ADR-1460).
    const goReachable = (path: string) => go(reachablePath(path, isPathOff));
    // Query-gated like the task/people tiers: a cold palette is not a label browser.
    const labelItems = buildLabelItems(trimmedQuery.length > 0, tier2Id, labels, goReachable);
    const peopleItems = buildPeopleItems(peopleEnabled, people, go);

    // ---- Epic / Story (global, query-gated cross-program omni-search) --------
    // ADR-0508 D4/#2103. Server-ranked, membership-scoped results split into the
    // `epic` and `story` groups by agile type; each row carries an agile-vocabulary
    // "program ▸ project ▸ epic" breadcrumb (never a WBS code) and deep-links to the
    // task drawer on the lens's own landing view (#2441) or the program backlog (an
    // intake item).
    const omniItems: CommandItem[] = omniEnabled
      ? buildOmniSearchItems(omniResults ?? [], goReachable, user?.role_context ?? 'unified').map(
          (i) => ({
            ...i,
            moreOnServer: omniHasMore,
          }),
        )
      : [];
    const epicItems = omniItems.filter((i) => i.group === 'epic');
    const storyItems = omniItems.filter((i) => i.group === 'story');
    const milestoneItems = omniItems.filter((i) => i.group === 'milestone');
    const omniTaskItems = omniItems.filter((i) => i.group === 'omniTask');

    // A sprint reference is an Agile thing, so it drops with the area; a task one moves.
    const refItems = buildRefItems(
      resolvedRef,
      trimmedQuery,
      resolvedRef?.type === 'sprint' ? go : goReachable,
      user?.role_context ?? 'unified',
    );
    const pinnedRows = buildPinnedItems(pinnedEnabled, pinnedItems, projects, go);
    const recentItems = buildRecentItems(recentEnabled, recentProjects, go);
    const isWorkspaceAdmin = (user?.workspace_role ?? -1) >= WORKSPACE_ADMIN_ROLE;
    const jumps = buildJumps(programs, projects, isWorkspaceAdmin, go);
    const settingsSections = buildSettingsSections(isWorkspaceAdmin, entitySettings, go);
    const settingsFields = buildSettingsFields(isWorkspaceAdmin, entitySettings, go);
    const recentSettings = buildRecentSettings(
      trimmedQuery.length === 0 ? recentSettingIds : [],
      settingsSections,
    );
    const { backlog, board } = buildBacklogAndBoard(projects, go, tier2Id, carried);
    const actions = [
      ...buildActions(theme, setTheme, toggleSidebar, act, openFeedbackRef.current),
      // Logging time is part of Time & cost; it opens the form, not a route.
      ...buildQuickLogAction(
        shellV2 && !isPathOff('/me/timesheet'),
        act(() => openLogTime()),
      ),
      ...buildLogTimeAction(
        lastTask,
        canEditTask(lastTaskRole) && !isPathOff('/me/timesheet'),
        (task) => act(() => openLogTime(task))(),
      ),
      ...buildPinActions(trimmedQuery.length > 0, projects, programs, togglePin, act),
    ];

    // Order matches the palette's GROUP_ORDER so keyboard nav and the visual
    // sections agree.
    const rows: CommandItem[] = [
      ...refItems,
      ...sprintJumps,
      ...sprintTaskItems,
      ...taskItems,
      ...labelItems,
      ...currentItems,
      ...peopleItems,
      ...epicItems,
      ...storyItems,
      ...milestoneItems,
      ...omniTaskItems,
      ...pinnedRows,
      ...recentItems,
      ...recentSettings,
      ...jumps,
      ...settingsSections,
      ...settingsFields,
      ...backlog,
      ...board,
      ...actions,
    ];
    return rows.filter((row) => !isPathOff(targets.get(row.run) ?? ''));
  }, [
    isPathOff,
    carried,
    navigate,
    programs,
    projects,
    people,
    peopleEnabled,
    omniResults,
    omniHasMore,
    omniEnabled,
    resolvedRef,
    recentProjects,
    recentEnabled,
    pinnedItems,
    pinnedEnabled,
    togglePin,
    theme,
    setTheme,
    toggleSidebar,
    setOpen,
    openTask,
    openLogTime,
    shellV2,
    lastTask,
    lastTaskRole,
    tier2Id,
    labels,
    trimmedQuery,
    currentProject,
    tasks,
    activeSprint,
    sprintTargets,
    canManageBacklog,
    user,
    iteration,
    entitySettings,
    recentSettingIds,
  ]);
}
