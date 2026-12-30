import { useEffect, useMemo, useRef, useState } from 'react';
import { useMatch } from 'react-router';
import { useProjectId } from '@/hooks/useProjectId';
import { useProject } from '@/hooks/useProject';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useUpdateHiddenViews } from '@/hooks/useUpdateHiddenViews';
import { useUpdateViewBadges } from '@/hooks/useViewBadges';
import {
  groupedVisibleViews,
  surfaceHiddenViews,
  ALWAYS_ON_VIEW_KEYS,
  HIDEABLE_VIEW_KEYS,
} from '@/features/shell/methodologyTabs';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { areaForProjectView } from '@/lib/capabilities';
import { VIEW_TAB_META } from '@/features/shell/viewMeta';
import { ROLE_SCHEDULER } from '@/lib/roles';
import { modifierKeyLabel } from '@/lib/platform';
import { methodologyLabel } from '@/lib/methodologyLabel';
import type { Methodology } from '@/types';

type IconProps = { className?: string; 'aria-hidden'?: 'true' };

// --- Local glyphs (no Eye/EyeOff/Pin/Sliders in the shared Icons set) --------

/** Sliders/adjustments glyph for the rail trigger. Deliberately NOT the shell
 *  `SettingsIcon` gear — that reads as "settings" and would collide with the rail
 *  footer's settings gear; sliders read as "adjust what's shown". */
function SlidersIcon({ className, ...rest }: IconProps) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...rest}
    >
      <path d="M2 4h6M11 4h3M2 12h3M8 12h6M2 8h9M14 8h0" />
      <circle cx="9.5" cy="4" r="1.6" />
      <circle cx="6.5" cy="12" r="1.6" />
      <circle cx="12.5" cy="8" r="1.6" />
    </svg>
  );
}

function EyeIcon({ className, ...rest }: IconProps) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...rest}
    >
      <path d="M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8Z" />
      <circle cx="8" cy="8" r="2" />
    </svg>
  );
}

function EyeOffIcon({ className, ...rest }: IconProps) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...rest}
    >
      <path d="M6.3 3.8A6.4 6.4 0 0 1 8 3.5c4.5 0 7 4.5 7 4.5a12 12 0 0 1-2 2.6M3.4 4.8A12 12 0 0 0 1 8s2.5 4.5 7 4.5a6.4 6.4 0 0 0 2.6-.5" />
      <path d="M6.6 6.6a2 2 0 0 0 2.8 2.8" />
      <line x1="2" y1="2" x2="14" y2="14" />
    </svg>
  );
}

function PinIcon({ className, ...rest }: IconProps) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...rest}
    >
      <path d="M8 10v4M5 2h6l-1 4 2 2H4l2-2-1-4Z" />
    </svg>
  );
}

function ResetIcon({ className, ...rest }: IconProps) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...rest}
    >
      <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" />
      <path d="M3.5 2v3h3" />
    </svg>
  );
}

const GROUP_HEADER =
  'px-4 pt-2 pb-1 text-xs font-semibold tracking-widest uppercase text-chrome-text-secondary select-none';

/**
 * "Customize views" menu (ADR-0139, issue 220) — a per-user control to hide/show
 * which project views appear. Since #1680 it mounts in the left rail's "This
 * project" band (the gear beside the header), not the top bar: its trigger is an
 * icon-only sliders button and its panel is an **in-flow** disclosure that wraps
 * full-width beneath the header row (the rail's `overflow-hidden` scroll container
 * would clip a floating `absolute` popover — hence in-flow, not a dropdown). It
 * self-suppresses off-project and on settings routes, and renders in the mobile
 * drawer too (the former `hidden md:block` desktop gate is gone).
 *
 * Only methodology-visible views are toggleable (a view the methodology preset
 * already hides never appears here), and only views in `HIDEABLE_VIEW_KEYS`.
 * That second filter is load-bearing since ADR-0942: `overview` and `settings` are
 * band members now, so listing every band member would offer a toggle whose PATCH the
 * server rejects with a 400. They render in the always-on section instead — the
 * structural guarantee the nav can never be emptied. The hidden set is the per-user
 * global `UserProfile.hidden_views`; toggling PATCHes it with optimistic local state and
 * the rail recomposes on `['current-user']` invalidation.
 *
 * The Schedule-in-Deliver *placement* opt-in this menu used to carry (ADR-0203, #1645) is
 * retired by ADR-0942 §3 / #3137 — every view now has exactly one home per render.
 */
export function ViewsMenu() {
  const [isOpen, setIsOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const projectId = useProjectId();
  const { off } = useCapabilities();
  const onSettingsRoute = useMatch('/projects/:projectId/settings/*');
  const { data: project } = useProject(projectId);
  const { role } = useCurrentUserRole(projectId ?? undefined);
  const { user } = useCurrentUser();
  const iteration = useIterationLabel(projectId);
  const update = useUpdateHiddenViews();
  const updateBadges = useUpdateViewBadges();

  // Optimistic override: while a PATCH is in flight `pending` holds the desired
  // set so the rows flip instantly; it is reconciled to the server value once the
  // invalidated `['current-user']` query catches up, and cleared on error.
  const [pending, setPending] = useState<string[] | null>(null);
  const serverHidden = useMemo(() => user?.hidden_views ?? [], [user?.hidden_views]);
  const effectiveHidden = pending ?? serverHidden;
  const hiddenSet = new Set(effectiveHidden);

  useEffect(() => {
    if (pending !== null && JSON.stringify(pending) === JSON.stringify(serverHidden)) {
      setPending(null);
    }
  }, [pending, serverHidden]);

  // Close on Escape; return focus to the trigger.
  useEffect(() => {
    if (!isOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setIsOpen(false);
        buttonRef.current?.focus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen]);

  // Close on outside pointerdown.
  useEffect(() => {
    if (!isOpen) return;
    function onPointerDown(e: PointerEvent) {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        buttonRef.current &&
        !buttonRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [isOpen]);

  if (!projectId || onSettingsRoute) return null;

  // Server-resolved methodology (ADR-0107, issue 955): the effective preset, not
  // the raw per-project override, gates which views appear in the menu.
  const methodology: Methodology = project?.effective_methodology ?? 'HYBRID';
  const methodLabel = methodologyLabel(methodology);
  // Same two WORKSPACE gates the rail composes with (`useGroupedProjectViews`): Team
  // behind Scheduler+, Settings behind admin. `settings` never reaches the toggle list
  // (it is not hideable) but it does reach the always-on list, and a member who cannot
  // open project Settings must not be told it is "always shown" for them.
  const roleAllows = (view: string) => {
    if (view === 'resources') return role !== null && role >= ROLE_SCHEDULER;
    if (view === 'settings') return user?.can_access_admin_settings !== false;
    return true;
  };

  // A workspace-off area (ADR-1460) is not a personal choice, so it has no toggle.
  const areaOff = (view: string) => {
    const area = areaForProjectView(view);
    return area !== null && off.has(area);
  };

  // Per-project leaf-surface toggles (ADR-0193, issue 956) are a stronger hide
  // than the per-user preference: a surface the project turned off is not a
  // meaningful personal toggle, so drop it from the menu entirely (only
  // `reporting` maps to a view here).
  const surfaceHidden = new Set(
    surfaceHiddenViews(project?.effective_surface_visibility ?? { reporting: true }),
  );

  // The toggleable bands = methodology-visible views, minus the role-gated ones, the
  // project-surface-hidden ones, and the always-on ones. `HIDEABLE_VIEW_KEYS` is the
  // authored vocabulary (ADR-0942 §6), NOT band membership — offering a toggle for
  // `overview` or `settings` would emit a PATCH the server answers with a 400.
  const groups = groupedVisibleViews(methodology)
    .map((g) => ({
      ...g,
      visibleViews: g.visibleViews.filter(
        (v) => HIDEABLE_VIEW_KEYS.has(v) && roleAllows(v) && !surfaceHidden.has(v) && !areaOff(v),
      ),
    }))
    .filter((g) => g.visibleViews.length > 0);

  // The always-on rows, in taxonomy order, filtered by the same role gate — a member who
  // cannot reach project Settings must not be told it is "always shown" for them.
  const alwaysOnViews = ['overview', 'settings'].filter(
    (v) => ALWAYS_ON_VIEW_KEYS.has(v) && roleAllows(v),
  );

  const labelFor = (view: string) =>
    view === 'sprints' ? iteration.plural : (VIEW_TAB_META[view]?.label ?? view);

  function commit(next: string[]) {
    // `serverHidden` is `user?.hidden_views ?? []`, which says the same thing for
    // "/auth/me/ has not answered yet" as for "this user hides nothing" (#3214,
    // the #3213 shape). The PATCH sends the FULL replacement set, not a delta, so
    // a toggle clicked in that window would send `[thatOne]` and silently un-hide
    // every other view the user had hidden — server-side and on every device.
    // This menu is mounted on every project route, so its exposure window is the
    // widest of the two ADR-0139 surfaces. An empty set is only a real answer
    // once `user` exists.
    if (!user) return;
    setPending(next);
    update.mutate(next, {
      onError: () => setPending(null),
    });
  }

  function toggle(view: string) {
    const next = hiddenSet.has(view)
      ? effectiveHidden.filter((v) => v !== view)
      : [...effectiveHidden, view];
    commit(next);
  }

  // Reset clears only the personally-hidden keys that are visible for THIS
  // methodology, preserving any global hides for views not shown here.
  const resettableHidden = groups.flatMap((g) => g.visibleViews).filter((v) => hiddenSet.has(v));
  const canReset = resettableHidden.length > 0;

  function reset() {
    const resettable = new Set(resettableHidden);
    commit(effectiveHidden.filter((v) => !resettable.has(v)));
  }

  // Fragment root (not a positioned wrapper): the trigger and the in-flow panel are
  // BOTH flex children of the rail header row, so the panel's `basis-full` wraps it
  // to a full-width line beneath the gear (rule 211-adjacent — one flow, no clip).
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label="Customize views"
        onClick={() => setIsOpen((p) => !p)}
        className="flex shrink-0 items-center justify-center h-11 w-11 md:h-8 md:w-8 rounded-control text-chrome-text-secondary hover:text-chrome-text-primary hover:bg-neutral-text-primary/5 focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface"
      >
        <SlidersIcon className="text-current" aria-hidden="true" />
      </button>

      {isOpen && (
        <div
          ref={menuRef}
          data-testid="views-menu-panel"
          className="order-last basis-full w-full mt-1 bg-chrome-surface rounded-card border border-neutral-border flex flex-col py-1"
        >
          <div className="px-4 pt-1 pb-2">
            <h2 className="text-sm font-semibold text-neutral-text-primary leading-tight">
              Customize views
            </h2>
            <p className="text-xs text-neutral-text-secondary leading-tight mt-0.5">
              Hidden views stay here &amp; in {modifierKeyLabel()}K
            </p>
          </div>

          {/* Always-on rows — no toggle (the nav can never be emptied). Dashboard is the
              landing surface; Settings is an admin surface, not a hideable workflow view.
              Both are band members since ADR-0942 but neither is in HIDEABLE_VIEW_KEYS. */}
          <div className={GROUP_HEADER}>Always on</div>
          {alwaysOnViews.map((view) => {
            const { Icon } = VIEW_TAB_META[view];
            return (
              <div
                key={view}
                className="flex items-center gap-2.5 px-4 min-h-[36px] text-sm text-neutral-text-primary"
              >
                <Icon className="text-neutral-text-secondary" aria-hidden="true" />
                <span className="flex-1">{labelFor(view)}</span>
                <span
                  className="flex items-center text-neutral-text-secondary"
                  title="Always shown"
                >
                  <PinIcon aria-hidden="true" />
                </span>
              </div>
            );
          })}

          {/* Only the toggles and Reset are the menu: the heading and the pinned
              rows are plain text, which a menu may not own. */}
          <div
            role="menu" // dropdown-scroll-ok: in-flow inside the rail's own overflow-y-auto scroll region (Sidebar.tsx), not a floating panel - verified #3109
            aria-label="Customize views"
            className="flex flex-col"
          >
            {groups.map((group) => (
              <div key={group.id} role="group" aria-label={group.id}>
                <div className={GROUP_HEADER} aria-hidden="true">
                  {group.id}
                </div>
                {group.visibleViews.map((view) => {
                  const visible = !hiddenSet.has(view);
                  const { Icon } = VIEW_TAB_META[view];
                  return (
                    <button
                      key={view}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={visible}
                      onClick={() => toggle(view)}
                      disabled={!user}
                      className="w-full flex items-center gap-2.5 px-4 min-h-[36px] text-sm text-left hover:bg-chrome-surface-raised focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary disabled:cursor-not-allowed disabled:hover:bg-transparent"
                    >
                      <Icon
                        className={
                          visible ? 'text-neutral-text-secondary' : 'text-neutral-text-disabled'
                        }
                        aria-hidden="true"
                      />
                      <span
                        className={`flex-1 ${visible ? 'text-neutral-text-primary' : 'text-neutral-text-secondary'}`}
                      >
                        {labelFor(view)}
                      </span>
                      {visible ? (
                        <EyeIcon className="text-brand-primary" aria-hidden="true" />
                      ) : (
                        <EyeOffIcon className="text-neutral-text-secondary" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
            ))}

            <div className="mx-4 mt-1 border-t border-neutral-border" aria-hidden="true" />
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={user?.view_badges === true}
              onClick={() => updateBadges.mutate(user?.view_badges !== true)}
              disabled={!user || updateBadges.isPending}
              className="w-full flex items-center gap-2.5 px-4 min-h-[36px] text-sm text-left text-neutral-text-primary hover:bg-chrome-surface-raised focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary disabled:cursor-not-allowed"
            >
              <span className="flex-1">Live-state badges</span>
              <span aria-hidden="true" className="text-xs text-neutral-text-secondary">
                {user?.view_badges ? 'On' : 'Off'}
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={reset}
              disabled={!canReset}
              title={canReset ? undefined : 'No views hidden'}
              className="w-full flex items-center gap-2.5 px-4 min-h-[36px] text-sm text-left text-neutral-text-primary hover:bg-chrome-surface-raised focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary disabled:text-neutral-text-secondary disabled:cursor-not-allowed disabled:hover:bg-transparent"
            >
              <ResetIcon className="text-current" aria-hidden="true" />
              Reset to {methodLabel} default
            </button>
          </div>
          {/* Outside the menu, which may own only menu items and groups. */}
          {updateBadges.isError && (
            <p role="alert" className="px-4 py-1 text-sm text-p1-critical">
              That setting couldn&apos;t be saved. Try again.
            </p>
          )}
        </div>
      )}
    </>
  );
}
