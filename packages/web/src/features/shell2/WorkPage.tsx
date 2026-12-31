import { useRef, useState, type KeyboardEvent } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router';
import { useFeatureFlag } from '@/lib/featureFlags';
import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { ChevronRightIcon, FolderIcon, ResourcesIcon, SearchIcon } from '@/components/Icons';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { HealthBandChip } from '@/components/page2/StatusChip';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { ReconfirmHealthNotice } from '@/features/me/ReconfirmHealthNotice';
import { PEOPLE_PATH } from '@/features/people/peoplePath';
import { CreateWorkModals, type WorkCreateDialog } from '@/features/shell/CreateWorkModals';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useProgramsHealthSummary } from '@/hooks/useProgramsHealthSummary';
import { useProjectsHealthSummary } from '@/hooks/useProjectsHealthSummary';
import { PROGRAM_HEALTH_REASON_TEXT, type HealthBand } from '@/lib/healthBand';
import { ProjectsByStatus, ProjectsNotPinned } from './GroupedProjects';
import { PinnedSection } from './PinnedSection';
import { SHELL_V2_FLAG } from './ShellGate';
import {
  WORK_GROUPINGS,
  readWorkGrouping,
  writeWorkGrouping,
  type WorkGrouping,
} from './workGrouping';
import { ARRANGE_PARAM, useWorkModel, type WorkRow } from './workModel';
import { ProjectCutoffNotice } from '@/components/ProjectCutoffNotice';

// 44px targets everywhere (rule 5). `focus:` not `focus-visible:` on a roving item,
// because focus arrives from arrow keys, which never match :focus-visible in every engine.
const ROW =
  'flex min-h-11 flex-col justify-center rounded-md px-3 py-1 text-sm no-underline hover:bg-p1-surface-2 hover:text-p1-text-1 focus:outline-none focus:ring-2 focus:ring-p1-focus focus:ring-inset aria-[current=true]:bg-p1-brand-tint';

/**
 * Visible rows of the programs tree: every program, plus its projects unless
 * the program is collapsed. A search forces all matches visible so a hit is
 * never hidden behind a collapsed parent.
 */
export function visibleTreeRows(
  rows: ReadonlyArray<WorkRow>,
  collapsed: ReadonlySet<string>,
  searching: boolean,
): WorkRow[] {
  if (searching) return [...rows];
  return rows.filter((r) => !r.parentKey || !collapsed.has(r.parentKey));
}

/**
 * Full-page Work destination for shell v2 — the programs → projects tree, pins
 * and search from the SAME `useWorkModel` the rail's flyout reads, so the two
 * cannot disagree. Behind the `shell_v2` flag: with it off `/work` sends the
 * person to the v1 programs list.
 *
 * It also carries what the v1 rail's browse list carried: New project, New
 * program and Import a project (the v1 dialogs, shown to everyone as v1 did; the
 * server decides who may create), the way to the programs page, and, on a phone,
 * the way to People, which the five-item phone bar has no room for (rule 436).
 *
 * The tree follows the WAI-ARIA tree pattern. Each row is an `<a role="treeitem">`
 * so Enter follows it natively (a program this person cannot open is a `<div>` and Enter
 * does nothing); exactly one row is tabbable (roving tabindex). The
 * tabbable row is derived (the remembered key if still visible, else the first), and
 * DOM focus moves only inside the key handler, never in an effect, so typing in
 * the search box above cannot have focus stolen by a re-render (rule 280).
 */
export function WorkPage() {
  const v2 = useFeatureFlag(SHELL_V2_FLAG);
  if (!v2) return <Navigate to="/programs" replace />;
  return <WorkPageBody />;
}

function WorkPageBody() {
  const [q, setQ] = useState('');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [createDialog, setCreateDialog] = useState<WorkCreateDialog | null>(null);
  const phone = useBreakpoint() === 'sm';
  const { isPathOff } = useCapabilities();
  const itemRefs = useRef(new Map<string, HTMLElement>());
  const { rows, projects, loading, failed, refetch, isEmpty, cutoff } = useWorkModel(q);
  const [grouping, setGrouping] = useState<WorkGrouping>(readWorkGrouping);
  // In the address, so the rail's Arrange link works when the person is already here.
  const [params, setParams] = useSearchParams();
  const setArranging = (on: boolean) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (on) next.set(ARRANGE_PARAM, 'pins');
        else next.delete(ARRANGE_PARAM);
        return next;
      },
      { replace: true },
    );
  // Each program's and project's OWN band, side by side (ADR-1464 §5). Never count or
  // combine them here: this list is the whole workspace, and a health total over it is an
  // Enterprise read. My Work's "My projects" strip does count, because it covers only the
  // reader's own projects.
  const projectHealth = useProjectsHealthSummary();
  const programHealth = useProgramsHealthSummary();
  const bandByKey = new Map<string, HealthBand>([
    ...(projectHealth.data ?? []).map((h) => [`project:${h.id}`, h.healthBand] as const),
    ...(programHealth.data ?? []).map((h) => [`program:${h.id}`, h.healthBand] as const),
  ]);
  const reasonByKey = new Map(
    (programHealth.data ?? []).map((h) => [
      `program:${h.id}`,
      h.healthReason && PROGRAM_HEALTH_REASON_TEXT[h.healthReason],
    ]),
  );
  const healthFailed = projectHealth.error ?? programHealth.error;
  const retryHealth = () => {
    if (projectHealth.error) projectHealth.refetch();
    if (programHealth.error) programHealth.refetch();
  };
  const searching = q.trim() !== '';

  const visible = visibleTreeRows(rows.programs, collapsed, searching);
  const tabbableKey = visible.some((r) => r.key === activeKey) ? activeKey : visible[0]?.key;
  const childCount = (key: string) => rows.programs.filter((r) => r.parentKey === key).length;

  const focusRow = (key: string | undefined) => {
    if (!key) return;
    setActiveKey(key);
    itemRefs.current.get(key)?.focus();
  };
  const setOpen = (key: string, open: boolean) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (open) next.delete(key);
      else next.add(key);
      return next;
    });

  const onKeyDown = (e: KeyboardEvent, row: WorkRow) => {
    const i = visible.findIndex((r) => r.key === row.key);
    const hasKids = row.kind === 'program' && childCount(row.key) > 0;
    const expanded = hasKids && (searching || !collapsed.has(row.key));
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        focusRow(visible[Math.min(i + 1, visible.length - 1)]?.key);
        break;
      case 'ArrowUp':
        e.preventDefault();
        focusRow(visible[Math.max(i - 1, 0)]?.key);
        break;
      case 'Home':
        e.preventDefault();
        focusRow(visible[0]?.key);
        break;
      case 'End':
        e.preventDefault();
        focusRow(visible.at(-1)?.key);
        break;
      case 'ArrowRight':
        if (!hasKids) break;
        e.preventDefault();
        if (!expanded) setOpen(row.key, true);
        else focusRow(visible[i + 1]?.key);
        break;
      case 'ArrowLeft':
        if (row.parentKey) {
          e.preventDefault();
          focusRow(row.parentKey);
        } else if (expanded && !searching) {
          e.preventDefault();
          setOpen(row.key, false);
        }
        break;
    }
  };

  const sectionHead = 'px-3 pb-1 pt-4 text-xs font-medium text-p1-text-3';

  return (
    <div className="mx-auto w-full max-w-2xl px-4 py-4 md:py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold text-p1-text-1">Work</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="lg" className="min-h-11" onClick={() => setCreateDialog('project')}>
            + New project
          </Button>
          <Button
            variant="secondary"
            size="lg"
            className="min-h-11"
            onClick={() => setCreateDialog('program')}
          >
            + New program
          </Button>
          <Button
            variant="secondary"
            size="lg"
            className="min-h-11"
            aria-label="Import a project from a file"
            title="Import a project from a file"
            onClick={() => setCreateDialog('import')}
          >
            Import a project
          </Button>
        </div>
      </div>
      {/* The rail holds People from 768px up, so only a phone needs it here (rule 211). */}
      {phone && !isPathOff(PEOPLE_PATH) && (
        <section aria-labelledby="work-organization">
          <h2 id="work-organization" className={sectionHead}>
            Organization
          </h2>
          <Link to={PEOPLE_PATH} className={`${ROW} text-p1-text-1`}>
            <span className="flex items-center gap-2 font-medium">
              <ResourcesIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
              People
            </span>
            <span className="text-xs text-p1-text-2">Capacity and the resource directory</span>
          </Link>
        </section>
      )}
      <label className="mt-3 flex h-11 items-center gap-2 rounded-md border border-p1-hairline bg-p1-surface-0 px-3 text-p1-text-3 focus-within:ring-2 focus-within:ring-p1-focus">
        <SearchIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="sr-only">Find a program or project</span>
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Find a program or project"
          className="h-full min-w-0 flex-1 bg-transparent text-sm text-p1-text-1 placeholder:text-p1-text-3 focus:outline-none"
        />
      </label>
      <ProjectCutoffNotice cutoff={cutoff} searchable className="mt-1 px-3" />

      {failed ? (
        <QueryErrorState
          variant="inline"
          message="Couldn't load programs and projects."
          onRetry={refetch}
        />
      ) : loading ? (
        <LoadingSkeleton label="Loading programs and projects…" variant="rows" rows={5} />
      ) : isEmpty ? (
        <EmptyState
          icon={FolderIcon}
          title="No programs or projects yet"
          description="Programs group related projects. Create or import one above, or load a demo from the Programs page."
          action={
            <Link
              to="/programs"
              className="inline-flex h-11 items-center rounded-md px-3 text-sm text-p1-text-1 underline focus:outline-none focus:ring-2 focus:ring-p1-focus"
            >
              Go to Programs
            </Link>
          }
        />
      ) : (
        <>
          <div className="-mx-4 mt-3 md:-mx-6">
            <ReconfirmHealthNotice />
          </div>
          <PinnedSection
            rows={rows.pinned}
            searching={searching}
            arranging={params.get(ARRANGE_PARAM) === 'pins'}
            onArrangingChange={setArranging}
          />
          <label className="mt-2 flex h-11 items-center gap-2 px-3 text-xs text-p1-text-3">
            Group by
            <select
              value={grouping}
              onChange={(e) => {
                const next = e.target.value as WorkGrouping;
                setGrouping(next);
                writeWorkGrouping(next);
              }}
              className="h-11 rounded-md border border-p1-hairline bg-p1-surface-0 px-2 text-sm text-p1-text-1 focus:outline-none focus:ring-2 focus:ring-p1-focus"
            >
              {WORK_GROUPINGS.map((g) => (
                <option key={g.value} value={g.value}>
                  {g.label}
                </option>
              ))}
            </select>
          </label>
          {grouping === 'status' && <ProjectsByStatus projects={projects} q={q} />}
          {grouping === 'pinned' && <ProjectsNotPinned projects={projects} q={q} />}
          {grouping === 'program' && (
            <>
              {/* The v1 rail's "Programs" header link: the programs page holds the
                  program cards, filters and demo data. */}
              {/* Less top padding than `sectionHead`: the link's 44px box supplies it. */}
              <h2 id="work-programs" className="px-3 pt-1 text-xs font-medium text-p1-text-3">
                <Link
                  to="/programs"
                  className="inline-flex min-h-11 items-center gap-1 rounded-md text-p1-text-3 no-underline hover:text-p1-text-1 hover:underline focus:outline-none focus:ring-2 focus:ring-p1-focus"
                >
                  Programs
                  <ChevronRightIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                </Link>
              </h2>
              {healthFailed && (
                <QueryErrorState
                  variant="inline"
                  message="Couldn't load the health badges."
                  onRetry={retryHealth}
                  error={healthFailed}
                />
              )}
              {visible.length === 0 ? (
                <p className="px-3 py-2 text-sm text-p1-text-3">Nothing matches.</p>
              ) : (
                <div role="tree" aria-labelledby="work-programs">
                  {visible.map((r, idx) => {
                    const hasKids = r.kind === 'program' && childCount(r.key) > 0;
                    const item = {
                      ref: (el: HTMLElement | null) => {
                        if (el) itemRefs.current.set(r.key, el);
                        else itemRefs.current.delete(r.key);
                      },
                      role: 'treeitem',
                      'aria-level': r.parentKey ? 2 : 1,
                      'aria-setsize': visible.length,
                      'aria-posinset': idx + 1,
                      'aria-expanded': hasKids ? searching || !collapsed.has(r.key) : undefined,
                      tabIndex: r.key === tabbableKey ? 0 : -1,
                      onFocus: () => setActiveKey(r.key),
                      onKeyDown: (e: KeyboardEvent) => onKeyDown(e, r),
                      className: `${ROW} ${r.parentKey ? 'pl-8 text-p1-text-2' : 'font-medium text-p1-text-1'}`,
                      children: (
                        <>
                          <span className="flex w-full items-center gap-2">
                            <span className="min-w-0 flex-1 truncate">{r.label}</span>{' '}
                            {bandByKey.has(r.key) ? (
                              <HealthBandChip band={bandByKey.get(r.key)!} />
                            ) : (
                              // Holds the badge's place, so it is not read as "no status".
                              // A program this person cannot open will not get one.
                              r.kind === 'program' &&
                              r.to !== null &&
                              programHealth.isLoading && (
                                <span
                                  aria-hidden="true"
                                  data-testid="program-health-loading"
                                  className="h-[22px] w-20 shrink-0 rounded-full bg-p1-surface-3 motion-safe:animate-pulse"
                                />
                              )
                            )}
                          </span>
                          {reasonByKey.get(r.key) && (
                            <span className="text-xs font-normal text-p1-text-2">
                              {reasonByKey.get(r.key)}
                            </span>
                          )}
                        </>
                      ),
                    };
                    return r.to === null ? (
                      <div key={r.key} {...item} />
                    ) : (
                      <Link key={r.key} to={r.to} {...item} />
                    );
                  })}
                </div>
              )}
            </>
          )}
        </>
      )}
      <CreateWorkModals dialog={createDialog} onClose={() => setCreateDialog(null)} />
    </div>
  );
}
