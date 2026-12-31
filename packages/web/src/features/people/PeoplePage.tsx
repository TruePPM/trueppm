import { Suspense, useRef, type KeyboardEvent } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { isFeatureFlagEnabled, useFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { usePeopleLoad } from '@/hooks/usePeopleLoad';
import { OverallocBanner } from '@/components/Overalloc';
import { registry } from '@/lib/widget-registry';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useUpdateHomeOverride } from '@/hooks/useHomeOverride';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { FOCUS_RING } from '@/components/page2/classes';
import { QueryErrorState } from '@/components/QueryErrorState';
import { LoadHeatMap } from './LoadHeatMap';
import { WHAT_IF_PATH } from './peoplePath';
import { useIntentPrefetch } from '@/hooks/useIntentPrefetch';
import { PEOPLE_TAB_PREFETCH } from '@/hooks/destinationPrefetch';
import { useRateAccess, type RateAccess } from './rates/useRateAccess';
import { lazyWithPreload as lazy, type PreloadOptions } from '@/lib/preloadableLazy';

// `/people` renders only under shell v2, so only it loads the panels ahead.
const PANEL: PreloadOptions = {
  preload: 'shell',
  when: () => isFeatureFlagEnabled(SHELL_V2_FLAG),
};

const TimesheetApprovalQueue = lazy(
  () =>
    import('@/features/timesheet/TimesheetApprovalQueue').then((m) => ({
      default: m.TimesheetApprovalQueue,
    })),
  PANEL,
);

const ResourcesPage = lazy(
  () => import('@/features/resources/ResourcesPage').then((m) => ({ default: m.ResourcesPage })),
  PANEL,
);

const RatesPanel = lazy(
  () => import('./rates/RatesPanel').then((m) => ({ default: m.RatesPanel })),
  PANEL,
);

const GrantsPanel = lazy(
  () => import('./rates/GrantsPanel').then((m) => ({ default: m.GrantsPanel })),
  PANEL,
);

type PeopleView = 'capacity' | 'directory' | 'rates' | 'timesheets' | 'grants';
const VIEWS: ReadonlyArray<{ key: PeopleView; label: string }> = [
  { key: 'capacity', label: 'Capacity' },
  { key: 'directory', label: 'Directory' },
  { key: 'rates', label: 'Rates' },
  { key: 'timesheets', label: 'Timesheets' },
  { key: 'grants', label: 'Grants' },
];

/**
 * `/people` — the shell v2 People destination (#4761). Capacity first: the load
 * heat map over the projects where the viewer can read per-person load, with the
 * roster (the v1 resource catalog) second. The one tab order is Capacity, Directory,
 * Rates, Timesheets, Grants (ADR-1324, People tab order addendum). Rates shows only to a
 * workspace admin or a Rate editor, and Grants only to a workspace admin. Behind
 * `shell_v2`: with the flag off the route sends the person to the v1 catalog at `/resources`.
 */
export function PeoplePage() {
  const v2 = useFeatureFlag(SHELL_V2_FLAG);
  if (!v2) return <Navigate to="/resources" replace />;
  return <PeoplePageBody />;
}

function PeoplePageBody() {
  const [params, setParams] = useSearchParams();
  const access = useRateAccess();
  const { isPathOff } = useCapabilities();
  const resourcesOff = isPathOff('/people');
  const requested = params.get('view');
  const view: PeopleView = VIEWS.some((v) => v.key === requested)
    ? (requested as PeopleView)
    : 'capacity';
  const visible: Record<PeopleView, boolean> = {
    capacity: true,
    directory: true,
    rates: access.status === 'allowed',
    timesheets: true,
    grants: access.isAdmin,
  };
  // Timesheets belongs to Time & cost and every other tab to Resources.
  const tabs = VIEWS.filter(
    (v) =>
      visible[v.key] && !isPathOff(v.key === 'timesheets' ? '/people?view=timesheets' : '/people'),
  );
  const tabRefs = useRef(new Map<PeopleView, HTMLButtonElement>());
  const intent = useIntentPrefetch();

  const select = (next: PeopleView, focus = false) => {
    setParams(next === 'capacity' ? {} : { view: next }, { replace: true });
    if (focus) tabRefs.current.get(next)?.focus();
  };
  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    // From the focused tab, not the open view: a link can open a view whose tab is hidden.
    const at = tabs.findIndex((v) => tabRefs.current.get(v.key) === e.currentTarget);
    const step = e.key === 'ArrowRight' ? 1 : -1;
    select(tabs[(at + step + tabs.length) % tabs.length].key, true);
  };

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-4 md:py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold text-p1-text-1">People</h1>
        {!resourcesOff && <MakeHomeControl />}
      </div>
      {/* The shell v2 rail has no portfolio row, so this slot renders here, where
          cross-program reach applies (ADR-1298). Empty in the community edition. */}
      {registry.get('nav.portfolio_section').map(({ id, component: Component }) => (
        <Component key={id} />
      ))}
      <div
        role="tablist"
        aria-label="People views"
        className="mt-3 flex gap-1 overflow-x-auto border-b border-p1-hairline"
      >
        {tabs.map((v, i) => (
          <button
            key={v.key}
            ref={(el) => {
              if (el) tabRefs.current.set(v.key, el);
              else tabRefs.current.delete(v.key);
            }}
            type="button"
            role="tab"
            id={`people-tab-${v.key}`}
            aria-selected={view === v.key}
            aria-controls={`people-panel-${v.key}`}
            tabIndex={view === v.key || (!visible[view] && i === 0) ? 0 : -1}
            onClick={() => select(v.key)}
            onKeyDown={onTabKey}
            {...intent(PEOPLE_TAB_PREFETCH[v.key])}
            className="-mb-px h-11 border-b-2 border-transparent px-3 text-sm text-p1-text-2 hover:text-p1-text-1 focus:outline-none focus:ring-2 focus:ring-p1-focus focus:ring-inset aria-selected:border-p1-brand aria-selected:font-medium aria-selected:text-p1-text-1"
          >
            {v.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`people-panel-${view}`}
        {...(visible[view]
          ? { 'aria-labelledby': `people-tab-${view}` }
          : { 'aria-label': VIEWS.find((v) => v.key === view)?.label })}
        className="pt-4"
      >
        {!visible[view] ? (
          <RatesUnavailable access={access} view={view} />
        ) : view === 'capacity' ? (
          <CapacityPanel />
        ) : view === 'rates' ? (
          <Suspense fallback={<LoadingSkeleton label="Loading rates…" variant="rows" rows={5} />}>
            <RatesPanel isAdmin={access.isAdmin} grant={access.grant} />
          </Suspense>
        ) : view === 'grants' ? (
          <Suspense fallback={<LoadingSkeleton label="Loading grants…" variant="rows" rows={3} />}>
            <GrantsPanel />
          </Suspense>
        ) : view === 'timesheets' ? (
          <Suspense
            fallback={<LoadingSkeleton label="Loading timesheets…" variant="rows" rows={4} />}
          >
            <TimesheetApprovalQueue />
          </Suspense>
        ) : (
          <Suspense fallback={<LoadingSkeleton label="Loading people…" variant="rows" rows={5} />}>
            <ResourcesPage />
          </Suspense>
        )}
      </div>
    </div>
  );
}

/** A link to Rates or Grants opened by someone who can't use it: say why, and who can help. */
function RatesUnavailable({ access, view }: { access: RateAccess; view: PeopleView }) {
  if (access.status === 'loading') {
    return <LoadingSkeleton label="Checking your access…" variant="rows" rows={3} />;
  }
  if (access.status === 'unknown') {
    return (
      <QueryErrorState
        variant="inline"
        message="We couldn’t check whether you can see this."
        onRetry={access.refetch}
      />
    );
  }
  return (
    <p className="m-0 max-w-prose text-sm text-p1-text-2">
      {view === 'grants'
        ? 'Only workspace admins can see and change grants.'
        : 'Only workspace admins and Rate editors can see rates. Ask a workspace admin to set a rate or to make you a Rate editor.'}
    </p>
  );
}

function CapacityPanel() {
  const { data, isLoading, isError, refetch } = usePeopleLoad();
  return (
    <div className="flex flex-col gap-3">
      {data && <OverallocBanner count={data.over_allocated_count} />}
      <LoadHeatMap
        data={data}
        isLoading={isLoading}
        isError={isError}
        onRetry={() => void refetch()}
        label="Load by resource and week"
      />
      {data && data.people.length > 0 && (
        <Link
          to={WHAT_IF_PATH}
          className={`inline-flex min-h-[44px] items-center self-start rounded text-sm text-p1-text-1 underline ${FOCUS_RING}`}
        >
          What if we hire one more?
        </Link>
      )}
    </div>
  );
}

/**
 * "Make this my home" (#4770): sets `home_override = rm`, the same field the Preferences
 * toggle writes (`RmHomeToggle`), so Home opens on team capacity. Once set it reads as a
 * status, not a button; turning it off stays in Preferences, one control for one field.
 */
function MakeHomeControl() {
  const { user } = useCurrentUser();
  const update = useUpdateHomeOverride();
  const online = useOnlineStatus();
  if (user?.landing?.home === 'rm') {
    return <p className="m-0 text-sm text-p1-text-2">Capacity is your home screen.</p>;
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        disabled={!online || update.isPending}
        onClick={() => update.mutate('rm')}
        // not a placeholder (rule 122 scope): disabled while the request is pending, or while offline
        className={`inline-flex min-h-[44px] items-center rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 disabled:opacity-60 ${FOCUS_RING}`}
      >
        Make this my home
      </button>
      {update.isError && (
        <p role="alert" className="m-0 text-sm text-p1-critical">
          Couldn&rsquo;t save your home screen. Try again.
        </p>
      )}
      {!online && (
        <p className="m-0 text-xs text-p1-text-2">Reconnect to change your home screen.</p>
      )}
    </div>
  );
}
