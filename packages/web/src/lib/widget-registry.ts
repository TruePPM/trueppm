/**
 * Frontend slot registry — OSS extension boundary between the community shell
 * and enterprise overlay code (ADR-0029).
 *
 * OSS components call registry.get(slot) to render registered components
 * alongside their defaults. Enterprise code calls registry.register(slot, ...)
 * once at startup. Empty slots produce no output — no conditional edition
 * checks appear in OSS components.
 *
 * SlotId is the public contract between the two repos. Additions are
 * non-breaking; renames and removals are major-version changes.
 *
 * LIVE vs RESERVED (public-surface contract freeze, issue 1355). A slot is
 * `LIVE` when an OSS shell component actually calls `registry.get(slot)` at a
 * render point today — registering against it surfaces a component in the OSS
 * UI. A slot is `RESERVED` when it is part of the frozen contract (so enterprise
 * may depend on the name) but OSS has **no** render point yet, so registering
 * against it renders nothing until the OSS host is wired. RESERVED slots are
 * kept (not removed) precisely because removal would break the enterprise
 * contract this freeze exists to protect; their OSS host wiring is tracked in
 * issue 1175 and issue 1162. Do not register production enterprise overlays
 * against a RESERVED slot expecting output before its host lands.
 *
 * NOT YET REACHABLE AT ALL (#1175, #3374). ADR-0029 also specifies an overlay loader in
 * `main.tsx` that dynamically imports the enterprise module so it can call
 * `register()` at startup. That loader does not exist, and the `*Edition.ts`
 * build-time seams (`features/board/export/boardExportEdition.ts`,
 * `features/schedule/export/scheduleExportEdition.ts`) have no vite alias — so nothing can register against ANY
 * slot today, LIVE or RESERVED. The LIVE/RESERVED split below is still the right
 * contract and is worth keeping accurate; it is just not the only thing standing
 * between an enterprise module and the shell.
 */

import type { ComponentType } from 'react';

export type SlotId =
  | 'project_overview.kpi_row' // RESERVED (no OSS host yet — issue 1175): additional KPI cards right of the 4 OSS cards
  | 'project_overview.hero_right' // RESERVED (no OSS host yet — issue 1175): replaces/extends the "Needs attention" panel
  | 'project_overview.below_hero' // RESERVED (no OSS host yet — issue 1175): rows injected below the hero row
  | 'nav.portfolio_section' // LIVE (PeoplePage; v1 Sidebar): Portfolio nav slot, hosted on People in shell v2 (ADR-1298); OSS renders nothing (rule 231 / ADR-0266), enterprise injects its portfolio nav
  | 'top_bar.context' // RESERVED (no OSS host yet — issue 1162): items to the right of the project name chip
  | 'routes' // RESERVED (no OSS host yet — issue 1162): additional React Router routes (path + element)
  // --- Resource catalog slots (issue #155, ADR-0034) ---
  | 'resources_page.toolbar_end' // RESERVED (no OSS host yet — issue 1175): Enterprise "Sync from LDAP" button + last-synced timestamp
  | 'resources_page.detail_managed_by' // RESERVED (no OSS host yet — issue 1175): Enterprise "Managed by Active Directory" badge in detail pane
  | 'resources_page.create_form_extension' // RESERVED (no OSS host yet — issue 1175): Enterprise extra fields in the create/edit form
  // --- Resource heatmap slots (issue #217 / ADR-0042) ---
  | 'resources_heatmap.level_loads' // LIVE (HeatmapPage): Enterprise injects a "Level loads" button; OSS renders nothing (no teaser — issue 1614)
  // --- Task detail drawer slots (issue #309 / ADR-0050) ---
  | 'task_detail.section' // LIVE (TaskDetailDrawer + TaskDetailPage): sections inside the drawer (OSS + Enterprise)
  | 'task_detail.external_links' // RESERVED (no OSS host yet — issue 1175): external link cards (separate from .section to avoid the priority ladder collision; ADR-0076)
  // --- Project settings slots (issue #569 / ADR-0076) ---
  | 'project_settings.integrations' // LIVE (Project/ProgramIntegrationsPage): extra cards rendered below the OSS three sections (Enterprise extension point)
  // --- User settings slots (issue #587 / ADR-0049) ---
  | 'user_settings.connected_accounts' // LIVE (ConnectedAccountsPage): extra provider cards on User → Settings → Connected Accounts (Enterprise extension point for org connectors such as ServiceNow / Bitbucket / Azure DevOps; a personal read-only Jira pull is OSS and registers on the API's EXTERNAL_TASK_SOURCES)
  // --- Unified Today view slots (issue 412 / ADR-0180) ---
  | 'today_view.gate_status'; // LIVE (SchedulePulse): Enterprise gate-status + change-request alert cards on the Today schedule strip; renders nothing in OSS

/**
 * Slots OSS renders today — each has a `registry.get(slot)` render point in the
 * OSS shell, so an enterprise registration against it surfaces in the UI.
 */
export const LIVE_SLOTS = [
  'nav.portfolio_section',
  'resources_heatmap.level_loads',
  'task_detail.section',
  'project_settings.integrations',
  'user_settings.connected_accounts',
  'today_view.gate_status',
] as const satisfies readonly SlotId[];

/**
 * Slots that are part of the frozen contract but have **no** OSS render point
 * yet (issue 1355). Registering against one renders nothing until the OSS host
 * is wired (tracked in issue 1175 and issue 1162). They are retained, not
 * removed, because removal would break the enterprise contract the freeze
 * protects.
 */
export const RESERVED_SLOTS = [
  'project_overview.kpi_row',
  'project_overview.hero_right',
  'project_overview.below_hero',
  'top_bar.context',
  'routes',
  'resources_page.toolbar_end',
  'resources_page.detail_managed_by',
  'resources_page.create_form_extension',
  'task_detail.external_links',
] as const satisfies readonly SlotId[];

/** True when `slot` is in the contract but has no OSS render point yet. */
export function isReservedSlot(slot: SlotId): boolean {
  return (RESERVED_SLOTS as readonly SlotId[]).includes(slot);
}

// Compile-time exhaustiveness: every SlotId must be classified as LIVE or
// RESERVED. Adding a SlotId without listing it above makes `_Unclassified`
// non-`never`, which fails this assertion at `tsc` time — the freeze that keeps
// the runtime classification honest as the contract grows.
type _ClassifiedSlot = (typeof LIVE_SLOTS)[number] | (typeof RESERVED_SLOTS)[number];
type _Unclassified = Exclude<SlotId, _ClassifiedSlot>;
const _assertAllSlotsClassified: _Unclassified extends never ? true : false = true;
void _assertAllSlotsClassified;

/**
 * Props each slot's host passes to a registered component, keyed by `SlotId`.
 * `object` means the OSS host renders the component with NO props today, so a
 * component that *requires* a prop cannot be registered there. Changing an
 * entry is a breaking extension-point change: the enterprise repo's `tsc`
 * cannot see this file's consumers, so the type is the only place a renamed
 * prop is caught before it fails at render.
 */
export interface SlotPropsMap {
  'project_overview.kpi_row': object;
  'project_overview.hero_right': object;
  'project_overview.below_hero': object;
  'nav.portfolio_section': object;
  'top_bar.context': object;
  routes: object;
  'resources_page.toolbar_end': object;
  'resources_page.detail_managed_by': object;
  'resources_page.create_form_extension': object;
  'resources_heatmap.level_loads': object;
  'task_detail.section': DrawerSectionProps;
  'task_detail.external_links': object;
  'project_settings.integrations': object;
  'user_settings.connected_accounts': object;
  'today_view.gate_status': object;
}

/**
 * Context each slot's host passes to `canRender` / `isPopulated`, keyed by
 * `SlotId`. `undefined` means the host passes no context for that slot.
 */
export interface SlotContextMap {
  'project_overview.kpi_row': undefined;
  'project_overview.hero_right': undefined;
  'project_overview.below_hero': undefined;
  'nav.portfolio_section': undefined;
  'top_bar.context': undefined;
  routes: undefined;
  'resources_page.toolbar_end': undefined;
  'resources_page.detail_managed_by': undefined;
  'resources_page.create_form_extension': undefined;
  'resources_heatmap.level_loads': undefined;
  'task_detail.section': DrawerSectionContext;
  'task_detail.external_links': undefined;
  'project_settings.integrations': undefined;
  'user_settings.connected_accounts': undefined;
  'today_view.gate_status': undefined;
}

/** Fields shared by every slot registration. */
export interface BaseSlotRegistration<P extends object, C> {
  /** Stable unique key for the registration. */
  id: string;
  component: ComponentType<P>;
  /** Lower priority values are rendered first. */
  priority: number;
  /**
   * Optional predicate that hides the registration entirely when it returns
   * false. The context type is per slot ({@link SlotContextMap}).
   */
  canRender?: (ctx: C) => boolean;
}

/**
 * The registration shape for each slot. Slot-specific options (`title`, `tab`,
 * `isPopulated` for `task_detail.section`) live only on that slot's shape, so
 * registering them against another slot is a compile error.
 */
export type SlotRegistrationMap = {
  [S in keyof SlotPropsMap & keyof SlotContextMap]: S extends 'task_detail.section'
    ? DrawerSectionRegistration
    : BaseSlotRegistration<SlotPropsMap[S], SlotContextMap[S]>;
};

// Compile-time exhaustiveness: both maps must have exactly the SlotId keys, so a
// new slot cannot be added without declaring its props and context.
const _assertMapsCoverSlots: [SlotId] extends [keyof SlotPropsMap & keyof SlotContextMap]
  ? [keyof SlotPropsMap] extends [SlotId]
    ? true
    : false
  : false = true;
void _assertMapsCoverSlots;

/** The registration type accepted by `register()` and returned by `get()` for slot `S`. */
export type SlotRegistrationFor<S extends SlotId> = SlotRegistrationMap[S];

/**
 * Loosely-typed storage form. Prefer {@link SlotRegistrationFor} at call sites;
 * this exists only for the registry's internal heterogeneous map.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySlotRegistration = BaseSlotRegistration<any, any> & {
  title?: string;
  isPopulated?: (ctx: never) => boolean;
  tab?: DrawerSectionTab;
};

export class WidgetRegistry {
  private readonly slots = new Map<SlotId, AnySlotRegistration[]>();

  /**
   * Register a component for a named slot.
   *
   * Idempotent: re-registering the same `(slot, id)` replaces the prior
   * entry rather than appending a duplicate. Vite HMR, module re-imports,
   * and React StrictMode's double-invoke all cause init code to run twice;
   * without dedupe every section was rendered twice in the task detail
   * drawer (and any other slot). Replace-by-id also lets HMR pick up the
   * new component when a section is edited mid-session.
   *
   * Registrations are sorted by priority (ascending) on each call so that
   * get() returns them in the correct render order without a sort at read time.
   */
  register<S extends SlotId>(slot: S, reg: SlotRegistrationFor<S>): void {
    const existing = (this.slots.get(slot) ?? []).filter((r) => r.id !== reg.id);
    this.slots.set(
      slot,
      [...existing, reg as AnySlotRegistration].sort((a, b) => a.priority - b.priority),
    );
  }

  /**
   * Return all registrations for a slot in priority order.
   * Returns an empty array when no components have been registered.
   */
  get<S extends SlotId>(slot: S): SlotRegistrationFor<S>[] {
    return (this.slots.get(slot) ?? []) as SlotRegistrationFor<S>[];
  }
}

/** Singleton registry shared by the OSS shell and the enterprise overlay. */
export const registry = new WidgetRegistry();

// ---------------------------------------------------------------------------
// Task detail drawer section registrations (ADR-0050)
// ---------------------------------------------------------------------------

/**
 * Props every component registered against `task_detail.section` receives.
 * The drawer passes only identifiers; sections own their own data fetching
 * via TanStack Query keyed by these props (per ADR-0050 §Decision).
 */
export interface DrawerSectionProps {
  taskId: string;
  projectId: string;
  /**
   * The viewer's project role ordinal (ROLE_VIEWER..ROLE_OWNER from
   * `@/lib/roles`), or `null` while it resolves (1046). OPTIONAL and
   * backward-compatible: existing OSS and Enterprise section registrations that
   * don't read it are unaffected. Sections that render write controls use it to
   * hide those controls from Viewers instead of surfacing a button that 403s on
   * submit — a false affordance erodes trust ("a button that silently fails is
   * worse than no button"). The server still enforces; this is the UX half.
   */
  userRole?: number | null;
  /**
   * Server-derived effective edit/delete capability for THIS task (ADR-0133,
   * 1144), computed once by the drawer as `task.canEdit ?? canEditTask(userRole)`
   * and threaded down so every section gates off the same authoritative verdict
   * instead of re-deriving `canEditTask(userRole)` (which is wrong for Scheduler,
   * Member-on-others-tasks, and Product-Owner cases). Optional + backward-compatible:
   * sections that don't read it are unaffected; a section that does should prefer
   * `canEdit` and only fall back to `canEditTask(userRole)` when it is `undefined`.
   */
  canEdit?: boolean;
  canDelete?: boolean;
}

/**
 * The four fixed tabs the task detail drawer groups its sections under
 * (#962, tabbed redesign). A tab is a presentation grouping layered on top of
 * the priority ladder — it does NOT replace it: sections still register with a
 * priority and render in priority order *within* their tab.
 */
export type DrawerSectionTab = 'details' | 'subtasks' | 'activity' | 'files';

/**
 * Context passed to `canRender` for drawer-section registrations. Sections
 * use this to gate visibility — typically Enterprise sections check whether
 * the user holds the required license/role. OSS sections rarely need it.
 */
export interface DrawerSectionContext {
  /** Authenticated user object — exact shape lives in `@/types`. */
  user: unknown;
  /** Current task object the drawer is rendering. */
  task: unknown;
  /**
   * True when the drawer's task has at least one *structural* (non-subtask) WBS
   * child — i.e. it is a phase/summary that groups real work (#1750). Both a
   * phase and a leaf-with-drawer-subtasks are `is_summary`, so the Subtasks
   * section gates on this instead of `isSummary` (which would wrongly hide the
   * tab after the first subtask). Optional + backward-compatible: sections that
   * don't read it are unaffected. The drawer derives it from the loaded schedule
   * cache, so it costs no extra fetch.
   */
  hasStructuralChildren?: boolean;
  /**
   * The full loaded task list and dependency-link list from the shared schedule
   * cache (ADR-0605). Threaded so an {@link DrawerSectionRegistration.isPopulated}
   * predicate can decide emptiness without firing the section's own query —
   * e.g. dependencies (any link touching the task) and summary-task estimates
   * (any descendant PERT). Both optional: a predicate that only needs `task`
   * ignores them, and a caller without the cache warm (unusual) omits them.
   * Typed `unknown` to keep this module free of a hard `@/types` dependency,
   * matching {@link user}/{@link task}; predicates cast as needed.
   */
  tasks?: unknown;
  links?: unknown;
}

/**
 * Registration shape for the `task_detail.section` slot.
 * `title` is required (used as the section header / tab label).
 *
 * Priority allocation (per ADR-0050) — OSS reserves multiples of 100:
 *  100 Overview · 200 Dependencies · 300 Subtasks · 400 Attachments
 *  500 Comments · 600 Activity · 700 Recurring · 800 Estimates
 *  900 History · 1000 Baseline. Enterprise picks any non-multiple of 100
 *  between (e.g. 250 for Custom Fields).
 */
export interface DrawerSectionRegistration extends BaseSlotRegistration<
  DrawerSectionProps,
  DrawerSectionContext
> {
  title: string;
  /**
   * Returns whether this section has content for `ctx.task` (ADR-0605) —
   * `false` collapses it behind the "Add detail" affordance; absent = always
   * shown. Distinct from `canRender` (capability): this is "does THIS task have
   * data here right now".
   */
  isPopulated?: (ctx: DrawerSectionContext) => boolean;
  /**
   * Which tab this section renders under in the drawer (#962). Optional and
   * backward-compatible: a registration that omits `tab` (including every
   * existing Enterprise registration) falls into the `details` tab, so adding
   * tabs does not break the extension-point contract. OSS sets it explicitly
   * in `sections/index.ts`.
   */
  tab?: DrawerSectionTab;
  /**
   * Planning detail (web rule 507, #2863): for a caller whose project answers
   * `shows_planning_detail: false`, the host lists this section under the Details tab's
   * "Advanced" disclosure instead of its own `tab`. Never removed, never re-gated.
   * Optional: an unflagged section renders where it always did.
   */
  planningDetail?: boolean;
}
