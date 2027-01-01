import { useId } from 'react';
import { createPortal } from 'react-dom';
import type { ProjectViewSet, ResolvedView } from '@/api/types';
import { ModalDialog } from '@/components/page2/ModalDialog';
import { Toggle } from '@/features/settings/components/Toggle';
import {
  useResetProjectViews,
  useSetProjectDefaultViews,
  useUpdateProjectViews,
  viewsErrorDetail,
} from '@/hooks/useProjectViews';
import { useWorkspaceSettings } from '@/features/settings/hooks/useWorkspaceSettings';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useUpdateViewBadges } from '@/hooks/useViewBadges';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { AREA_LABEL, areaForProjectView } from '@/lib/capabilities';
import { ROLE_ADMIN } from '@/lib/roles';
import { lensLabel } from './ViewsRow3';

/** Plan layouts: the server refuses hiding the last visible one (`last_plan_layout`). */
const PLAN_LAYOUTS = new Set(['schedule', 'grid', 'calendar']);

// not a placeholder (rule 122 scope): aria-disabled while the request is pending. Never
// `disabled`, so the pressed button keeps focus (rule 486).
const BTN =
  'inline-flex h-9 items-center justify-center rounded-md px-3 [@media(pointer:coarse)]:h-11 max-md:h-11 text-sm font-medium text-p1-brand hover:bg-p1-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-focus aria-disabled:cursor-default aria-disabled:opacity-50';

interface Props {
  projectId: string;
  projectName: string;
  viewSet: ProjectViewSet;
  labelFor: (view: string) => string;
  onClose: () => void;
}

interface Row {
  view: ResolvedView;
  label: string;
  /** The source label, with its glyph (Pass 5 1B §3). */
  status: string;
  /** Why the switch cannot be flipped; the switch stays focusable and says so. */
  locked: string | null;
  askAdmin: boolean;
}

/**
 * Turns the server's resolved set into one row per view. The label is decided by
 * `source` alone, never re-derived: the server owns precedence (ADR-1478 §3).
 */
export function buildRows(
  viewSet: ProjectViewSet,
  labelFor: (view: string) => string,
  workspaceName: string | undefined,
  formatDate: (iso: string) => string,
): Row[] {
  const visiblePlan = viewSet.views.filter((v) => PLAN_LAYOUTS.has(v.key) && v.visible);
  return viewSet.views.map((view) => {
    const name = labelFor(view.key);
    const label = PLAN_LAYOUTS.has(view.key) ? `Plan › ${name}` : name;
    const lastPlan = visiblePlan.length === 1 && visiblePlan[0]?.key === view.key;
    let status = 'Shown';
    let locked: string | null = null;
    let askAdmin = false;
    if (view.source === 'always' || lastPlan) {
      status = '■ Always on';
      locked = lastPlan ? "The last Plan layout can't be hidden." : 'This view is always on.';
    } else if (view.binding === 'enforced') {
      const area = areaForProjectView(view.key);
      const areaSuffix = area ? ` (${AREA_LABEL[area]})` : '';
      status = `⊘ Off in ${workspaceName || 'this workspace'}${areaSuffix}`;
      locked = 'A workspace admin turned this area off.';
      askAdmin = true;
    } else if (!view.visible && view.source === 'seed') {
      status = `◌ Suggested hidden · ${lensLabel(view.lens ?? '')}`;
    } else if (!view.visible && view.source === 'user') {
      status = view.at ? `⊖ Hidden by you · ${formatDate(view.at)}` : '⊖ Hidden by you';
    } else if (view.source === 'project') {
      status = view.visible ? 'Shown · project default' : '⊖ Hidden by project default';
    } else if (!view.visible && view.source === 'methodology') {
      status = 'Not in this methodology';
    }
    return { view, label, status, locked, askAdmin };
  });
}

/**
 * "Views in {project}" (Redesign Pass 5 · 1B §3): one switch per view with the reason it
 * is shown or hidden, opened from More › Customize views…. The switches write only the
 * caller's own per-project row. The one shared write is the project default (Admin+,
 * ADR-1801), which changes what others see until they choose, never what they may do.
 */
export function CustomizeViewsDialog({
  projectId,
  projectName,
  viewSet,
  labelFor,
  onClose,
}: Props) {
  const idBase = useId();
  const errorId = useId();
  const update = useUpdateProjectViews(projectId);
  const reset = useResetProjectViews(projectId);
  const setDefault = useSetProjectDefaultViews(projectId);
  const { role } = useCurrentUserRole(projectId);
  const canSetDefault = role !== null && role >= ROLE_ADMIN;
  const hasDefault = Array.isArray(viewSet.project_default);
  const { user } = useCurrentUser();
  const badges = useUpdateViewBadges();
  // Read only when the dialog opens, so the header costs no extra request.
  const workspaceName = useWorkspaceSettings().data?.name;
  const { formatInstantDate } = useUserDateFormat();
  const rows = buildRows(viewSet, labelFor, workspaceName, (iso) =>
    formatInstantDate(iso, 'short'),
  );
  const busy = update.isPending || reset.isPending || setDefault.isPending;
  const error = viewsErrorDetail(update.error ?? reset.error ?? setDefault.error);
  const failed = (update.isError || reset.isError || setDefault.isError) && !error;
  // What this dialog shows as off, minus areas the workspace turned off: those come
  // back for everyone when an admin turns the area on.
  const myHidden = viewSet.views
    .filter((v) => !v.visible && v.binding !== 'enforced')
    .map((v) => v.key);

  return createPortal(
    // `busy` stays off the dialog: each switch saves on its own, so closing during a
    // write loses nothing, and a write paused offline must not hold the dialog shut.
    <ModalDialog
      open
      onClose={onClose}
      title={`Views in ${projectName}`}
      description="The switches are only for you, in this project. Hiding a view removes it from your tabs, but it stays reachable from More and by link. It never changes what anyone can see or do."
      footer={
        <>
          <button
            type="button"
            className={BTN}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (busy) return;
              if (hasDefault) update.mutate({ use_project_default: true });
              else reset.mutate();
            }}
          >
            {hasDefault ? 'Use project default' : `Reset to ${lensLabel(viewSet.lens)} suggestions`}
          </button>
          <button
            type="button"
            className={BTN}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) update.mutate({ clear_seed: true });
            }}
          >
            Show all
          </button>
        </>
      }
    >
      <div className="text-p1-text-1">
        <ul className="divide-y divide-p1-hairline">
          {rows.map((r) => {
            const captionId = `${idBase}-${r.view.key}`;
            return (
              <li key={r.view.key} className="flex min-h-12 items-center gap-3 py-1.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm">{r.label}</div>
                  <div id={captionId} className="text-xs text-p1-text-3">
                    {r.status}
                    {r.locked && ` · ${r.locked}`}
                  </div>
                </div>
                {r.askAdmin ? (
                  <span className="text-xs text-p1-text-2">Ask an admin</span>
                ) : (
                  <Toggle
                    on={r.view.visible}
                    onChange={(on) => {
                      if (r.locked || busy) return;
                      update.mutate({ key: r.view.key, hidden: !on });
                    }}
                    onLabel="On"
                    offLabel="Off"
                    ariaLabel={`${r.label}: ${r.view.visible ? 'shown' : 'hidden'}`}
                    describedBy={captionId}
                    softDisabled={r.locked !== null}
                    busy={busy}
                  />
                )}
              </li>
            );
          })}
        </ul>
        {(canSetDefault || hasDefault) && (
          <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-t border-p1-hairline py-1.5">
            <div className="min-w-0 flex-1 basis-48">
              <div className="text-sm">Project default</div>
              <div className="text-xs text-p1-text-3">
                {hasDefault
                  ? 'Set for this project. Your own choices still apply on top.'
                  : 'None. Each person starts from their own suggestions.'}
              </div>
            </div>
            {canSetDefault && (
              <>
                <button
                  type="button"
                  className={BTN}
                  aria-disabled={busy || undefined}
                  onClick={() => {
                    if (!busy) setDefault.mutate(myHidden);
                  }}
                >
                  Set my views as default
                </button>
                {hasDefault && (
                  <button
                    type="button"
                    className={BTN}
                    aria-disabled={busy || undefined}
                    onClick={() => {
                      if (!busy) setDefault.mutate(null);
                    }}
                  >
                    Clear default
                  </button>
                )}
              </>
            )}
          </div>
        )}
        <div className="flex min-h-12 items-center gap-3 border-t border-p1-hairline py-1.5">
          <div className="min-w-0 flex-1">
            <div className="text-sm">Live-state badges on tabs</div>
            <div id={`${idBase}-badges`} className="text-xs text-p1-text-3">
              Sprint day, WIP limit and critical slip. Applies to all your projects.
            </div>
          </div>
          <Toggle
            on={user?.view_badges === true}
            onChange={(on) => badges.mutate(on)}
            onLabel="On"
            offLabel="Off"
            ariaLabel="Live-state badges on tabs"
            describedBy={`${idBase}-badges`}
            softDisabled={!user}
            busy={badges.isPending}
          />
        </div>
        {badges.isError && (
          <p role="alert" className="mt-2 text-sm text-p1-critical">
            That setting couldn&apos;t be saved. Try again.
          </p>
        )}
        {(error || failed) && (
          <p id={errorId} role="alert" className="mt-2 text-sm text-p1-critical">
            {error ?? "Your views couldn't be saved. Try again."}
          </p>
        )}
      </div>
    </ModalDialog>,
    document.body,
  );
}
