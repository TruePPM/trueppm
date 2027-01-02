import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { EmptyState } from '@/components/EmptyState';
import { Button } from '@/components/Button';
import { GanttIcon, WarningIcon } from '@/components/Icons';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useScheduleStore } from '@/stores/scheduleStore';
import { fmtUtcLong } from '@/lib/formatUtcDate';
import { CanvasScheduleTimeline } from '@/features/schedule/CanvasScheduleTimeline';
import { ZoomControl } from '@/features/schedule/ZoomControl';
import { HEADER_HEIGHT } from '@/features/schedule/scheduleConstants';
import { useRowHeight } from '@/hooks/useRowHeight';
import type { GanttEngine, GanttScaleData } from '@/features/schedule/engine';
import { useProgramId } from '@/hooks/useProgramId';
import { useProgram } from '@/hooks/useProgram';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { usePendingEdges } from '@/hooks/useCrossProjectReview';
import { PendingCrossProjectReview } from '@/features/schedule/PendingCrossProjectReview';
import { SlipConflictBadge } from '@/features/slipConflicts/SlipConflictBadge';
import {
  useProgramSchedule,
  classifyProgramScheduleError,
  throttledRefetchDelayMs,
  getProgramScheduleInvalidInput,
  type ProgramScheduleExternalTask,
} from '../hooks/useProgramSchedule';
import {
  isLaneId,
  projectIdFromLaneId,
  transformProgramSchedule,
} from './transformProgramSchedule';
import {
  rememberProgramScheduleView,
  takeProgramScheduleView,
  type ProgramScheduleView,
} from './drillDownReturn';
import { ProgramScheduleExport } from './ProgramScheduleExport';
import { ProgramScheduleLegend } from './ProgramScheduleLegend';
import { ExternalTaskHoverCard } from './ExternalTaskHoverCard';
import { ProgramScheduleMobileList } from './ProgramScheduleMobileList';
import { ProgramScheduleLiveSync } from './ProgramScheduleLiveSync';

interface HoveredExternal {
  task: ProgramScheduleExternalTask;
  x: number;
  y: number;
}

/**
 * Program schedule view (issue 1118 / ADR-0120 §D6, ADR-0182).
 *
 * Renders the merged, program-true cross-project schedule in the existing canvas
 * Gantt engine, read-only: project lanes (synthetic summary rows), the
 * program-true critical path highlighted across lanes, and dashed cross-project
 * dependency arrows. All data is server-computed (render-don't-derive); the page
 * runs no CPM. Live updates come from each member project's WebSocket channel.
 */
export function ProgramSchedulePage() {
  // 28px on a mouse, 44px on a coarse pointer (#2997). The scroll spacer below
  // must be sized from the same value the canvas engine paints rows with, or
  // the last rows of a long program become unreachable.
  const rowHeight = useRowHeight();
  const programId = useProgramId();
  const navigate = useNavigate();
  const { key: locationKey } = useLocation();
  const breakpoint = useBreakpoint();
  const { data: program } = useProgram(programId);
  const { data, isLoading, error, refetch, isRefetching } = useProgramSchedule(programId);

  const zoomLevel = useScheduleStore((s) => s.zoomLevel);
  const containerRef = useRef<HTMLDivElement>(null);
  const [engine, setEngine] = useState<GanttEngine | null>(null);
  const [hovered, setHovered] = useState<HoveredExternal | null>(null);
  const mouseRef = useRef({ x: 0, y: 0 });
  const didFitRef = useRef(false);

  // Projects the caller can open: where a proposed link or a sprint slip can be theirs.
  const accessibleLanes = useMemo(() => (data?.projects ?? []).filter((p) => p.accessible), [data]);
  const accessibleIds = useMemo(() => accessibleLanes.map((p) => p.id), [accessibleLanes]);
  const pendingEdges = usePendingEdges(accessibleIds);
  const projectNames = useMemo(
    () => new Map(accessibleLanes.map((p) => [p.id, p.name])),
    [accessibleLanes],
  );

  // Engine input: synthetic lanes + cross-project links. Empty until data loads.
  const { tasks, links } = useMemo(
    () => (data ? transformProgramSchedule(data, pendingEdges) : { tasks: [], links: [] }),
    [data, pendingEdges],
  );

  // External (redacted) tasks by id, for the minimal hover card.
  const externalById = useMemo(() => {
    const map = new Map<string, ProgramScheduleExternalTask>();
    for (const task of data?.tasks ?? []) {
      if (task.is_external) map.set(task.id, task);
    }
    return map;
  }, [data]);

  // Only lanes whose socket will accept this caller (#4375): a Viewer on — or a
  // non-member of — a member project would be refused with 4003, so subscribing
  // would cost a ticket and a handshake per refused project per token refresh.
  // `!== false` on purpose: an unknown verdict subscribes; the server enforces.
  const memberProjectIds = useMemo(
    () => (data?.projects ?? []).filter((p) => p.can_subscribe_live !== false).map((p) => p.id),
    [data],
  );

  const handleEngineReady = useCallback((next: GanttEngine) => setEngine(next), []);

  // Reactive scales — keep totalCanvasWidth current as setTasks rebuilds the
  // scale (fit-to-project, live refetch). Drives the scroll spacer's width so
  // the canvas is horizontally scrollable when zoomed in (mirrors ScheduleView).
  // #2997: the pointer class changed the row pitch. React has already
  // re-rendered the outline, the overlay and the scroll spacer from the same
  // value — the canvas has not, because it paints from an imperative rAF loop
  // that only re-arms when a mutator marks it dirty, and its hit index bakes
  // each row's `rowTop` at build time. Until this fires, a tap resolves against
  // the OLD pitch while the DOM shows the new one, which opens the wrong task
  // and looks like nothing is wrong.
  useEffect(() => {
    engine?.rowMetricsChanged();
  }, [engine, rowHeight]);

  // Read-only view: nothing here saves a move, a resize or a link, so the engine
  // must not offer any of them.
  useEffect(() => {
    engine?.setBarEditing(false);
    engine?.setLinkAuthoring(false);
  }, [engine]);

  // After a 429, refetch once when the server says the window has room again
  // (#2839). Nothing else would: the query does not retry a 429, and once a
  // burst of edits ends no live event arrives to invalidate. Keyed on the error
  // object, so each throttled response schedules exactly one follow-up; refetch
  // is read through a ref so a re-render cannot restart the wait.
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;
  useEffect(() => {
    const delay = throttledRefetchDelayMs(error);
    if (delay === null) return;
    const timer = setTimeout(() => void refetchRef.current(), delay);
    return () => clearTimeout(timer);
  }, [error]);

  const [scheduleScales, setScheduleScales] = useState<GanttScaleData | null>(null);
  useEffect(() => {
    if (!engine) return;
    setScheduleScales(engine.scales);
    return engine.on('scales-change', ({ scales }) => setScheduleScales(scales));
  }, [engine]);
  const totalCanvasWidth = scheduleScales?.totalWidth ?? 0;

  // Show the minimal card when an external bar is hovered; clear otherwise.
  useEffect(() => {
    if (!engine) return;
    return engine.on('task-hover', ({ taskId }) => {
      const ext = taskId ? externalById.get(taskId) : undefined;
      setHovered(ext ? { task: ext, x: mouseRef.current.x, y: mouseRef.current.y } : null);
    });
  }, [engine, externalById]);

  // Open a bar (double-click, or Enter on its option: the engine's `task-open`) on its own
  // project's schedule, with the task drawer open via the `?task=` deep link
  // (#3896). Browser Back returns here, to the view remembered below.
  // A redacted external task is skipped (the viewer cannot open that project), and so
  // is the lane of such a project; any other lane row opens its project's schedule.
  const taskById = useMemo(() => new Map((data?.tasks ?? []).map((t) => [t.id, t])), [data]);
  const openableProjectIds = useMemo(
    () => new Set((data?.projects ?? []).filter((p) => p.accessible).map((p) => p.id)),
    [data],
  );
  useEffect(() => {
    if (!engine) return;
    const rememberView = (id: string) => {
      const container = containerRef.current;
      if (!container) return;
      const active = document.activeElement;
      const fromKeyboard = active instanceof HTMLElement && active.dataset.taskId === id;
      const [selectedTaskId = null] = engine.selectedTaskIds;
      rememberProgramScheduleView(locationKey, {
        scrollLeft: container.scrollLeft,
        scrollTop: container.scrollTop,
        pxPerDay: engine.pxPerDay,
        selectedTaskId,
        focusedTaskId: fromKeyboard ? id : null,
      });
    };
    return engine.on('task-open', ({ id }) => {
      if (isLaneId(id)) {
        const projectId = projectIdFromLaneId(id);
        if (!openableProjectIds.has(projectId)) return;
        rememberView(id);
        void navigate(`/projects/${projectId}/schedule`);
        return;
      }
      const task = taskById.get(id);
      if (!task || task.is_external) return;
      rememberView(id);
      void navigate(`/projects/${task.project_id}/schedule?task=${task.id}`);
    });
  }, [engine, taskById, openableProjectIds, navigate, locationKey]);

  /** Put the chart back the way it was when the reader opened a task from it. */
  const restoreView = useCallback((target: GanttEngine, view: ProgramScheduleView) => {
    const container = containerRef.current;
    if (!container) return;
    // The scroll spacer takes its width from the scale through React state, and a
    // container cannot scroll past a spacer that has not grown yet.
    flushSync(() => {
      if (view.pxPerDay !== null) target.setPxPerDay(view.pxPerDay);
    });
    container.scrollLeft = view.scrollLeft;
    container.scrollTop = view.scrollTop;
    if (view.selectedTaskId) target.selectTask(view.selectedTaskId);
    if (!view.focusedTaskId) return;
    // The bar's row mounts once the overlay has seen the scroll above.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        // Not if the reader has already moved on to a control of their own. The shell
        // may have parked focus on an ancestor (the main region) on navigation.
        if (!document.activeElement?.contains(container)) return;
        container
          .querySelector<HTMLElement>(
            `[role="option"][data-task-id="${CSS.escape(view.focusedTaskId ?? '')}"]`,
          )
          ?.focus({ preventScroll: true });
      });
    });
  }, []);

  // Frame the whole program once after the tasks first render — the program may
  // start far from "today", so the default viewport would show empty space.
  useEffect(() => {
    didFitRef.current = false;
  }, [programId]);
  useEffect(() => {
    if (!engine || tasks.length === 0 || didFitRef.current) return;
    const raf = requestAnimationFrame(() => {
      const remembered = takeProgramScheduleView(locationKey);
      if (remembered) restoreView(engine, remembered);
      else engine.fitToProject();
      didFitRef.current = true;
    });
    return () => cancelAnimationFrame(raf);
    // Depend on `tasks` (identity), not `tasks.length`: navigating to another
    // program with the same task count must still re-fit (didFitRef was reset on
    // the programId change). A live refetch of the SAME program also changes
    // `tasks` identity, but didFitRef is still set, so it won't re-fit (no jump).
  }, [engine, tasks, locationKey, restoreView]);

  const programName = program?.name ?? 'Program';

  // Phone: the canvas Gantt is desktop-first and is not mounted; the same header
  // and states frame a project-grouped critical-path list instead (#3480).
  const isPhone = breakpoint === 'sm';

  // A 429 on a refetch is transient (#2839): keep charting the schedule already
  // loaded instead of replacing it with an error, and say the view is not live.
  const staleOnThrottle = !!error && !!data && classifyProgramScheduleError(error) === 'throttled';

  const header = (
    <div className="shrink-0 border-b border-neutral-border px-4 py-2">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="text-[15px] font-semibold text-neutral-text-primary">
              Program Schedule
            </h1>
            {/* Make the boundary legible: this view never edits tasks or sprints
               (VoC — the read-only constraint is what makes it safe for agile
               teams; you edit on each project's own schedule). */}
            <span className="rounded-chip border border-neutral-border px-1.5 py-0.5 text-xs font-medium text-neutral-text-secondary">
              Read-only
            </span>
          </div>
          {data && data.tasks.length > 0 && (
            <p className="truncate text-[13px] text-neutral-text-secondary">
              Cross-project critical path across {data.projects.length}{' '}
              {data.projects.length === 1 ? 'project' : 'projects'}
              {data.start_date && data.finish_date && (
                <span className="text-neutral-text-disabled">
                  {' · '}
                  {fmtUtcLong(data.start_date)} – {fmtUtcLong(data.finish_date)}
                </span>
              )}
            </p>
          )}
        </div>
        {!isPhone && data && data.tasks.length > 0 && (
          <div className="flex shrink-0 items-center gap-2">
            <ProgramScheduleExport
              programName={programName}
              schedule={data}
              tasks={tasks}
              // A proposed link is not part of the schedule, so it is not exported.
              links={links.filter((link) => !link.pending)}
            />
            <ZoomControl onFit={() => engine?.fitToProject()} />
          </div>
        )}
      </div>
      {!isPhone && data && data.tasks.length > 0 && (
        <div className="mt-2">
          <ProgramScheduleLegend
            hasExternalTasks={externalById.size > 0}
            hasPendingLinks={links.some((link) => link.pending)}
          />
        </div>
      )}
      {programId && (
        <SlipConflictBadge
          scope={{ program: programId }}
          projectNames={projectNames}
          className="mt-2"
        />
      )}
      {/* Consent for proposed links, per downstream project (ADR-0120 D2/D6). */}
      {accessibleLanes.map((lane) => (
        <LanePendingReview key={lane.id} projectId={lane.id} projectName={lane.name} />
      ))}
      {/* Throttled-refetch notice (#2839). The live region is mounted permanently
          and collapses to `sr-only` when empty (web rule 429, as OfflineBanner):
          a region mounted at the same instant as its text is not reliably
          announced (#2203). Only the message is inside it, so the Refresh label
          flipping to "Refreshing…" is not re-announced. Deliberately quieter than
          the shell's tinted banners: it is page-scoped and the chart is still
          usable, only not live. */}
      <div
        className={staleOnThrottle ? 'mt-2 flex items-center gap-3' : undefined}
        data-testid="program-schedule-throttle-notice"
      >
        <p
          role="status"
          aria-live="polite"
          className={staleOnThrottle ? 'text-[13px] text-neutral-text-secondary' : 'sr-only'}
        >
          {staleOnThrottle
            ? 'Live updates are paused for a moment. Showing the last loaded schedule.'
            : null}
        </p>
        {staleOnThrottle && (
          <Button variant="secondary" onClick={() => void refetch()} disabled={isRefetching}>
            {isRefetching ? 'Refreshing…' : 'Refresh'}
          </Button>
        )}
      </div>
    </div>
  );

  let body: ReactNode;
  if (isLoading) {
    body = <LoadingSkeleton />;
  } else if (error && !staleOnThrottle) {
    body = (
      <ProgramScheduleErrorBody
        error={error}
        programId={programId}
        navigate={navigate}
        refetch={refetch}
        isRefetching={isRefetching}
      />
    );
  } else if (!data || data.tasks.length === 0) {
    body = <NoScheduleEmptyState programId={programId} navigate={navigate} />;
  } else if (isPhone) {
    body = (
      <>
        <ProgramScheduleMobileList data={data} programId={programId} />
        <ProgramScheduleLiveSync programId={programId ?? ''} projectIds={memberProjectIds} />
      </>
    );
  } else {
    body = (
      <div
        ref={containerRef}
        data-testid="program-schedule-canvas-scroll"
        className="relative min-h-0 flex-1 overflow-auto"
        onMouseMove={(e) => {
          const { clientX, clientY } = e;
          mouseRef.current = { x: clientX, y: clientY };
          // While an external bar is hovered, let its card follow the cursor —
          // the engine's `task-hover` only fires on a task-id change, not on every
          // pointer move, so without this the card would freeze at the entry point.
          // Returning the same reference when nothing is hovered skips the render.
          setHovered((h) => (h ? { ...h, x: clientX, y: clientY } : h));
        }}
        onMouseLeave={() => setHovered(null)}
      >
        {/* Scroll spacer sized to the full canvas — this is what makes the
            container scrollable so the virtualizing engine receives a scroll
            offset (without it scrollHeight === clientHeight and rows past the
            viewport are unreachable, issue 1624). Height covers every lane row;
            minWidth:'100%' fills the viewport when the timeline is narrower.
            Mirrors ScheduleView's scaffolding. */}
        <div
          style={{
            width: totalCanvasWidth > 0 ? totalCanvasWidth : '100%',
            minWidth: '100%',
            height: HEADER_HEIGHT + tasks.length * rowHeight,
            position: 'relative',
          }}
        >
          {/* Sticky viewport-sized wrapper holds the canvas layers pinned to the
              visible area while the spacer above provides the scroll range. Sized
              via the engine's --gantt-vw/vh vars (100% would resolve to the wide
              spacer and break the pinning). pointer-events:none; the interaction
              canvas re-enables them. */}
          <div
            style={{
              position: 'sticky',
              top: 0,
              left: 0,
              width: 'var(--gantt-vw, 100%)',
              height: 'var(--gantt-vh, 100%)',
              pointerEvents: 'none',
            }}
          >
            <CanvasScheduleTimeline
              tasks={tasks}
              links={links}
              zoomLevel={zoomLevel}
              containerRef={containerRef}
              readOnly
              onEngineReady={handleEngineReady}
            />
          </div>
        </div>
        {hovered && <ExternalTaskHoverCard task={hovered.task} x={hovered.x} y={hovered.y} />}
        {/* Live updates: one socket per member project → invalidate this query. */}
        <ProgramScheduleLiveSync programId={programId ?? ''} projectIds={memberProjectIds} />
      </div>
    );
  }

  return (
    <div
      role="group"
      className="flex h-full min-h-0 flex-col bg-app-canvas"
      aria-label={`${programName} schedule`}
    >
      {header}
      {body}
    </div>
  );
}

/** The project schedule's own review banner, under the caller's role on that project. */
function LanePendingReview({ projectId, projectName }: { projectId: string; projectName: string }) {
  const { role } = useCurrentUserRole(projectId);
  return (
    <PendingCrossProjectReview projectId={projectId} currentRole={role} projectName={projectName} />
  );
}

/** Inline pulse skeleton — no generic page Skeleton exists; mirrors the program
 *  pages' `animate-pulse` idiom (e.g. KpiSkeleton). */
function LoadingSkeleton() {
  return (
    <div
      role="status"
      className="flex-1 space-y-3 p-4"
      aria-busy="true"
      aria-label="Loading program schedule"
    >
      {[0, 1, 2].map((lane) => (
        <div key={lane} className="space-y-2">
          <div className="h-4 w-40 motion-safe:animate-pulse rounded-chip bg-neutral-surface-raised" />
          {[0, 1].map((row) => (
            <div
              key={row}
              className="ml-4 h-3 motion-safe:animate-pulse rounded-chip bg-neutral-surface-raised"
              style={{ width: `${40 + ((lane + row) % 3) * 18}%` }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * The failure states of the program schedule, each routed to the one action
 * that could resolve it.
 *
 * Only the unclassified fallback offers Retry. The others cannot succeed on a
 * retry — a too-large program, invalid task data, and a permission denial all
 * need something changed first — so offering one would just teach the user that
 * the button does nothing.
 */
function ProgramScheduleErrorBody({
  error,
  programId,
  navigate,
  refetch,
  isRefetching,
}: {
  error: unknown;
  programId: string | undefined;
  navigate: ReturnType<typeof useNavigate>;
  refetch: () => unknown;
  isRefetching: boolean;
}) {
  const kind = classifyProgramScheduleError(error);

  if (kind === 'not-computed') {
    return <NoScheduleEmptyState programId={programId} navigate={navigate} />;
  }

  if (kind === 'too-large') {
    return (
      <EmptyState
        className="h-full"
        icon={WarningIcon}
        title="This program is too large to chart live"
        description="This program has more tasks than the live program schedule can compute on demand. Open an individual project's schedule to view its critical path."
        action={
          <Button
            variant="secondary"
            onClick={() => void navigate(`/programs/${programId}/projects`)}
          >
            Go to Projects
          </Button>
        }
      />
    );
  }

  if (kind === 'invalid-input') {
    return <InvalidInputEmptyState error={error} programId={programId} navigate={navigate} />;
  }

  if (kind === 'throttled') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6">
        <p role="alert" className="text-sm text-neutral-text-secondary">
          The program schedule is being refreshed too often. Try again in a moment.
        </p>
        <Button variant="secondary" onClick={() => void refetch()} disabled={isRefetching}>
          {isRefetching ? 'Retrying…' : 'Retry'}
        </Button>
      </div>
    );
  }

  if (kind === 'forbidden') {
    return (
      <div className="flex h-full items-center justify-center px-6">
        <p role="alert" className="text-sm text-semantic-critical">
          You don&apos;t have access to this program&apos;s schedule.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6">
      <p role="alert" className="text-sm text-semantic-critical">
        Couldn&apos;t load the program schedule.
      </p>
      <Button variant="secondary" onClick={() => void refetch()} disabled={isRefetching}>
        {isRefetching ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  );
}

/**
 * One member project has a task the CPM engine can't compute (#1981).
 *
 * Names the offending project and routes the user there — a retry can never
 * succeed until the underlying data is fixed, so there is no Retry button. When
 * the server did not identify the project, fall back to the projects list.
 */
function InvalidInputEmptyState({
  error,
  programId,
  navigate,
}: {
  error: unknown;
  programId: string | undefined;
  navigate: ReturnType<typeof useNavigate>;
}) {
  const invalid = getProgramScheduleInvalidInput(error);
  const projectName = invalid?.project?.name;
  const invalidProjectId = invalid?.project?.id;

  return (
    <EmptyState
      className="h-full"
      icon={WarningIcon}
      title="A project's task data can't be scheduled"
      description={
        projectName
          ? `A task in “${projectName}” has an invalid estimate or dependency, so the program schedule can't be computed. Open that project's schedule to fix it.`
          : "A task in one of this program's projects has an invalid estimate or dependency, so the program schedule can't be computed. Open the project's schedule to fix it."
      }
      action={
        invalidProjectId ? (
          <Button
            variant="secondary"
            onClick={() => void navigate(`/projects/${invalidProjectId}/schedule`)}
          >
            Open {projectName ?? 'project'} schedule
          </Button>
        ) : (
          <Button
            variant="secondary"
            onClick={() => void navigate(`/programs/${programId}/projects`)}
          >
            Go to Projects
          </Button>
        )
      }
    />
  );
}

function NoScheduleEmptyState({
  programId,
  navigate,
}: {
  programId: string | undefined;
  navigate: ReturnType<typeof useNavigate>;
}) {
  return (
    <EmptyState
      className="h-full"
      icon={GanttIcon}
      title="No program schedule yet"
      description="Once a member project's schedule has been calculated, this program's cross-project critical path appears here."
      action={
        <Button
          variant="secondary"
          onClick={() => void navigate(`/programs/${programId}/projects`)}
        >
          Go to Projects
        </Button>
      }
    />
  );
}
