import { reachablePath } from '@/lib/capabilities';
import {
  useId,
  useMemo,
  useRef,
  useState,
  useEffect,
  useCallback,
  type ComponentType,
  type RefObject,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from 'react';
import { NavLink, useNavigate, type NavigateFunction } from 'react-router';

import { useShellStore, selectSidebarWidth } from '@/stores/shellStore';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useProjects } from '@/hooks/useProjects';
import { usePrograms } from '@/hooks/usePrograms';
import { useLoadSampleProgram } from '@/hooks/useProgramSeedIo';
import { useMyWork } from '@/hooks/useMyWork';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useIsWorkspaceAdmin } from '@/hooks/useIsWorkspaceAdmin';
import { useUnreadNotificationCount } from '@/hooks/useNotifications';
import { useProject } from '@/hooks/useProject';
import { useProjectId } from '@/hooks/useProjectId';
import { useProjectRef } from '@/hooks/useProjectRef';
import { useCarriedFilters } from './useCarriedFilters';
import { useProjectUnavailable } from '@/hooks/useProjectUnavailable';
import { useFocusHandoff } from '@/hooks/useFocusHandoff';
import { useHasAnyProjects } from '@/hooks/useHasAnyProjects';
import { useProgramId } from '@/hooks/useProgramId';
import { useProgramRef } from '@/hooks/useProgramRef';
import { usePinned } from '@/hooks/usePins';
import { useHasScrollAbove } from '@/hooks/useHasScrollAbove';
import { useHasScrollBelow } from '@/hooks/useHasScrollBelow';
import { useScrollRegionNeedsTabStop } from '@/hooks/useScrollRegionNeedsTabStop';
import type { PinnedItem, ProjectHealth } from '@/api/types';
import { useCommandPaletteStore } from '@/stores/commandPaletteStore';
import { toast } from '@/components/Toast';
import { isRateLimited, retryAfterSeconds, waitPhrase } from '@/lib/rateLimit';
import { PinToggle } from '@/components/PinToggle';
import { isMemberProgram, isMemberProject } from '@/lib/projectMembership';
import { AvatarInitials } from '@/components/AvatarInitials';
import { modifierKeyLabel } from '@/lib/platform';
import { initialsForUser, labelForUser } from '@/lib/userIdentity';
import { registry } from '@/lib/widget-registry';
import {
  LogoMark,
  SearchIcon,
  ChevronRightIcon,
  PlusIcon,
  SettingsIcon,
  OverviewIcon,
  ListIcon,
  TagIcon,
  WbsIcon,
  GanttIcon,
  ResourcesIcon,
  BarChartIcon,
  InboxIcon,
  AgentIcon,
} from '@/components/Icons';
import { NewProjectModal } from './NewProjectModal';
import { GettingStartedChecklist } from './gettingStarted/GettingStartedChecklist';
import { useGettingStartedHost } from './gettingStarted/useGettingStarted';
import { createdProjectDestination } from './createdProjectDestination';
import { NewProgramModal } from '@/features/programs/NewProgramModal';
import { ImportProjectModal } from '@/components/import/ImportProjectModal';
import { ProgramIdentitySquare } from '@/features/programs/ProgramIdentitySquare';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { useGroupedProjectViews } from '@/features/shell/useGroupedProjectViews';
import { VIEW_TAB_META } from '@/features/shell/viewMeta';
import { ViewBadge } from '@/features/shell/ViewBadge';
import { useViewBadges } from '@/hooks/useViewBadges';
import { methodologyStatusLabel } from '@/lib/methodologyLabel';
import { ViewsMenu } from './ViewsMenu';
import { programPath, projectPath } from '@/lib/refPath';

interface Props {
  isDrawer?: boolean;
  onClose?: () => void;
}

type HealthState = 'on-track' | 'at-risk' | 'critical' | 'unknown';

const HEALTH_LABEL: Record<HealthState, string> = {
  'on-track': 'on track',
  'at-risk': 'at risk',
  critical: 'critical',
  unknown: 'health unknown',
};

// Map the project-detail health enum → the rail's dot state. AUTO ("defer to
// rollup") and any unknown value stay hollow, matching the project-list mapping.
const PROJECT_HEALTH_STATE: Record<ProjectHealth, HealthState> = {
  AUTO: 'unknown',
  ON_TRACK: 'on-track',
  AT_RISK: 'at-risk',
  CRITICAL: 'critical',
};

/** 8px health CIRCLE (rule 158: circle = health, never the program identity
 *  square). Known states fill the semantic color; unknown is a hollow ring.
 *  aria-hidden — the row's aria-label carries the health word (rule 6). */
function HealthDot({ state }: { state: HealthState }) {
  if (state === 'unknown') {
    return (
      <span
        aria-hidden="true"
        className="h-2 w-2 shrink-0 rounded-full border border-neutral-text-disabled"
      />
    );
  }
  const cls =
    state === 'on-track'
      ? 'bg-semantic-on-track'
      : state === 'at-risk'
        ? 'bg-semantic-at-risk'
        : 'bg-semantic-critical';
  return <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${cls}`} />;
}

// Section-header typography (rule 36). Split out so the Programs header can
// reuse the type tokens on its <h2> while the inner NavLink owns the padding,
// touch target, and active/hover state.
/**
 * A row's visible label, or its screen-reader-only self at 64px (ADR-0979 §5).
 *
 * `sr-only` and not conditional rendering: the label is the row's accessible
 * name, so dropping it from the DOM would leave a nameless link and make a
 * screen-reader user's traversal of the collapsed rail *different* from the
 * expanded one — which is the exact property the ADR requires to be identical.
 */
function labelClass(collapsed: boolean): string {
  return collapsed ? 'sr-only' : 'min-w-0 truncate';
}

/**
 * A band heading (`PLAN` / `DELIVER` / `TRACK` / `WORKSPACE`). Already
 * `aria-hidden` in both states — the accessible name is the `role="group"`'s
 * `aria-label` (ADR-0942 §11 correction B) — so hiding it visually at 64px
 * changes nothing for assistive tech and everything for the 48px of width the
 * uppercase word does not fit in.
 */
const GROUP_LABEL_TEXT = 'text-xs font-semibold uppercase tracking-widest';
const GROUP_LABEL = `px-3 pt-3 pb-1 ${GROUP_LABEL_TEXT} text-chrome-text-secondary`;

// Active vs idle nav row (rule 37: 2px left border + sage tint fill).
//
// `onRaisedGround` swaps only the focus ring's OFFSET colour. The ring offset is a 1px
// gap painted in a solid colour, so it has to match whatever the row actually sits on;
// on the WORKSPACE scope band that is `chrome-surface-raised`, and leaving the default
// would paint a hairline of the rail's ground inside the band as a mismatched halo.
// Everything else is identical by design (ADR-0942 §2) — a scope band's rows differ
// from a verb band's in nothing a user can see.
function rowClass(active: boolean, onRaisedGround = false, collapsed = false): string {
  return [
    'group flex items-center w-full py-2 rounded-control text-sm transition-colors',
    // Icon-only (ADR-0979): the row centers its 16px mark in the 48px the 64px
    // rail leaves inside its `px-2` nav, and the label rides along as `sr-only`
    // rather than being dropped — that is what keeps screen-reader traversal
    // identical in both states. `relative` is the anchor for a count badge that
    // has no room to sit inline any more.
    collapsed ? 'relative justify-center gap-0 px-0' : 'gap-2 pl-2.5 pr-2',
    'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
    onRaisedGround ? 'focus:ring-offset-chrome-surface-raised' : 'focus:ring-offset-chrome-surface',
    active
      ? 'bg-brand-primary/10 border-l-2 border-brand-primary text-chrome-text-primary font-medium'
      : 'border-l-2 border-transparent text-chrome-text-secondary hover:bg-neutral-text-primary/5 hover:text-chrome-text-primary',
  ].join(' ');
}

// The fixed program view surface (ADR-0095) — the SAME set and order the removed
// TopBar `ProgramTabs` strip carried, relocated here as the rail's "This program"
// tier (#1920). No methodology/role gating: the program tab set is short and
// fixed, and each page gates its own writes (like the project Settings tab).
const PROGRAM_VIEWS: {
  view: string;
  label: string;
  Icon: ComponentType<{ className?: string; 'aria-hidden'?: 'true' }>;
}[] = [
  { view: 'overview', label: 'Overview', Icon: OverviewIcon },
  { view: 'backlog', label: 'Backlog', Icon: ListIcon },
  { view: 'labels', label: 'Labels', Icon: TagIcon },
  { view: 'projects', label: 'Projects', Icon: WbsIcon },
  { view: 'schedule', label: 'Schedule', Icon: GanttIcon },
  { view: 'resources', label: 'Resources', Icon: BarChartIcon },
  // Governance-of-execution sits next to capacity-of-execution (#2020, ADR-0362):
  // the OSS per-program read of what the team's own agents did.
  { view: 'agents', label: 'Agents', Icon: AgentIcon },
  { view: 'members', label: 'Members', Icon: ResourcesIcon },
  // Unified Assets surface — files + external links across the program's
  // readable member projects (ADR-0215, issue 971).
  { view: 'assets', label: 'Assets', Icon: InboxIcon },
  { view: 'settings', label: 'Settings', Icon: SettingsIcon },
];

// The "You" card's personal rows use a raised active treatment instead of the
// rule-37 sage tint: the active row reads as a lifted neutral surface via a
// BORDER, never a shadow (rule 1). Idle rows match `rowClass` so the card and
// the rest of the rail stay visually coherent.
function youRowClass(active: boolean, collapsed = false): string {
  return [
    'group flex items-center w-full py-2 rounded-control text-sm transition-colors',
    // Icon-only (ADR-0979). `relative` anchors the count badge, which has no
    // inline room left once the label goes `sr-only`.
    collapsed ? 'relative justify-center gap-0 px-0' : 'gap-2 px-2',
    'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface',
    active
      ? 'bg-neutral-surface border border-neutral-border text-chrome-text-primary font-medium'
      : 'border border-transparent text-chrome-text-secondary hover:bg-neutral-text-primary/5 hover:text-chrome-text-primary',
  ].join(' ');
}

// Auto-collapse the desktop rail below `lg` unless the user took manual control
// (preserved from the prior sidebar). Isolated from the component so the rail body
// stays a thin orchestrator (issue 2369).
//
// Under ADR-0979 this now SHRINKS the rail to 64px where it used to hide it, and
// the hook needed no change to do so: it only ever set `sidebarCollapsed`, and
// what that state renders as is `selectSidebarWidth`'s business. Worth stating
// because the ADR lists the behavior change as a deliverable, and a reader
// looking for the code that implements it will not find any here — which is the
// right outcome, not an omission. It also matters most in exactly this path: a
// narrow viewport is where auto-collapse fires, and it is where losing the whole
// rail was worst.
function useAutoCollapseSidebar(
  isDrawer: boolean,
  sidebarUserControlled: boolean,
  setSidebarCollapsed: (collapsed: boolean, userControlled?: boolean) => void,
) {
  const handleResize = useCallback(() => {
    if (sidebarUserControlled) return;
    setSidebarCollapsed(window.matchMedia('(max-width: 1023px)').matches, false);
  }, [sidebarUserControlled, setSidebarCollapsed]);
  useEffect(() => {
    if (isDrawer) return;
    handleResize();
    const mq = window.matchMedia('(max-width: 1023px)');
    mq.addEventListener('change', handleResize);
    return () => mq.removeEventListener('change', handleResize);
  }, [isDrawer, handleResize]);
}

// Drawer variant: Esc closes it.
function useDrawerEscape(isDrawer: boolean, onClose?: () => void) {
  useEffect(() => {
    if (!isDrawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose?.();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isDrawer, onClose]);
}

// Desktop "Browse" switcher: Esc closes + returns focus to the trigger, and an
// outside click closes it. On open, focus moves into the panel (rule: a
// disclosure that opens a focus context re-seats focus).
// The listener is on the document, so Escape closes the popover even from inside the
// non-empty type=search filter (the browser's clear-on-Escape is only a default action;
// verified in Chromium by e2e/shell-rail.spec.ts). One Escape, one close (rule 489).
function useBrowseSwitcherDismiss(
  switchOpen: boolean,
  setSwitchOpen: (open: boolean) => void,
  switchTriggerRef: RefObject<HTMLButtonElement | null>,
  switchPanelRef: RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    if (!switchOpen) return;
    const closeToTrigger = () => {
      setSwitchOpen(false);
      switchTriggerRef.current?.focus();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeToTrigger();
    };
    const onPointer = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        !switchPanelRef.current?.contains(target) &&
        !switchTriggerRef.current?.contains(target)
      ) {
        setSwitchOpen(false);
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    switchPanelRef.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [switchOpen, setSwitchOpen, switchTriggerRef, switchPanelRef]);
}

function indexById<T extends { id: string }>(items: readonly T[] | undefined): Map<string, T> {
  const m = new Map<string, T>();
  for (const item of items ?? []) m.set(item.id, item);
  return m;
}

/**
 * Identity comes from the pins endpoint; health and the open-task count are
 * enrichments from the already-loaded project list. A pinned project beyond
 * the page ceiling still renders — it just shows a hollow 'unknown' dot and no
 * count, which is the honest rendering of "we have the name but not the
 * annotations" and matches how any un-annotated project row already behaves.
 */
function buildPinnedProjects(
  pinnedItems: readonly PinnedItem[] | undefined,
  projectById: ReadonlyMap<string, ProjectListItem>,
): PinnedProjectRow[] {
  return (pinnedItems ?? [])
    .filter((i) => i.kind === 'project')
    .map((i) => {
      const loaded = projectById.get(i.id);
      return {
        id: i.id,
        name: i.name,
        healthState: (loaded?.healthState as HealthState | undefined) ?? 'unknown',
        openTaskCount: loaded?.openTaskCount ?? null,
        // Same enrichment caveat as health and the count above: a pinned project
        // beyond the list page ceiling is not loaded, so it reads as not-draft.
        // That is the honest rendering of "we have the name but not the
        // annotations" — and it errs toward under-claiming rather than labelling a
        // committed project a draft.
        isDraft: loaded?.lifecycle === 'draft',
        canPin: !loaded || isMemberProject(loaded),
      };
    });
}

function settingsDestination(isWorkspaceAdmin: boolean): { to: string; label: string } {
  return isWorkspaceAdmin
    ? { to: '/settings', label: 'Workspace settings' }
    : { to: '/me/settings/general', label: 'Personal settings' };
}

/** Drawer vs. desktop class/style variants for the rail's aside, body and Tier-2 wrapper. */
function railLayout(isDrawer: boolean, sidebarWidth: number) {
  return {
    asideStyle: isDrawer ? undefined : { width: sidebarWidth },
    asideClass: [
      'flex flex-col h-full bg-chrome-surface overflow-hidden flex-shrink-0',
      isDrawer ? '' : 'motion-safe:transition-[width] duration-200 ease-out',
      'border-r border-chrome-border/8',
      isDrawer ? 'w-[248px]' : '',
    ].join(' '),
    bodyClass: [
      // Scrolls on desktop too: the pinned tiers and the getting-started card
      // outgrow a short window, and the aside itself clips.
      'flex flex-1 flex-col min-h-0 overflow-y-auto overflow-x-hidden',
    ].join(' '),
    tierWrapperClass: isDrawer
      ? 'contents'
      : // The floor keeps the tier usable once a short window makes the body scroll.
        'relative flex min-h-0 flex-1 flex-col [@media(max-height:700px)]:min-h-24',
    tierNavClass: [
      'px-2 pb-2',
      // Desktop: this tier is the scroll region and grows to fill. In the
      // drawer the wrapper scrolls as one, so Tier 2 is plain in-flow content.
      // `overscroll-contain` stops a wheel that reaches the end of this list
      // from chaining into the page behind the rail.
      isDrawer ? '' : 'flex-1 overflow-y-auto overflow-x-hidden overscroll-contain',
    ].join(' '),
  };
}

/**
 * The v2 left rail (ADR-0126) restructured into three role-scoped tiers (issue 1642):
 *
 *   1. **You** — a framed card: identity + the personal destinations (My Work,
 *      Timesheet, Notifications) that used to live in the flat "Personal" group.
 *   2. **This project** — the active project's methodology-adaptive grouped views,
 *      rendered from the SAME composition the TopBar `ViewTabs` uses
 *      (`useGroupedProjectViews`) so the two can never drift; off a project this
 *      tier collapses to the pinned-projects list (never a blank band).
 *   3. **Jump** — the ⌘K trigger plus a "Browse projects and programs" switcher
 *      that hosts the relocated Organization / Programs tree / standalone Projects.
 *
 * Kept the export name `Sidebar` + the isDrawer/onClose props so AppShell and the
 * mobile drawer are unchanged. On desktop the rail is expanded (248px) or
 * **icon-only (64px, ADR-0979)** — never hidden; the shell bar's ≡ toggles it.
 * In the drawer every tier is expanded and row clicks call `onClose()`.
 */
export function Sidebar({ isDrawer = false, onClose }: Props) {
  const { isPathOff } = useCapabilities();
  const navigate = useNavigate();
  const { sidebarCollapsed, sidebarUserControlled, toggleSidebar, setSidebarCollapsed } =
    useShellStore();
  const sidebarWidth = useShellStore(selectSidebarWidth);
  const expanded = useShellStore((s) => s.expandedProgramIds);
  const toggleProgram = useShellStore((s) => s.toggleProgram);
  const openPalette = useCommandPaletteStore((s) => s.setOpen);

  const { data: projects, count: projectsCount } = useProjects();
  const { data: programs } = usePrograms();
  const { data: myWorkData } = useMyWork();
  const dueTodayCount = myWorkData?.pages[0]?.due_today_count ?? 0;
  const { user } = useCurrentUser();
  const projectId = useProjectId();
  // A project the caller cannot open has no views to list, so Tier 2 falls back to
  // the pinned list rather than rendering a placeholder "Project · Hybrid
  // methodology" card for a project the route is about to call unavailable (#3469).
  const projectUnavailable = useProjectUnavailable(projectId);
  // Counts program projects too, not only membership projects (#3469).
  const hasAnyProjects = useHasAnyProjects();
  // Project-scoped role for the "You" card's identity line (#1919). Same
  // `role_label` source the settings team/member rows render — off a project
  // the hook resolves to null and the line is simply omitted, matching Tier 2
  // collapsing to the pinned list rather than showing a stale/blank role.
  const { roleLabel } = useCurrentUserRole(projectId);
  const { count: unreadCount } = useUnreadNotificationCount();
  // Program context is detected the same way project context is: `useProgramId`
  // reads the `:programId` path param, so it is defined only on `/programs/:id/*`
  // routes (undefined on project and global routes). A URL is either
  // `/projects/:id/*` or `/programs/:id/*`, never both, so `projectId` and
  // `programId` are mutually exclusive — Tier 2 renders the project views, the
  // program views, or (off both) the pinned list. Detecting program context here
  // is what lets the rail become the sole nav home for program views after
  // `ProgramTabs` left the TopBar (#1920).
  const programId = useProgramId();

  // The gear under the signed-in identity is the always-visible Settings entry
  // in the primary chrome (#2298). It is ROLE-AWARE: a workspace admin lands on
  // the workspace `/settings` hub they configure daily; everyone else lands on
  // their *personal* settings (#1793). This keeps the earlier no-dead-end
  // guarantee (#1738/#2033: a non-admin never gets bounced by
  // `RequireAdminSettings`) while giving admins a persistent one-click route to
  // workspace settings instead of hiding it inside the avatar menu. `=== true`
  // so a loading/absent role signal defaults to the safe personal destination
  // rather than flashing an admin route a member can't use. The tooltip names the
  // destination so the icon is never ambiguous about where it goes.
  const isWorkspaceAdmin = useIsWorkspaceAdmin() === true;
  const { to: settingsTo, label: settingsLabel } = settingsDestination(isWorkspaceAdmin);
  const rail = railLayout(isDrawer, sidebarWidth);

  const [showNewProject, setShowNewProject] = useState(false);
  // Which of NewProjectModal's two create actions is primary (#2710). Set by
  // whichever affordance opened it, so a user who clicked "Import a spreadsheet"
  // is not then asked to pick the modal's secondary button.
  const [newProjectImportFirst, setNewProjectImportFirst] = useState(false);
  const [showNewProgram, setShowNewProgram] = useState(false);
  const [showImport, setShowImport] = useState(false);
  // Tier 3 "Browse" switcher disclosure (desktop only; the drawer renders the
  // same content inline, always expanded).
  const [switchOpen, setSwitchOpen] = useState(false);
  const switchTriggerRef = useRef<HTMLButtonElement>(null);
  const switchPanelRef = useRef<HTMLDivElement>(null);

  // The drawer is always expanded. On desktop the rail is either expanded (248px)
  // or **icon-only (64px)** — ADR-0979 reversed ADR-0127 Decision D's 0px hide
  // and ADR-0942 §10. Collapsed no longer means "not there": the rail keeps its
  // tab stops, its labels (as `sr-only`) and its band structure, and the ≡ in the
  // shell bar is now a toggle rather than a rescue from lost nav (ADR-0979 §6).
  //
  // `showFull` governs the LABEL, `collapsed` governs the LAYOUT. They are not
  // each other's negation once the drawer is in play — the drawer is collapsed
  // by neither measure — which is why both exist rather than one flag and a `!`.
  const showFull = !sidebarCollapsed || isDrawer;
  // The desktop rail hosts the getting-started checklist even while collapsed:
  // the account menu's re-open row expands it (#1413 D6). Below `md` this rail
  // stays mounted but CSS-hidden, so the breakpoint has to be asked directly.
  const hostsChecklist = useBreakpoint() !== 'sm' && !isDrawer;
  useGettingStartedHost(hostsChecklist);
  const collapsed = sidebarCollapsed && !isDrawer;

  // Tier-2's scroll container, held as a state node rather than a ref: the nav
  // mounts a commit after the rail on a cold load, and a `RefObject`'s identity
  // never changes, so an effect keyed on one would never re-run and the edge
  // fades would never appear (the #2365 lesson, which both probe hooks carry).
  const [tierScroller, setTierScroller] = useState<HTMLElement | null>(null);
  const tierHasAbove = useHasScrollAbove(tierScroller);
  const tierHasBelow = useHasScrollBelow(tierScroller);
  // With nothing pinned the region holds only a hint, and on a short window the
  // checklist panel squeezes it below that hint's height: it scrolls and offers a
  // keyboard nothing to focus (WCAG 2.1.1). It becomes a stop only in that state.
  const tierNeedsTabStop = useScrollRegionNeedsTabStop(tierScroller);

  // The personal tier folds to one row on an in-context route (#3473). On
  // `/projects/:id/*` and `/programs/:id/*` Tier 2 is the ONLY nav home for those
  // views (#1642/#1920) and it is also the only tier that can grow, so it is the
  // only one the squeeze reaches: at 1280×800 the rail measured 739px of view
  // list into a 298px slot, leaving 8 of 14 project views behind an unmarked
  // scroll region. Every other tier is effectively rigid, so the ~158px the
  // personal card spends on four always-available destinations is spent against
  // the one tier with nowhere to go. Folding it keeps its counts (the "is
  // anything waiting for me" signal, ADR-0979 §2) on screen and puts its
  // destinations one click away. Scoped to the EXPANDED desktop rail: the 64px
  // rail has no room for a summary row's label, and the drawer scrolls as one
  // region (#1688) so nothing competes for height there.
  const foldPersonalTier = !isDrawer && !collapsed && (projectId != null || programId != null);

  const projectById = useMemo(() => indexById(projects), [projects]);

  const programById = useMemo(() => indexById(programs), [programs]);

  // Pins come from the server as their own list (#2390, ADR-0627) rather than
  // being resolved by looking ids up in the loaded project/program lists. That
  // lookup was silently lossy: a pinned project past the list page ceiling
  // resolved to `undefined` and vanished from the rail with no indication that
  // anything was missing. `/me/pinned/` returns the display fields inline,
  // so a pinned item renders whether or not it is on the current page.
  const { data: pinnedItems, isLoading: pinsLoading, isError: pinsError } = usePinned();
  const pinnedProgramList = useMemo(
    () => (pinnedItems ?? []).filter((i) => i.kind === 'program'),
    [pinnedItems],
  );
  const pinnedProjects = useMemo(
    () => buildPinnedProjects(pinnedItems, projectById),
    [pinnedItems, projectById],
  );
  const hasPins = pinnedProgramList.length > 0 || pinnedProjects.length > 0;
  // A project's `programId` can point at a program the viewer has no
  // `ProgramMembership` on (project-only grants are legal — RBAC ADR-0070).
  // `usePrograms()` only returns programs the caller is a member of, so such a
  // project would fail both the "no program" orphan check below AND the
  // per-program `kids` filter (its program never appears in `programs` to be
  // iterated). It would render nowhere in Browse despite being fully
  // accessible via the API, direct URL, and Command-K (#3693). Treat it as an
  // orphan too — the viewer can't navigate into an invisible-to-them program
  // regardless.
  const orphanProjects = useMemo(
    () => (projects ?? []).filter((p) => !p.programId || !programById.has(p.programId)),
    [projects, programById],
  );
  const countFor = useCallback(
    (programId: string) => (projects ?? []).filter((p) => p.programId === programId).length,
    [projects],
  );

  // Rail lifecycle effects (auto-collapse, drawer Esc, Browse-switcher dismissal)
  // are isolated in hooks so this component stays a thin orchestrator (issue 2369).
  useAutoCollapseSidebar(isDrawer, sidebarUserControlled, setSidebarCollapsed);
  useDrawerEscape(isDrawer, onClose);
  useBrowseSwitcherDismiss(switchOpen, setSwitchOpen, switchTriggerRef, switchPanelRef);

  // Navigating OUT of the switcher dismisses it: the desktop popover
  // (`switchOpen`) and, in the drawer, the whole drawer (`onClose` is defined
  // only there). Selecting a destination is terminal, so the switcher closes on
  // select like every other menu-class surface. We deliberately do NOT return
  // focus to the trigger here (that is the Escape/cancel behavior) — the route
  // change owns focus on a commit. Program expand/collapse (`toggleProgram`) is
  // disclosure, not navigation, so it never calls this: drilling into a program
  // to find a project keeps the switcher open.
  const dismissSwitcher = () => {
    setSwitchOpen(false);
    onClose?.();
  };
  const go = (to: string) => {
    void navigate(to);
    dismissSwitcher();
  };
  // Zero-project rail fallback (#2034): the "load a demo" action mirrors
  // MyWorkEmptyState — load the bundled sample, then land the user on the board
  // holding their freshly-assigned sprint (falling back to program overview).
  const loadSample = useLoadSampleProgram();
  const loadDemo = () => {
    // The button stays focusable while pending (`aria-disabled`), so it can still be pressed.
    if (loadSample.isPending) return;
    loadSample.mutate(undefined, {
      onSuccess: (result) => {
        dismissSwitcher();
        onClose?.();
        void navigate(
          result.landing_project_id
            ? reachablePath(`/projects/${result.landing_project_id}/board`, isPathOff)
            : `/programs/${result.program.id}/overview`,
          { state: { startExploringSample: result.sample_key } },
        );
      },
      onError: (err) =>
        toast.error(
          isRateLimited(err)
            ? `You've loaded several demos in a row. Try again ${waitPhrase(retryAfterSeconds(err))}.`
            : "Couldn't load the demo — please try again.",
        ),
    });
  };
  const closeDrawer = () => {
    if (isDrawer) onClose?.();
  };

  // The Organization + Programs tree + standalone Projects — relocated into the
  // Tier-3 switcher. Rendered inline in the drawer and inside the desktop popover.
  // A plain <div> (not a <nav> landmark): the links live inside the rail's
  // complementary landmark already, and a nested nav named with "program" / "view"
  // would strict-mode-collide with the ProgramTabs / ViewTabs nav-name e2e locators.
  const browseContent = (
    <BrowseContent
      programs={programs}
      projects={projects}
      expanded={expanded}
      orphanProjects={orphanProjects}
      projectsCount={projectsCount}
      countFor={countFor}
      go={go}
      dismissSwitcher={dismissSwitcher}
      toggleProgram={toggleProgram}
      openPalette={openPalette}
      setShowNewProgram={setShowNewProgram}
      setShowNewProject={setShowNewProject}
      setShowImport={setShowImport}
    />
  );

  return (
    <>
      <aside
        id="primary-nav-rail"
        aria-label="Primary navigation"
        // No `aria-hidden` / `inert` (ADR-0979 §5). A visible, pointer-clickable
        // 64px nav that assistive tech cannot see is a WCAG 4.1.2 defect, which
        // that ADR rejects outright rather than treating as a smaller diff. The
        // consequence is deliberate and is a CHANGE of contract, not a strict
        // improvement: the tab order now grows by the rail's item count in a
        // state where it previously grew by zero.
        data-collapsed={collapsed || undefined}
        style={rail.asideStyle}
        className={rail.asideClass}
      >
        <SidebarBrand isDrawer={isDrawer} collapsed={collapsed} onToggle={toggleSidebar} />

        {/* Scrollable body. The brand header (above) and settings footer (below)
            stay pinned; this column holds Tier 1–3. On the mobile drawer it scrolls
            as ONE region (`overflow-y-auto`) so the inlined Programs tree in Tier 3
            — which is `shrink-0` and would otherwise overflow the `overflow-hidden`
            aside with no way to reach the lower items (#1688) — is reachable. On
            desktop Tier 2 owns its own scroll and Tier 3 sits below it; the column
            itself scrolls only once a short window leaves Tier 2 at its floor
            (#5545). */}
        <div className={rail.bodyClass}>
          {/* Tier 1 — You: identity + the personal destinations. Renders collapsed
              too (ADR-0979 §2): "is anything waiting for me" is one of the three
              questions the icon rail exists to answer, and the counts that answer
              it live here. The identity block itself is suppressed at 64px — an
              avatar with no name states nothing the footer gear does not. */}
          <YouTier
            collapsed={collapsed}
            folded={foldPersonalTier}
            user={user}
            roleLabel={roleLabel}
            dueTodayCount={dueTodayCount}
            unreadCount={unreadCount}
            closeDrawer={closeDrawer}
          />

          {/* Tier 2 — This project (grouped views) or, off a project, the pinned list.
            This is the rail's primary in-context landmark (`Workspace navigation`).

            The `relative` wrapper exists only to anchor the edge fades (rule 290
            clause (d)): a fade has to be a SIBLING of the scroller, not a child, or
            it scrolls away with the content it is there to mark. The drawer has no
            wrapper role to play — the whole tier column is one scroll region there
            (#1688) — so it takes `display: contents` and the DOM shape stays the
            same in both branches for every spec that walks the rail. */}
          <div className={rail.tierWrapperClass}>
            <nav
              aria-label="Workspace navigation"
              ref={isDrawer ? undefined : setTierScroller}
              // A scroll region with nothing focusable inside is the one place a
              // landmark takes a tab stop (WCAG 2.1.1); the hook gates it to that state.
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
              tabIndex={tierNeedsTabStop ? 0 : undefined}
              className={[
                rail.tierNavClass,
                tierNeedsTabStop
                  ? 'focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary'
                  : '',
              ].join(' ')}
            >
              {projectId && !projectUnavailable ? (
                <ProjectViewsTier
                  projectId={projectId}
                  isDrawer={isDrawer}
                  collapsed={collapsed}
                  onClose={onClose}
                />
              ) : programId ? (
                <ProgramViewsTier
                  programId={programId}
                  isDrawer={isDrawer}
                  collapsed={collapsed}
                  onClose={onClose}
                />
              ) : collapsed ? // size", and a pinned project has no authored icon — only an // scopes the collapsed rail to "the taxonomy's own items at icon // user-named projects and programs, not taxonomy items. ADR-0979 §4 // The pinned list is the off-project fallback and its rows are
              // initial square, which at 16px is a letter, not a mark. Suppressed
              // rather than guessed at; the Browse switcher and ⌘K both reach
              // them, and expanding is one keystroke.
              null : (
                <PinnedTier
                  setNewProjectImportFirst={setNewProjectImportFirst}
                  hasPins={hasPins}
                  isLoading={pinsLoading}
                  isError={pinsError}
                  pinnedProgramList={pinnedProgramList}
                  pinnedProjects={pinnedProjects}
                  programById={programById}
                  hasProjects={hasAnyProjects}
                  loadingDemo={loadSample.isPending}
                  go={go}
                  setShowNewProject={setShowNewProject}
                  loadDemo={loadDemo}
                />
              )}
            </nav>
            {/* Edge fades — the rule-290 clause (d) overflow cue, each rendered only
              while that side actually carries hidden content. BOTH sides, not just
              the bottom: Tab moves this scroller's offset onto a row deep in the
              list, so it is not a scroller with a fixed origin, and a bottom-only
              fade would state that everything above the fold is everything there is.
              Decorative only — `aria-hidden` + `pointer-events-none`, so they mint no
              tab stop and never intercept a click on the row underneath. The native
              scrollbar is deliberately NOT hidden: clause (c) exists so an appearing
              gutter cannot shift a fixed-height strip's neighbours, and this scroller
              is always present, so nothing shifts. The fade covers the platforms that
              auto-hide the scrollbar (macOS, touch), which is the case that made the
              overflow invisible in the first place. */}
            {!isDrawer && tierHasAbove && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-chrome-surface to-transparent"
              />
            )}
            {!isDrawer && tierHasBelow && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-chrome-surface to-transparent"
              />
            )}
          </div>

          {/* Getting-started checklist (#1413 D1) — above the Jump tier, OUTSIDE the
              <nav>. Desktop expanded rail only: below `md` the
              checklist is a summary row on My Work (D7), never in the drawer. The
              collapsed rail is icon-only at 64px (ADR-0979) and no checklist state
              was designed for it, so nothing renders there; the account menu's
              re-open row expands the rail first. Its mount
              gate (admin, >= 1 project, not dismissed) lives in the component;
              it never consults the pinned tier's empty state, nor that one it. */}
          {showFull && hostsChecklist && <GettingStartedChecklist />}

          {/* Tier 3 — Jump: ⌘K search + the Browse switcher (drawer inlines it).
            Desktop keeps `shrink-0` (fixed bottom bar); in the drawer it is in-flow
            content inside the scroll wrapper so its inlined browse tree scrolls.

            Absent at 64px, and this is the one tier where that is the right
            answer. Its two members are a ⌘K trigger — which ADR-0979 §2 grants is
            genuinely covered by the chord, and which the shell bar also renders —
            and a disclosure whose panel is a full project/program tree. A popover
            that opens wider than the rail it hangs off is a different design, and
            ADR-0979 delegated per-item design at 64px to this issue rather than
            settling it; a tree hanging off a 64px rail is the part that needs
            designing, not implementing. */}
          {showFull && (
            <JumpTier
              isDrawer={isDrawer}
              openPalette={openPalette}
              switchOpen={switchOpen}
              setSwitchOpen={setSwitchOpen}
              switchTriggerRef={switchTriggerRef}
              switchPanelRef={switchPanelRef}
              browseContent={browseContent}
            />
          )}
        </div>

        <SidebarFooter
          showFull={showFull}
          user={user}
          settingsTo={settingsTo}
          settingsLabel={settingsLabel}
          closeDrawer={closeDrawer}
        />
      </aside>

      <SidebarModals
        showNewProject={showNewProject}
        newProjectImportFirst={newProjectImportFirst}
        showNewProgram={showNewProgram}
        showImport={showImport}
        isDrawer={isDrawer}
        setShowNewProject={setShowNewProject}
        setShowNewProgram={setShowNewProgram}
        setShowImport={setShowImport}
        navigate={navigate}
        onClose={onClose}
      />
    </>
  );
}

type ProjectListItem = NonNullable<ReturnType<typeof useProjects>['data']>[number];
type ProgramListItem = NonNullable<ReturnType<typeof usePrograms>['data']>[number];
/**
 * A pinned project as the rail renders it: identity from `/me/pinned/`,
 * health and count enriched from the loaded project list when it happens to be
 * there (#2390).
 */
type PinnedProjectRow = {
  id: string;
  name: string;
  isDraft: boolean;
  canPin: boolean;
  healthState: HealthState;
  openTaskCount: number | null;
};
type SidebarUser = Parameters<typeof labelForUser>[0];

/** Brand mark + the desktop collapse toggle. Extracted so the rail body stays a
 *  thin orchestrator (issue 2369).
 *
 *  The control is a TOGGLE, not a rescue (ADR-0979 §6). ADR-0127 made a
 *  persistent re-open non-negotiable because nav could be lost at 0px; at 64px
 *  nav is never lost, so that rationale expired — but the button stays, because
 *  removing it would leave expand-from-icon-only with no explicit affordance.
 *  Its name and glyph now state the direction it will move, which a one-way
 *  "Collapse sidebar" could not do once collapsed became a state you sit in. */
function SidebarBrand({
  isDrawer,
  collapsed,
  onToggle,
}: {
  isDrawer: boolean;
  collapsed: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      className={[
        'flex items-center h-12 shrink-0 border-b border-chrome-border/8',
        collapsed ? 'flex-col justify-center gap-0 px-0' : 'gap-2 px-3',
      ].join(' ')}
    >
      <NavLink
        to="/me/work"
        aria-label="TruePPM — My Work"
        className="flex items-center gap-2 min-w-0"
      >
        <LogoMark size={22} className="shrink-0" />
        {/* The wordmark is 60px of type in 48px of rail. `sr-only` rather than
            removed so the link keeps the same accessible name in both states. */}
        <span
          className={
            collapsed
              ? 'sr-only'
              : 'font-display text-base font-bold tracking-[-0.02em] leading-none truncate'
          }
        >
          <span className="text-navy-700 dark:text-reversed">True</span>
          <span className="text-brand-primary">PPM</span>
        </span>
      </NavLink>
      {!collapsed && <div className="flex-1" />}
      {!isDrawer && !collapsed && (
        <button
          type="button"
          onClick={onToggle}
          aria-label="Collapse sidebar"
          title={`Collapse sidebar (${modifierKeyLabel()}B)`}
          className="w-9 h-9 flex items-center justify-center rounded-control text-chrome-text-secondary hover:text-chrome-text-primary hover:bg-neutral-text-primary/5 focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface"
        >
          <span aria-hidden="true" className="text-base leading-none">
            «
          </span>
        </button>
      )}
    </div>
  );
}

/** Tier 1 "You" — identity + the personal destinations (My Work, Timesheet, My
 *  Assets, Notifications) framed as a card.
 *
 *  On an in-context route the card FOLDS to a single summary row (`folded`,
 *  #3473). `foldPersonalTier` in `Sidebar` carries why the personal tier is the
 *  one that yields. The fold is a disclosure, never a deletion: the three
 *  destinations that lose their row are one click away, and the two counts that
 *  answer "is anything waiting for me" (ADR-0979 §2) move ONTO the summary row
 *  rather than off screen — the same trade the 64px rail makes with its dots. */
function YouTier({
  collapsed = false,
  folded = false,
  user,
  roleLabel,
  dueTodayCount,
  unreadCount,
  closeDrawer,
}: {
  /** Icon-only rail (ADR-0979): identity block off, destination rows stay. */
  collapsed?: boolean;
  /** In-context route (#3473): fold to a summary row until the user opens it. */
  folded?: boolean;
  user: SidebarUser;
  roleLabel: string | null | undefined;
  dueTodayCount: number;
  unreadCount: number;
  closeDrawer: () => void;
}) {
  const { isPathOff } = useCapabilities();
  // Session-scoped, deliberately not persisted: the rail never unmounts, so a
  // user who opens the fold keeps it open for as long as they are in the app.
  // Persisting it would make a first-run user's rail depend on a choice they made
  // on a different project weeks ago — the state the fold exists to avoid.
  const [open, setOpen] = useState(false);
  const showDestinations = !folded || open;
  // The counts ride the summary row's ACCESSIBLE NAME, not only its badges: once
  // the labelled rows are folded away the badges are bare digits, and accname
  // would read the row as "Anika K. 3 4" (the rule-6 / #2 lesson — a mark's word
  // has to be somewhere).
  const summaryName = [
    'Your work',
    dueTodayCount > 0 ? `${dueTodayCount} due today` : null,
    unreadCount > 0 ? `${unreadCount} unread` : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <div
      className={
        collapsed || folded
          ? // No card frame while folded. A card is a frame around a GROUP, and the
            // folded tier is one row — framing it says "several things belong
            // together" about a single control. Dropping it also returns 18px of
            // padding and border to Tier 2, which is the whole point of the fold;
            // the 64px rail already drops the frame for the same reason.
            'mx-2 my-2'
          : 'm-2 rounded-card border border-chrome-border/15 bg-app-canvas p-2'
      }
    >
      {/* Folded summary row — identity, the two counts, and a disclosure chevron.
          It REPLACES the identity block rather than sitting above it: the row is
          the identity line, and rendering both would state the same fact twice in
          adjacent rows. */}
      {folded && !collapsed && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls="you-tier-destinations"
          aria-label={`${summaryName}. ${open ? 'Hide' : 'Show'} personal destinations`}
          className={youRowClass(false)}
        >
          <AvatarInitials initials={initialsForUser(user)} size="sm" />
          {/* The visible label names the DESTINATIONS this row opens, not the user.
              Two reasons, and the first is a conformity failure: WCAG 2.5.3
              (Label in Name) requires the visible label to appear in the accessible
              name, and the accessible name here has to carry the counts — so a
              visible "Anika K." beside an accessible "Your work, 3 due today"
              breaks the match and leaves a speech-input user with no way to say
              the control's name. The second is that the footer already states
              "Signed in / <name>" three rows below, so the name here would spend
              the one row this fold was fought for restating a fact already on
              screen. `aria-hidden` because the button's own `aria-label` owns the
              name (rule 309(b) — never announce the same fact twice). */}
          <span aria-hidden="true" className="min-w-0 truncate">
            Your work
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {dueTodayCount > 0 && (
              <span
                aria-hidden="true"
                className="tppm-mono rounded-full bg-semantic-critical-bg px-1.5 py-0.5 text-xs text-semantic-critical"
              >
                {dueTodayCount}
              </span>
            )}
            {unreadCount > 0 && (
              <span
                aria-hidden="true"
                className="tppm-mono rounded-full bg-brand-primary px-1.5 py-0.5 text-xs text-neutral-text-inverse"
              >
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
            <ChevronRightIcon
              aria-hidden="true"
              className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-90' : ''}`}
            />
          </span>
        </button>
      )}
      {/* Identity is suppressed at 64px: initials with no name and no role line
          are an image of a person, not a statement about one, and the footer's
          settings gear is already the identity-adjacent control. The DESTINATION
          rows below stay, because "is anything waiting for me" is one of the
          three questions ADR-0979 §2 says the icon rail answers, and the counts
          that answer it live on them. */}
      {!collapsed && !folded && (
        <div className="flex items-center gap-2 px-1 pb-1.5">
          <AvatarInitials initials={initialsForUser(user)} size="md" />
          <div className="min-w-0">
            <span className="block min-w-0 truncate text-sm font-medium text-chrome-text-primary">
              {labelForUser(user)}
            </span>
            {roleLabel && (
              <span className="block min-w-0 truncate text-xs text-chrome-text-secondary">
                {roleLabel}
              </span>
            )}
          </div>
        </div>
      )}
      {/* The disclosure region. `hidden` rather than unmounted so the folded rail
          keeps one stable `aria-controls` target in both states — and because a
          `[hidden]` subtree is out of the tab order and out of the accessibility
          tree, which is the property `sr-only` would NOT have given here. */}
      <div id="you-tier-destinations" hidden={!showDestinations}>
        {/* The role line survives the fold. It is a PROJECT-SCOPED fact (#1919), so
          on exactly the routes the fold applies to it is the one identity detail
          the summary row does not already carry. */}
        {folded && !collapsed && roleLabel && (
          <p className="min-w-0 truncate px-2 pb-1 text-xs text-chrome-text-secondary">
            {roleLabel}
          </p>
        )}
        <NavLink
          to="/me/work"
          aria-label={dueTodayCount > 0 ? `My Work, ${dueTodayCount} due today` : 'My Work'}
          onClick={closeDrawer}
          className={({ isActive }) => youRowClass(isActive, collapsed)}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 14 14"
            fill="currentColor"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M2 3h10v2H2V3zm0 3h10v2H2V6zm0 3h6v2H2V9z" />
          </svg>
          <span className={labelClass(collapsed)}>My Work</span>
          {dueTodayCount > 0 &&
            (collapsed ? (
              // At 64px the count becomes a DOT, not smaller digits. Two reasons,
              // and the second is the load-bearing one: 48px of row cannot hold a
              // three-digit pill at the 12px type floor, and shrinking the type to
              // fit would breach rule 50 — which permits sub-floor sizes only for a
              // decorative single-glyph indicator whose meaning is carried
              // elsewhere. It is carried elsewhere: the row's `aria-label` already
              // reads "My Work, 3 due today", so the exact number is never lost,
              // and the dot answers the only question the icon rail owes at this
              // width — "is anything waiting for me" (ADR-0979 §2).
              <span
                aria-hidden="true"
                className="absolute right-1 top-1 h-2 w-2 rounded-full bg-semantic-critical"
              />
            ) : (
              <span className="tppm-mono ml-auto shrink-0 rounded-full bg-semantic-critical-bg px-1.5 py-0.5 text-xs text-semantic-critical">
                {dueTodayCount}
              </span>
            ))}
        </NavLink>
        {!isPathOff('/me/timesheet') && (
          <NavLink
            to="/me/timesheet"
            aria-label="Timesheet"
            onClick={closeDrawer}
            className={({ isActive }) => youRowClass(isActive, collapsed)}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              aria-hidden="true"
              className="shrink-0"
            >
              <rect x="1.5" y="2" width="11" height="10" rx="1" />
              <path d="M1.5 5h11M5 5v7M9 5v7" />
            </svg>
            <span className={labelClass(collapsed)}>Timesheet</span>
          </NavLink>
        )}
        <NavLink
          to="/me/assets"
          aria-label="My Assets"
          onClick={closeDrawer}
          className={({ isActive }) => youRowClass(isActive, collapsed)}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 14 14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M12 6.5 6.9 11.6a2.5 2.5 0 0 1-3.5-3.5l5-5a1.6 1.6 0 0 1 2.3 2.3l-5 5a.7.7 0 0 1-1-1L9.5 5" />
          </svg>
          <span className={labelClass(collapsed)}>My Assets</span>
        </NavLink>
        <NavLink
          to="/me/notifications"
          aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}
          onClick={closeDrawer}
          className={({ isActive }) => youRowClass(isActive, collapsed)}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 14 14"
            fill="currentColor"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M7 1a3 3 0 0 0-3 3v2.5L2.5 9h9L10 6.5V4a3 3 0 0 0-3-3Zm0 12a2 2 0 0 0 2-2H5a2 2 0 0 0 2 2Z" />
          </svg>
          <span className={labelClass(collapsed)}>Notifications</span>
          {unreadCount > 0 &&
            (collapsed ? (
              // Same reasoning as the due-today dot above (rule 50 / ADR-0979 §2):
              // the unread count is already on the row's accessible name.
              <span
                aria-hidden="true"
                className="absolute right-1 top-1 h-2 w-2 rounded-full bg-brand-primary"
              />
            ) : (
              <span className="tppm-mono ml-auto shrink-0 rounded-full bg-brand-primary px-1.5 py-0.5 text-xs text-neutral-text-inverse">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            ))}
        </NavLink>
      </div>
    </div>
  );
}

/** Tier 2, off a project/program route: the flat pinned jump list, or the
 *  zero-project first-run CTA, or the "pin something" hint. */
/**
 * What the Pinned group shows before it can show pins.
 *
 * Skeleton rows rather than the "pin something" hint while the request is in
 * flight: telling a user who HAS pins that they have none is worse than a brief
 * neutral placeholder. On failure the rail owns the message — silently
 * rendering "no pins" is exactly the "my pins disappeared" moment this feature
 * exists to avoid.
 */
function PinsPlaceholder({ isLoading }: { isLoading: boolean }) {
  if (isLoading) {
    return (
      <div aria-hidden="true" className="flex flex-col gap-1 px-3 py-2">
        <div className="h-4 w-32 animate-pulse rounded bg-chrome-surface-raised" />
        <div className="h-4 w-24 animate-pulse rounded bg-chrome-surface-raised" />
      </div>
    );
  }
  return (
    <p role="status" className="px-3 py-2 text-xs text-chrome-text-secondary">
      Couldn&rsquo;t load pins.
    </p>
  );
}

function PinnedTier({
  hasPins,
  isLoading,
  isError,
  pinnedProgramList,
  pinnedProjects,
  programById,
  hasProjects,
  loadingDemo,
  go,
  setShowNewProject,
  setNewProjectImportFirst,
  loadDemo,
}: {
  hasPins: boolean;
  isLoading: boolean;
  isError: boolean;
  pinnedProgramList: PinnedItem[];
  pinnedProjects: PinnedProjectRow[];
  programById: Map<string, ProgramListItem>;
  hasProjects: boolean;
  loadingDemo: boolean;
  go: (to: string) => void;
  setShowNewProject: Dispatch<SetStateAction<boolean>>;
  setNewProjectImportFirst: Dispatch<SetStateAction<boolean>>;
  loadDemo: () => void;
}) {
  // A project arriving (a refetch, another tab, a teammate's invite) replaces the
  // zero-project actions under whoever is on them. The group heading stays, so
  // it takes the focus (#3134 `T11`).
  const headingRef = useRef<HTMLHeadingElement>(null);
  const zeroProjectRef = useFocusHandoff(() => headingRef.current?.focus());
  return (
    <>
      <h2
        ref={headingRef}
        tabIndex={-1}
        className={`${GROUP_LABEL} focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary`}
      >
        Pinned
      </h2>
      {!hasPins && (isLoading || isError) ? (
        <PinsPlaceholder isLoading={isLoading} />
      ) : hasPins ? (
        <>
          {/* Pinned programs first, then pinned projects — a flat jump
              list, not a tree. Items also keep their normal tree
              position; pinning adds a shortcut, it does not relocate. */}
          {pinnedProgramList.map((prog) => {
            // The identity square needs the full program row for its color. A
            // pinned program past the list page ceiling has no loaded row, so
            // fall back to the pin's own name/code — the square degrades, the
            // jump link does not.
            const loaded = programById.get(prog.id);
            return (
              <div key={prog.id} className={rowClass(false)}>
                <ProgramIdentitySquare
                  program={loaded ?? { name: prog.name, code: prog.code ?? '', color: null }}
                  size="md"
                />
                <button
                  type="button"
                  onClick={() => go(programPath(prog, 'overview'))}
                  className="min-w-0 flex-1 truncate rounded-control text-left focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-inset"
                >
                  {prog.name}
                </button>
                <PinToggle
                  kind="program"
                  id={prog.id}
                  name={prog.name}
                  pinned
                  size="sm"
                  tone="chrome"
                />
              </div>
            );
          })}
          {pinnedProjects.map((p) => (
            <ProjectRow
              key={p.id}
              id={p.id}
              name={p.name}
              health={p.healthState}
              openTaskCount={p.openTaskCount}
              pinned
              isDraft={p.isDraft}
              canPin={p.canPin}
              onOpen={() => go(projectPath(p))}
            />
          ))}
        </>
      ) : !hasProjects ? (
        // A zero-project user cannot act on "pin something" advice
        // (#2034) — give them the two things they actually can do.
        // Keep `role="status"` on the advisory text only, not the
        // actions (a live region should not announce controls).
        <div ref={zeroProjectRef} className="flex flex-col items-start gap-2 px-3 py-2">
          {/* Reword this only on purpose: it is the `role="status"` text, so
              its wording is what a screen reader is spoken on first load, and
              it is the rail's narrowest line. */}
          <p role="status" className="text-xs text-chrome-text-secondary">
            No projects yet — create, import, or load a demo.
          </p>
          <button
            type="button"
            onClick={() => {
              setNewProjectImportFirst(false);
              setShowNewProject(true);
            }}
            className="text-xs font-medium text-brand-primary hover:underline focus:outline-none focus:ring-2 focus:ring-brand-primary rounded-control"
          >
            + New project
          </button>
          {/* The third thing a zero-project user can actually do (#2710): arrive
              with a spreadsheet. The CSV/Excel wizard used to have a single mount
              site that required an existing project, so this surface could only
              offer "create" and "demo" — an evaluator holding their own plan had
              to build an empty project and go hunting through an overflow menu. */}
          <button
            type="button"
            onClick={() => {
              setNewProjectImportFirst(true);
              setShowNewProject(true);
            }}
            className="text-xs font-medium text-brand-primary hover:underline focus:outline-none focus:ring-2 focus:ring-brand-primary rounded-control"
          >
            Import from a spreadsheet
          </button>
          <button
            type="button"
            onClick={loadDemo}
            // Not `disabled`: Chromium drops a disabled button's focus to <body>, where the
            // hand-off above cannot see it and a failed load would leave it (#3134 `T11`).
            aria-disabled={loadingDemo || undefined}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="text-xs font-medium text-chrome-text-secondary hover:text-chrome-text-primary hover:underline focus:outline-none focus:ring-2 focus:ring-brand-primary rounded-control aria-disabled:opacity-50"
          >
            {loadingDemo ? 'Loading demo…' : 'Load a demo'}
          </button>
        </div>
      ) : (
        <p role="status" className="px-3 py-2 text-xs italic text-chrome-text-secondary">
          Pin a project from its Overview, or a program from the Programs list.
        </p>
      )}
    </>
  );
}

/** Tier 3 "Jump" — the ⌘K trigger plus the Browse switcher (a desktop popover; the
 *  drawer inlines `browseContent`). */
function JumpTier({
  isDrawer,
  openPalette,
  switchOpen,
  setSwitchOpen,
  switchTriggerRef,
  switchPanelRef,
  browseContent,
}: {
  isDrawer: boolean;
  openPalette: (open: boolean) => void;
  switchOpen: boolean;
  setSwitchOpen: Dispatch<SetStateAction<boolean>>;
  switchTriggerRef: RefObject<HTMLButtonElement | null>;
  switchPanelRef: RefObject<HTMLDivElement | null>;
  browseContent: ReactNode;
}) {
  return (
    <div className={['border-t border-chrome-border/8 p-2', isDrawer ? '' : 'shrink-0'].join(' ')}>
      <button
        type="button"
        onClick={() => openPalette(true)}
        aria-label="Search tasks, people, epics, projects and settings (command palette)"
        aria-keyshortcuts="Meta+K Control+K"
        className="flex w-full items-center gap-2 h-8 rounded-control border border-chrome-border/15 bg-chrome-surface-raised px-2.5 text-chrome-text-secondary hover:text-chrome-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface"
      >
        <SearchIcon className="h-4 w-4 shrink-0" />
        <span className="text-[13px]">Search tasks, people…</span>
        <kbd className="tppm-mono ml-auto shrink-0 rounded-chip border border-chrome-border/20 px-1.5 py-0.5 text-xs">
          {modifierKeyLabel()}K
        </kbd>
      </button>

      {isDrawer ? (
        browseContent
      ) : (
        <div className="relative mt-2">
          <button
            ref={switchTriggerRef}
            type="button"
            onClick={() => setSwitchOpen((v) => !v)}
            aria-expanded={switchOpen}
            aria-controls="rail-browse-panel"
            className="flex w-full items-center gap-2 h-9 rounded-control border border-chrome-border/15 px-2.5 text-sm text-chrome-text-secondary hover:text-chrome-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 14 14"
              fill="currentColor"
              aria-hidden="true"
              className="shrink-0"
            >
              <path d="M2 2h4v4H2V2zm6 0h4v4H8V2zM2 8h4v4H2V8zm6 0h4v4H8V8z" />
            </svg>
            <span className="min-w-0 flex-1 truncate text-left">Browse projects and programs</span>
            <ChevronRightIcon
              aria-hidden="true"
              className={`h-3 w-3 shrink-0 transition-transform ${switchOpen ? 'rotate-90' : '-rotate-90'}`}
            />
          </button>
          {switchOpen && (
            <div
              ref={switchPanelRef}
              id="rail-browse-panel"
              tabIndex={-1}
              className="absolute bottom-full left-0 z-40 mb-1 max-h-[60vh] w-full overflow-y-auto rounded-card border border-chrome-border/15 bg-chrome-surface shadow-pop focus:outline-none"
            >
              {browseContent}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Rail footer — a quiet "Signed in / {name}" orientation label (not a control,
 *  #1737) plus the role-aware settings gear. */
function SidebarFooter({
  showFull,
  user,
  settingsTo,
  settingsLabel,
  closeDrawer,
}: {
  showFull: boolean;
  user: SidebarUser;
  settingsTo: string;
  settingsLabel: string;
  closeDrawer: () => void;
}) {
  return (
    <div className="shrink-0 border-t border-chrome-border/8 p-2">
      <div className="flex items-center gap-2">
        {showFull && (
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold uppercase tracking-widest leading-none text-chrome-text-secondary">
              Signed in
            </div>
            <div className="mt-0.5 truncate text-sm font-medium leading-tight text-chrome-text-primary">
              {labelForUser(user)}
            </div>
          </div>
        )}
        {/* When the rail is collapsed (label suppressed) keep the gear right-aligned. */}
        {!showFull && <div className="flex-1" />}
        <NavLink
          to={settingsTo}
          aria-label={settingsLabel}
          title={settingsLabel}
          onClick={closeDrawer}
          className={({ isActive }) =>
            [
              'w-9 h-9 flex items-center justify-center rounded-control transition-colors',
              'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface',
              isActive
                ? 'bg-brand-primary/10 text-chrome-text-primary'
                : 'text-chrome-text-secondary hover:bg-neutral-text-primary/5 hover:text-chrome-text-primary',
            ].join(' ')
          }
        >
          <SettingsIcon className="h-4 w-4" />
        </NavLink>
      </div>
    </div>
  );
}

/** The New project / New program / Import modals, rendered as siblings of the rail
 *  so their overlays escape the `overflow-hidden` aside. */
function SidebarModals({
  showNewProject,
  newProjectImportFirst,
  showNewProgram,
  showImport,
  isDrawer,
  setShowNewProject,
  setShowNewProgram,
  setShowImport,
  navigate,
  onClose,
}: {
  showNewProject: boolean;
  newProjectImportFirst: boolean;
  showNewProgram: boolean;
  showImport: boolean;
  isDrawer: boolean;
  setShowNewProject: Dispatch<SetStateAction<boolean>>;
  setShowNewProgram: Dispatch<SetStateAction<boolean>>;
  setShowImport: Dispatch<SetStateAction<boolean>>;
  navigate: NavigateFunction;
  onClose?: () => void;
}) {
  const { isPathOff } = useCapabilities();
  return (
    <>
      {showNewProject && (
        <NewProjectModal
          importFirst={newProjectImportFirst}
          onClose={() => setShowNewProject(false)}
          onCreated={(projectId, intent) => {
            setShowNewProject(false);
            if (isDrawer) onClose?.();
            // Centralized in `createdProjectDestination` (#2710, #2731, #2734) —
            // see that module for the CSV-import, seeded-schedule and
            // agile-backlog landing rationale.
            void navigate(reachablePath(createdProjectDestination(projectId, intent), isPathOff));
          }}
        />
      )}
      {showNewProgram && (
        <NewProgramModal
          onClose={() => setShowNewProgram(false)}
          onCreated={(programId) => {
            setShowNewProgram(false);
            if (isDrawer) onClose?.();
            void navigate(`/programs/${programId}/projects`);
          }}
        />
      )}
      {showImport && (
        <ImportProjectModal
          onClose={() => setShowImport(false)}
          onCreated={(projectId) => {
            setShowImport(false);
            if (isDrawer) onClose?.();
            void navigate(`/projects/${projectId}/overview`);
          }}
          onProgramImported={(programId) => {
            // A native TruePPM seed re-materializes as a whole program
            // (ADR-0222); land on its overview, not a single project.
            setShowImport(false);
            if (isDrawer) onClose?.();
            void navigate(`/programs/${programId}/overview`);
          }}
        />
      )}
    </>
  );
}

/** Programs + projects at which the Browse popover grows a type-to-filter box. */
const BROWSE_FILTER_MIN_ITEMS = 8;

/** The Organization + Programs tree + standalone Projects for the Tier-3 Browse
 *  switcher. Rendered inline in the drawer and inside the desktop popover. A plain
 *  <div> (not a <nav> landmark): the links live inside the rail's complementary
 *  landmark already, and a nested nav named with "program" / "view" would
 *  strict-mode-collide with the ProgramTabs / ViewTabs nav-name e2e locators. */
function BrowseContent({
  programs,
  projects,
  expanded,
  orphanProjects,
  projectsCount,
  countFor,
  go,
  dismissSwitcher,
  toggleProgram,
  openPalette,
  setShowNewProgram,
  setShowNewProject,
  setShowImport,
}: {
  programs: ProgramListItem[] | undefined;
  projects: ProjectListItem[] | undefined;
  expanded: string[];
  orphanProjects: ProjectListItem[];
  projectsCount: number | undefined;
  countFor: (programId: string) => number;
  go: (to: string) => void;
  dismissSwitcher: () => void;
  toggleProgram: (id: string) => void;
  openPalette: (open: boolean) => void;
  setShowNewProgram: Dispatch<SetStateAction<boolean>>;
  setShowNewProject: Dispatch<SetStateAction<boolean>>;
  setShowImport: Dispatch<SetStateAction<boolean>>;
}) {
  const { isPathOff } = useCapabilities();
  // Type-to-filter (#2060): a 40-project / 8-program tree is a two-level scan. A plain
  // search input, not the rule-124 combobox — this tree is links with expand/collapse,
  // not a single-select listbox, so there is no active-descendant to manage. Shown only
  // once the tree is long enough to need it, so a small account's popover is unchanged.
  const [filter, setFilter] = useState('');
  const filterId = useId();
  const needle = filter.trim().toLowerCase();
  const filtering = needle.length > 0;
  const showFilter =
    filtering || (programs?.length ?? 0) + (projects?.length ?? 0) >= BROWSE_FILTER_MIN_ITEMS;
  const matches = (name: string) => name.toLowerCase().includes(needle);
  const visiblePrograms = (programs ?? []).filter(
    (prog) =>
      !filtering ||
      matches(prog.name) ||
      (projects ?? []).some((p) => p.programId === prog.id && matches(p.name)),
  );
  const visibleOrphans = filtering ? orphanProjects.filter((p) => matches(p.name)) : orphanProjects;
  return (
    <div className="px-1 pb-2">
      {showFilter && (
        <div className="px-2 pt-1 pb-2">
          <label htmlFor={filterId} className="sr-only">
            Filter programs and projects
          </label>
          <input
            id={filterId}
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter programs and projects"
            autoComplete="off"
            className="w-full rounded-control border border-chrome-border/15 bg-transparent px-2 py-1.5 text-xs text-chrome-text-primary placeholder:text-chrome-text-secondary focus:outline-none focus:ring-2 focus:ring-brand-primary"
          />
          <output className="sr-only block">
            {filtering
              ? `${visiblePrograms.length} programs, ${visibleOrphans.length} standalone projects match`
              : ''}
          </output>
        </div>
      )}
      {/* Organization — org-level destinations. Resources catalog is OSS and
          always present; the cross-program Portfolio rollup is Enterprise: the
          rail is the OSS daily path, so per rule 231 (ADR-0266) the community
          edition renders nothing for it — the cross-program seam is discovered at
          /programs, not via a padlocked rail row. The rollup reaches the rail
          through the nav.portfolio_section slot below; there is no built-in
          NavLink for it (#2609). */}
      <h2 className={GROUP_LABEL}>Organization</h2>
      {!isPathOff('/resources') && (
        <NavLink
          to="/resources"
          aria-label="Resources catalog"
          onClick={dismissSwitcher}
          className={({ isActive }) => rowClass(isActive)}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 14 14"
            fill="currentColor"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M5 3.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM0 11c0-1.7 1.3-3 3-3s3 1.3 3 3v1H0v-1Zm8 0c0-1.7 1.3-3 3-3s3 1.3 3 3v1H8v-1Z" />
          </svg>
          <span className="min-w-0 truncate">Resources</span>
        </NavLink>
      )}
      {/* The cross-program Portfolio rollup is a daily-path nav destination, so
          per rule 231 (ADR-0266) it renders through the `nav.portfolio_section`
          extension-point slot: empty in the community edition (no disabled teaser,
          no padlock — the former rule-178 row), populated by the enterprise
          module. This is the empty-slot pattern of `resources_heatmap.level_loads`
          (issue 1614). */}
      {registry.get('nav.portfolio_section').map(({ id, component: Component }) => (
        <Component key={id} />
      ))}

      {/* Programs — the group header is a NavLink to the /programs gateway (the
          only in-app route to the "Load demo data" on-ramp), not a dead label. */}
      <div className="flex items-center justify-between pr-1">
        <h2 className={`flex-1 ${GROUP_LABEL_TEXT}`}>
          <NavLink
            to="/programs"
            onClick={dismissSwitcher}
            className={({ isActive }) =>
              [
                'group/programs flex min-h-11 items-center gap-1 rounded-control px-3 pt-3 pb-1',
                'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface',
                isActive
                  ? 'text-chrome-text-primary'
                  : 'text-chrome-text-secondary hover:text-chrome-text-primary',
              ].join(' ')
            }
          >
            <span className="group-hover/programs:underline">Programs</span>
            <ChevronRightIcon aria-hidden="true" className="h-3 w-3 shrink-0" />
          </NavLink>
        </h2>
        <button
          type="button"
          onClick={() => setShowNewProgram(true)}
          aria-label="New program"
          className="w-8 h-8 flex items-center justify-center rounded-control text-chrome-text-secondary hover:text-chrome-text-primary hover:bg-neutral-text-primary/5 focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface"
        >
          <PlusIcon className="h-3 w-3" />
        </button>
      </div>
      {visiblePrograms.map((prog) => {
        // While filtering, every matching program opens so its hits are visible.
        const isExpanded = filtering || expanded.includes(prog.id);
        const programMatches = !filtering || matches(prog.name);
        const kids = (projects ?? []).filter(
          (p) => p.programId === prog.id && (programMatches || matches(p.name)),
        );
        return (
          <div key={prog.id}>
            <div className={rowClass(false)}>
              <button
                type="button"
                onClick={() => toggleProgram(prog.id)}
                aria-label={isExpanded ? `Collapse ${prog.name}` : `Expand ${prog.name}`}
                aria-expanded={isExpanded}
                className="shrink-0 -ml-0.5 flex h-5 w-5 items-center justify-center rounded-control text-chrome-text-secondary focus:outline-none focus:ring-2 focus:ring-brand-primary"
              >
                <ChevronRightIcon
                  className={`h-3 w-3 transition-transform ${isExpanded ? 'rotate-90' : ''}`}
                />
              </button>
              {/* Program identity is a SQUARE (rule 158) — a label-free wayfinding
                  dot. It used to carry 7px initials for uncolored programs (issue
                  1051); the program NAME renders as the adjacent button text, which
                  is what actually distinguishes them, so the sub-floor type went
                  rather than the tile (#3475). */}
              <ProgramIdentitySquare program={prog} size="md" />
              {/* A WORKSPACE program lists for everybody, but its pages refuse a
                  non-member (`my_role: null`, ADR-1434), so it is a heading here (#558). */}
              {!isMemberProgram(prog) ? (
                <span className="min-w-0 flex-1 truncate">{prog.name}</span>
              ) : (
                <button
                  type="button"
                  onClick={() => go(programPath(prog, 'overview'))}
                  className="min-w-0 flex-1 truncate rounded-control text-left focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-inset"
                >
                  {prog.name}
                </button>
              )}
              {/* Count hides on hover so the pin toggle can overlay this slot. */}
              <span
                className={`tppm-mono shrink-0 text-xs text-chrome-text-secondary ${isMemberProgram(prog) ? 'md:group-hover:hidden' : ''}`}
              >
                {countFor(prog.id)}
              </span>
              {/* Pinning needs membership too, so a row that is a heading has no pin. */}
              {isMemberProgram(prog) && (
                <PinToggle
                  kind="program"
                  id={prog.id}
                  name={prog.name}
                  pinned={prog.is_pinned ?? false}
                  size="sm"
                  tone="chrome"
                />
              )}
            </div>
            {isExpanded && (
              <div className="ml-3 border-l border-chrome-border/15 pl-1">
                {kids.length === 0 ? (
                  <p className="px-3 py-1.5 text-xs italic text-chrome-text-secondary">
                    No projects
                  </p>
                ) : (
                  kids.map((p) => (
                    <ProjectRow
                      key={p.id}
                      id={p.id}
                      name={p.name}
                      health={(p.healthState as HealthState) ?? 'unknown'}
                      openTaskCount={p.openTaskCount}
                      pinned={p.isPinned ?? false}
                      isDraft={p.lifecycle === 'draft'}
                      canPin={isMemberProject(p)}
                      onOpen={() => go(projectPath(p))}
                    />
                  ))
                )}
              </div>
            )}
          </div>
        );
      })}

      {/* Standalone projects (no program) */}
      {visibleOrphans.length > 0 && (
        <>
          <h2 className={GROUP_LABEL}>Projects</h2>
          {visibleOrphans.map((p) => (
            <ProjectRow
              key={p.id}
              id={p.id}
              name={p.name}
              health={(p.healthState as HealthState) ?? 'unknown'}
              openTaskCount={p.openTaskCount}
              pinned={p.isPinned ?? false}
              isDraft={p.lifecycle === 'draft'}
              canPin={isMemberProject(p)}
              onOpen={() => go(projectPath(p))}
            />
          ))}
        </>
      )}

      {/* Overflow cue (ADR-0401/#1940): the project list is fetched at a raised
          page ceiling, but if an account exceeds it the tree would otherwise
          truncate silently. Surface the honest count and point at ⌘K search. */}
      {projectsCount !== undefined && projectsCount > (projects?.length ?? 0) && (
        <button
          type="button"
          onClick={() => openPalette(true)}
          className="mt-1 w-full rounded-control px-3 py-2 text-left text-xs text-chrome-text-secondary hover:text-chrome-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface"
        >
          Showing {projects?.length ?? 0} of {projectsCount} projects — search in ⌘K
        </button>
      )}

      {/* New project / Import (kept from the prior sidebar's affordances) */}
      <div className="flex items-center gap-1 px-1 pt-2">
        <button
          type="button"
          onClick={() => setShowNewProject(true)}
          className="flex-1 rounded-control border border-chrome-border/15 px-2 py-1.5 text-xs text-chrome-text-secondary hover:text-chrome-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface"
        >
          + New project
        </button>
        <button
          type="button"
          onClick={() => setShowImport(true)}
          aria-label="Import a project from a file"
          title="Import a project from a file"
          className="w-8 h-8 flex items-center justify-center rounded-control text-chrome-text-secondary hover:text-chrome-text-primary hover:bg-neutral-text-primary/5 focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M6 8V1m0 0L3.5 3.5M6 1l2.5 2.5M2 8.5v1A1.5 1.5 0 003.5 11h5A1.5 1.5 0 0010 9.5v-1"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}

/**
 * Tier 2 "This project" — the active project's header card plus its
 * methodology-adaptive grouped views. The view composition is read from
 * `useGroupedProjectViews` — the SAME hook the TopBar `ViewTabs` consumes — so the
 * rail can never silently drop a view the bar shows (issue 1642, the regression
 * firewall). Route segments are unchanged (rule 108): rows link to
 * `/projects/:id/:view`.
 */
function ProjectViewsTier({
  projectId,
  isDrawer,
  collapsed = false,
  onClose,
}: {
  projectId: string;
  isDrawer: boolean;
  /** Icon-only rail (ADR-0979): labels go `sr-only`, band headings hide visually. */
  collapsed?: boolean;
  onClose?: () => void;
}) {
  const { groups, labelFor } = useGroupedProjectViews(projectId);
  const viewBadges = useViewBadges(projectId);
  // Build the view links from the URL's own segment (key or UUID, ADR-1237) so
  // NavLink's active match agrees with the address bar.
  const projectRef = useProjectRef() ?? projectId;
  const carriedSearch = useCarriedFilters();
  const project = useProject(projectId);
  const { data: programs } = usePrograms();

  const name = project.data?.name ?? 'Project';
  const programId = project.data?.program ?? null;
  const program = programs?.find((p) => p.id === programId) ?? null;
  // Resolved from the MEMBER-SCOPED program list, not from the project payload's
  // `program_detail` (#3469). `program_detail` is served to any project member
  // regardless of program membership, so reading it here named a program the
  // viewer cannot open — a subtitle pointing at a 404. Absent from the list means
  // "not yours to open"; the subtitle then degrades to the methodology alone,
  // which is the same fallback the identity square below already takes.
  const programName = program?.name ?? null;
  const health = PROJECT_HEALTH_STATE[project.data?.health ?? 'AUTO'] ?? 'unknown';
  // Server-resolved preset (web-rule 196) — the same value the bar's
  // `MethodologyIndicator` reads (#1907, restoring the signal #1680 relocated here);
  // that bar indicator only renders while this card subtitle is hidden (collapsed
  // rail), so the two never show the methodology twice at once.
  const effectiveMethodology = project.data?.effective_methodology ?? 'HYBRID';
  // Two forms of the same fact. The full phrase carries the #2619 "(workspace
  // default)" qualifier and is ~230px wide at `text-xs` — wider than the entire
  // rail, let alone the ~170px this card leaves for text — so it cannot be the
  // *visible* string here at any rail width. It rides the line's `title` instead
  // (rule 255), alongside the collapsed-rail `MethodologyIndicator` tooltip that
  // already carries it. Omitting `inherited` degrades `methodologyStatusLabel` to
  // the plain "Hybrid methodology" by design, which is what fits.
  const methodologyFull = methodologyStatusLabel(
    effectiveMethodology,
    project.data?.inherited_methodology,
  );
  const methodologyShort = methodologyStatusLabel(effectiveMethodology);
  const subtitleTitle = programName ? `${programName} · ${methodologyFull}` : methodologyFull;
  const closeDrawer = () => {
    if (isDrawer) onClose?.();
  };

  // One row renderer for both band kinds. ADR-0942 §2 is emphatic that a scope band's
  // rows are IDENTICAL to a verb band's — same type, weight, color, height, icon and
  // active state — because the distinction is carried by the container (rule + raised
  // ground + pinned position), never by contrast, size, weight or opacity. Each of those
  // reads as "less important" in the design system and three of them read as "unavailable"; Settings
  // is neither. Sharing the renderer is what makes that impossible to drift.
  const viewRow = (view: string, onRaisedGround = false) => {
    const Icon = VIEW_TAB_META[view].Icon;
    return (
      <NavLink
        key={view}
        to={`/projects/${projectRef}/${view}${carriedSearch(view)}`}
        onClick={closeDrawer}
        title={collapsed ? labelFor(view) : undefined}
        className={({ isActive }) => rowClass(isActive, onRaisedGround, collapsed)}
      >
        <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className={labelClass(collapsed)}>{labelFor(view)}</span>
        <ViewBadge badge={viewBadges[view]} hidden={collapsed} />
      </NavLink>
    );
  };

  return (
    // A full-height flex column so the WORKSPACE scope band's `mt-auto` resolves against
    // the RAIL's height rather than the content's: the band pins to the bottom on a short
    // project and stays at the end of the flow on a tall one (ADR-0942 §2). `min-h-full`
    // (not `h-full`) so overflowing content still grows the column and scrolls instead of
    // being clipped. Desktop only — in the drawer the whole wrapper is one scroll region
    // (#1688) with no definite height for the percentage to resolve against.
    <div className={isDrawer ? undefined : 'flex min-h-full flex-col'}>
      {/* Header row — the "This project" label plus the relocated Customize-views
          control (#1680): a `flex-wrap justify-between` row so ViewsMenu's gear sits
          at the right and its in-flow `basis-full` panel wraps to a full-width line
          beneath, pushing the card down (the rail's overflow would clip a floating
          menu). */}
      {/* The tier heading and the Customize-views gear are both prose-width and
          have nothing to render in the 48px the collapsed rail leaves. Suppressed
          rather than shrunk: ADR-0942 §2 forbids encoding rank by size, so a
          quarter-size gear here would say something about Settings that is not
          true. Customize-views is reached by expanding — one keystroke. */}
      {!collapsed && (
        <div className="flex flex-wrap items-center justify-between gap-y-1 pr-1">
          <h2 className={GROUP_LABEL}>This project</h2>
          <ViewsMenu />
        </div>
      )}
      {/* Project header card — program identity SQUARE (rule 158), name + a
          program·methodology subtitle (the methodology label relocated from the bar
          in #1680, web-rule 196), and a right-aligned health CIRCLE whose word rides
          its aria-label (rule 6). Never a shadow for the raise (rule 1). */}
      {collapsed ? (
        /* "Where am I" is the first of the three questions ADR-0979 §2 says an
           icon rail exists to answer, and the identity square plus the health dot
           are the two marks that answer it without prose. The square keeps its
           own meaning at 24px (rule 158 — color + code); the health dot rides its
           corner rather than a second row, and the whole block carries one
           accessible name so a screen reader hears the project and its health as
           one fact instead of two adjacent images. */
        <div className="mb-1 flex justify-center">
          <span
            role="img"
            aria-label={`${name} — ${HEALTH_LABEL[health]}`}
            title={`${name} — ${HEALTH_LABEL[health]}`}
            className="relative inline-flex"
          >
            <ProgramIdentitySquare
              program={program ?? { color: null, code: '', name: programName ?? name }}
              size="sm"
            />
            <span
              aria-hidden="true"
              className="absolute -bottom-0.5 -right-0.5 rounded-full bg-chrome-surface p-[1px]"
            >
              <HealthDot state={health} />
            </span>
          </span>
        </div>
      ) : (
        <div className="mb-1 flex items-center gap-2 rounded-card border border-chrome-border/15 bg-app-canvas p-2">
          <ProgramIdentitySquare
            program={program ?? { color: null, code: '', name: programName ?? name }}
            size="sm"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-chrome-text-primary">{name}</p>
            {/* Program name truncates first — it carries the heavier shrink factor, so
              it gives up its width before the "how it runs" signal does. But the
              methodology must still be able to truncate as a last resort: a `shrink-0`
              span whose text exceeds the card simply overflows it, and the rail's
              `overflow-hidden` then cuts the phrase off mid-word with nothing marking
              it as truncated. `title` keeps the full line recoverable (rule 255). */}
            <p
              className="flex items-center gap-1 text-xs text-chrome-text-secondary"
              title={subtitleTitle}
            >
              {programName && <span className="min-w-0 shrink-[9999] truncate">{programName}</span>}
              {programName && (
                <span aria-hidden="true" className="shrink-0">
                  ·
                </span>
              )}
              <span className="min-w-0 truncate">{methodologyShort}</span>
            </p>
          </div>
          <span role="img" aria-label={HEALTH_LABEL[health]} className="shrink-0">
            <HealthDot state={health} />
          </span>
        </div>
      )}

      {/* The project view links live in their own `View` navigation landmark — the same
          name the TopBar's view-tab strip carried before #1643 removed it. Moving the
          landmark here (the rail now owns view switching, #1642) keeps the one canonical
          `View` nav in the tree, so the leaf in the top bar stays a plain label, not a
          second view nav (rule 172). ADR-0942 correction A: ONE landmark — the scope band
          is a labelled `role="group"` inside it, never a second `<nav>`.

          `flex flex-1 flex-col` so the scope band's `mt-auto` has something to push
          against: its position is a function of the rail's height, never of how many
          bands sit above it (ADR-0942 §2). Drop DELIVER, rename everything, add a band —
          the footer does not move. */}
      <nav aria-label="View" className="flex flex-1 flex-col">
        {/* Verb bands (PLAN / DELIVER / TRACK) in lifecycle order. The visible mono header
            is aria-hidden so the band name is not double-read (rule 172/171) — the
            accessible name is the sentence-case `label`, never the uppercase DOM string
            and never the configurable iteration term (ADR-0942 §11 correction B). */}
        {groups
          .filter((group) => group.kind === 'verb')
          .map((group) => (
            <div key={group.id} role="group" aria-label={`${group.label} views`}>
              <h2 aria-hidden="true" className={collapsed ? 'sr-only' : GROUP_LABEL}>
                {group.id}
              </h2>
              {group.visibleViews.map((view) => viewRow(view))}
            </div>
          ))}

        {/* WORKSPACE — the scope band (ADR-0942 §2/§11). The rail's flow *ends* at it:
            `mt-auto` pins it to the bottom, a full-bleed rule (`-mx-2`, run past the
            rail's 8px inset) is the rail's ONLY rule so it means exactly one thing, and
            `bg-chrome-surface-raised` lifts the ground in both themes (1.10:1 light,
            1.14:1 dark) with no theme-specific override. It must be the CHROME ramp: the
            rail is painted `chrome-surface`, so the `neutral-*` sibling ADR-0942 §11
            originally named is a cross-family non-step — 1.01:1 in light theme (rule 365).
            `max-h-[40vh]` with its own scroll caps it so a future third member can never
            eat the rail.

            NOT `sticky bottom-0` any more (#3473). Pinning it read as free real estate and
            was not: the Tier-2 nav is the desktop scroll region, so a band pinned inside it
            is 113px the VIEW LIST cannot use, permanently, at every viewport — and the view
            list is the only thing in the rail that can grow. At 1280×800 that bought two
            always-visible rows at the price of eight scrolled-away ones. `mt-auto` alone
            still gives ADR-0942 §2 what it asked for — the band ends the flow and sits at
            the bottom on a short project — and on a tall one it now scrolls with the list
            it belongs to instead of hovering over it.

            Deliberately NOT dimmed, shrunk, or bordered as a card: each of those encodes
            rank or unavailability, and a self-hoster lives in Settings in week one.
            `neutral-text-disabled` is banned from this band.

            Both members are independently gated in `useGroupedProjectViews`, so the band
            renders with both, either, or neither — and when neither survives the whole
            container is absent, rule and ground included (the empty-band rule). */}
        {groups
          .filter((group) => group.kind === 'scope')
          .map((group) => (
            <div
              key={group.id}
              role="group"
              aria-label={`${group.label} views`}
              className="-mx-2 mt-auto max-h-[40vh] overflow-y-auto border-t border-chrome-border/25 bg-chrome-surface-raised px-2 pb-2"
            >
              <h2 aria-hidden="true" className={collapsed ? 'sr-only' : GROUP_LABEL}>
                {group.id}
              </h2>
              {group.visibleViews.map((view) => viewRow(view, true))}
            </div>
          ))}
      </nav>
    </div>
  );
}

/**
 * Tier 2 "This program" — the program analog of `ProjectViewsTier`. When the URL
 * is `/programs/:id/*` the rail owns program-view switching, exactly as it owns
 * project-view switching on `/projects/:id/*`. It sits in the SAME Tier-2 slot,
 * directly below the "You" card and above the "Jump"/Browse tier — so it reads as
 * the in-context sibling of "This project", not a new nav pattern (reuses
 * `rowClass`, `GROUP_LABEL`, and the header-card treatment). The Programs tree
 * itself stays in Tier 3's Browse switcher; this tier is the *active* program's
 * views, the tree is the cross-program jump list.
 *
 * The view set is the fixed program surface (ADR-0095) — Overview · Backlog ·
 * Projects · Schedule · Resources · Members · Assets · Settings — driven from the
 * shared `PROGRAM_VIEWS` const so it can never drift from what the routes expose.
 *
 * This tier is the sole navigation home for these views after `ProgramTabs` was
 * removed from the TopBar (#1920, resolving the #1643 deferral); before it,
 * backlog/schedule/resources/members/assets had no non-URL entry point on desktop.
 * The nav landmark keeps the `Program` accessible name the removed strip carried,
 * so it stays the one canonical `Program` nav in the tree and existing
 * `getByRole('navigation', { name: 'Program' })` locators still resolve — just
 * relocated to the rail.
 */
function ProgramViewsTier({
  programId,
  isDrawer,
  collapsed = false,
  onClose,
}: {
  programId: string;
  isDrawer: boolean;
  /** Icon-only rail (ADR-0979): labels go `sr-only`, band headings hide visually. */
  collapsed?: boolean;
  onClose?: () => void;
}) {
  const { data: programs } = usePrograms();
  const program = programs?.find((p) => p.id === programId) ?? null;
  // Same as the project tier: links match the address bar's key segment.
  const programRef = useProgramRef() ?? programId;
  const { isPathOff } = useCapabilities();
  const name = program?.name ?? 'Program';
  const closeDrawer = () => {
    if (isDrawer) onClose?.();
  };

  return (
    <>
      {!collapsed && <h2 className={GROUP_LABEL}>This program</h2>}
      {/* Program header card — identity SQUARE (rule 158) + name, raised by a
          BORDER not a shadow (rule 1), mirroring the project header card so the
          two in-context tiers read as siblings. Collapsed, it reduces to the
          square alone with the name on its accessible name — the same treatment
          the project tier gets, minus a health dot programs do not carry here. */}
      {collapsed ? (
        <div className="mb-1 flex justify-center">
          <span role="img" aria-label={name} title={name} className="inline-flex">
            <ProgramIdentitySquare program={program ?? { color: null, code: '', name }} size="sm" />
          </span>
        </div>
      ) : (
        <div className="mb-1 flex items-center gap-2 rounded-card border border-chrome-border/15 bg-app-canvas p-2">
          <ProgramIdentitySquare program={program ?? { color: null, code: '', name }} size="sm" />
          <p className="min-w-0 flex-1 truncate text-sm font-medium text-chrome-text-primary">
            {name}
          </p>
        </div>
      )}

      {/* Program view links — the sole nav home for these views since #1920 moved
          them off the TopBar. Keeps the `Program` landmark name (see the tier
          docstring). Settings stays active across its `/settings/*` sub-routes via
          NavLink's default prefix matching (no `end`), matching the old tab. */}
      <nav aria-label="Program">
        {PROGRAM_VIEWS.filter((v) => !isPathOff(`/programs/_/${v.view}`)).map(
          ({ view, label, Icon }) => (
            <NavLink
              key={view}
              to={`/programs/${programRef}/${view}`}
              onClick={closeDrawer}
              title={collapsed ? label : undefined}
              className={({ isActive }) => rowClass(isActive, false, collapsed)}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className={labelClass(collapsed)}>{label}</span>
            </NavLink>
          ),
        )}
      </nav>
    </>
  );
}

/** One project row — health dot + name (opens overview) + open-task count + a pin toggle. */
function ProjectRow({
  id,
  name,
  health,
  openTaskCount,
  pinned,
  isDraft = false,
  canPin,
  onOpen,
}: {
  id: string;
  name: string;
  health: HealthState;
  openTaskCount: number | null;
  pinned: boolean;
  /**
   * Uncommitted plan (#3233). Until then `mapProject` dropped `lifecycle` entirely,
   * so a draft rendered here identically to a committed project — the state was only
   * legible on the project Overview header, one navigation away. Absent means active:
   * older list shapes do not annotate the field, and defaulting the other way would
   * mark every project on a stale fixture as a draft.
   */
  isDraft?: boolean;
  /** False on a WORKSPACE project the person is not a member of: pinning needs membership. */
  canPin: boolean;
  onOpen: () => void;
}) {
  return (
    <div className={rowClass(false)}>
      <HealthDot state={health} />
      <button
        type="button"
        onClick={onOpen}
        // Draft leads the label rather than trailing it. It qualifies everything after
        // it — a health word and a task count on a plan nobody has agreed to mean
        // something different — and a screen-reader user should not have to reach the
        // end of the row to learn that. The visible chip below is `aria-hidden` because
        // this is where the fact is carried (rule 6).
        aria-label={[
          isDraft ? 'Draft' : null,
          name,
          HEALTH_LABEL[health],
          openTaskCount != null
            ? `${openTaskCount} open ${openTaskCount === 1 ? 'task' : 'tasks'}`
            : null,
        ]
          .filter(Boolean)
          .join(', ')}
        className="min-w-0 flex-1 truncate rounded-control text-left focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-inset"
      >
        {name}
      </button>
      {/* `shrink-0` is load-bearing: this is a flex row whose name cell already
          truncates under pressure, and a chip that defaults to `flex-shrink: 1`
          resolves to width 0 while keeping its height — visible in the DOM, invisible
          to the reader, and passing any presence-based test (#3273). */}
      {isDraft && (
        <span
          aria-hidden="true"
          className="shrink-0 rounded-chip border border-neutral-border px-1 text-xs
            font-medium text-chrome-text-secondary"
        >
          Draft
        </span>
      )}
      {/* Right-aligned open-task count (rule 7: mono numerals). aria-hidden —
          the count is already in the name button's aria-label above. The pin
          toggle reveals on hover and overlays this when present. */}
      {openTaskCount != null && openTaskCount > 0 && (
        <span
          aria-hidden="true"
          className="tppm-mono shrink-0 text-xs text-chrome-text-secondary md:group-hover:hidden"
        >
          {openTaskCount}
        </span>
      )}
      {canPin && (
        <PinToggle kind="project" id={id} name={name} pinned={pinned} size="sm" tone="chrome" />
      )}
    </div>
  );
}
