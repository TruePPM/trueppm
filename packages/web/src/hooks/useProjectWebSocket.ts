/**
 * Connects to the project WebSocket channel and dispatches incoming events.
 *
 * Events handled:
 *   task_run_started  → taskRunStore.addRun(); for scheduling tasks also setRecalculating(true)
 *   task_run_progress → taskRunStore.updateProgress()
 *   task_run_completed → taskRunStore.completeRun(); for scheduling tasks also setCpmComplete()
 *   task_run_failed   → taskRunStore.failRun(); for scheduling tasks also setCpmError() + re-read the
 *                       project so its persisted `schedule_failed_at` drives the stale banner (#4831)
 *   task_run_cancelled → taskRunStore.cancelRun()
 *   cpm_complete      → schedulerStore.setCpmComplete() + shellStats (compat broadcast; tasks cache owned by task_dates_updated,
 *                       except `dates_changed: true` on the data-date arming run, which invalidates tasks);
 *                       invalidate dependencies when a cached link carries another project's dates
 *   task_dates_updated → splice per-task CPM date deltas (and a split delta's compact float_tasks) into the tasks cache; truncated payload → invalidate (ADR-0091)
 *                        and record the moved count for the reforecast panel (#3158)
 *   cpm_error         → schedulerStore.setCpmError(), setRecalculating(false), re-read the project (#4831)
 *   project_calendar_changed → invalidate project (scheduling_calendar) + calendars
 *   task_created / task_deleted / task_restored → invalidate tasks; delete and restore also
 *                  invalidate poker + sprint-backlog (the server hides a round on a deleted task)
 *   task_updated → unless self-echo (actor_id === current user) or a duplicate/replayed
 *                  version (ADR-0152, #327): a plain field edit on a cached row reads that one
 *                  task back (GET /tasks/{id}/, coalesced) and splices it in (#2341); a status/progress/duration
 *                  edit also reads the cached ancestor summaries back, and a status change their
 *                  dependency successors (#4950); an owners/assignee edit, and a status change
 *                  that closes or reopens a task, also read the other loaded rows that can
 *                  move back in `?id__in=` batches; structural fields / no
 *                  changed_fields / uncached row / failed read → invalidate tasks
 *   tasks_reordered / tasks_bulk_mutated → invalidate tasks (bulk also poker + sprint-backlog)
 *   tasks_restructured → invalidate tasks + dependencies (ungroup drops edges, undo restores them)
 *                  + poker + sprint-backlog
 *   dependency_created / dependency_updated / dependency_deleted → invalidate dependencies,
 *                     splice the successor row (#4950); invalidate tasks if it cannot be resolved
 *   dependency_accepted / dependency_rejected / dependency_bulk_created
 *                     (also the 0.4 alias dependencies_bulk_created, removed in 0.6, #5096)
 *                     → invalidate dependencies + tasks (a bulk_created batch within the splice
 *                     burst cap splices the successor rows instead, #4950)
 *   baseline_created / baseline_activated / baseline_deleted / baseline_updated (rename) → invalidate baselines + tasks
 *   changeset_updated → invalidate changeset + baseline decisions + baselines + tasks
 *                  (counts only, ADR-1477; a peer's Take v2 moves the active baseline)
 *   risk_created / risk_updated / risk_deleted → invalidate risks
 *   project_created / project_updated / project_deleted / project_hard_deleted /
 *     project_archived / project_unarchived / project_transferred
 *                     → invalidate project + projects + shellStats (the shell health
 *                       chip prints the server band, which reads Project.health, #3501)
 *                       + project-cost (budget is an input to cost variance, #5103)
 *   comment_created → invalidate riskComments (risk comments only — task comments use task_comment_*)
 *   task_comment_created / task_comment_updated / task_comment_deleted / task_comment_reaction_added / task_comment_reaction_removed / task_comment_ack_changed → invalidate task-comments[taskId]
 *   task_attachment_created / task_attachment_deleted → invalidate task-attachments[taskId]
 *   task_note_created / task_note_updated / task_note_deleted / task_note_pinned → invalidate task-notes[taskId] immediately + tasks via the burst debounce (latest_note_at freshness chip)
 *   task_relation_created / task_relation_updated / task_relation_deleted → invalidate every
 *                  mounted task-relations query (payload is relation-id-only, no task id, #2068/#3774)
 *   sprint_created / sprint_updated / sprint_deleted / sprint_activated / sprint_cancelled / sprint_closed → invalidate sprints
 *   milestone_rollup_updated → invalidate sprints + read back the milestone row and its
 *                  ancestor summaries (#4950); invalidate tasks if it is not cached
 *   sprint_close_failed → invalidate sprints + ['sprint', id, 'close-request'] (a queued close was
 *                  abandoned and the sprint stays open); invalidate-only, never renders on receipt
 *                  because the event is replayed on reconnect (#2992)
 *   sprint_retro_updated → invalidate ['sprint', id, 'retro'] (notes/action-item upsert or visibility toggle, issue 1359)
 *   velocity_suggestion_accepted / velocity_suggestion_dismissed → invalidate velocity-suggestions
 *                  (every task-scoped + pending-list query) + sprint-backlog (#2845, #3772)
 *   signal_privacy_changed / signal_ceiling_proposal_changed → invalidate signal-privacy + ceiling-proposals
 *   signal_ceiling_vote_cast → invalidate ceiling-proposals + signal-privacy (tally lives in both, #3771)
 *   decision_policy_changed → invalidate decisions-policy (ADR-0167, #4283, #5098; also the 0.4
 *                  alias decisions_policy_changed, removed in 0.6, #5096 — keeps a Member+
 *                  peer's OversightConsentControl in sync with another admin's toggle; an
 *                  oversight reader, below Member, is never connected to this socket in the
 *                  first place and sees the change on their next load, see the handler below)
 *   retro_item_created / retro_item_updated / retro_item_deleted / retro_item_moved → invalidate retro-board (ADR-0117)
 *   slip_conflict_acknowledged / slip_conflicts_updated → invalidate slip-conflicts (ADR-0120 D4, issue 1359)
 *   assignment_created / assignment_updated / assignment_deleted / roster_changed → invalidate resource pool + project-overview + project-cost;
 *                     an assignment_* splices its task and the other loaded rows (#4950), else tasks
 *   member_added / member_role_changed / member_removed → invalidate members
 *   team_member_changed → invalidate team-members[teamId] (facet/role reassign, ADR-0078)
 *   board_config_updated → invalidate boardConfig
 *   board_view_created / board_view_updated / board_view_deleted → invalidate the saved-view list
 *   guardrail_policy_updated → invalidate guardrail-policy (#3773 — a second Owner/Admin
 *                  with Project Settings → Guardrails open concurrently sees the change
 *                  live; payload is signal-only, so this always refetches)
 *   project_created / project_updated / project_deleted → invalidate project + projects + project-views
 *   phases_reordered / queue_reordered → invalidate tasks
 *   board activity feed → the card-sync events above (task_created / task_updated /
 *     task_deleted, sprint_scope_changed, task_comment_created) also invalidate
 *     ['board-activity', projectId] so the activity panel refetches its head page live,
 *     through the already role-gated read API — no new WS event (ADR-0160 Amendment B1, issue 1264)
 *
 * The event-type → handler wiring is a lookup table (`on(...)` registrations),
 * so `handleMessage` is a flat parse → seq-gate → dispatch rather than a ~50-branch
 * else-if chain (#2081). The registrations are grouped into small module-level
 * `register*Handlers(on, deps)` functions — each closes over nothing, taking the
 * queryClient / refs / store setters it needs through the `deps` bag — so the
 * connection effect stays a lifecycle-only closure instead of a 130+-complexity
 * wall of inline handlers (#2081). Grouped event types (the dependency_*, sprint_*,
 * … families that share one invalidation) register the same handler under every
 * member key.
 *
 * Reconnects with exponential backoff (1s → 2s → 4s → … up to 30s).
 * Stops reconnecting when `projectId` is null/undefined or the token is absent.
 * Never dials when `options.liveUpdates` is `false` (the project's
 * `can_subscribe_live`), and stops for good on a 4003 refusal — both leave the
 * store in `refused`, not `stale` (#4375).
 */
import { announceForecast } from '@/features/taskDelete/forecastSignal';
import { useEffect, useRef, type MutableRefObject } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/authStore';
import { usePresenceStore } from '@/stores/presenceStore';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { useTaskRunStore } from '@/stores/taskRunStore';
import { useReconcileStore } from '@/stores/reconcileStore';
import {
  unitemizedRunCount,
  type ReconcileObservation,
} from '@/features/schedule/reconcile/reconcileState';
import {
  useWsConnectionStore,
  WS_CLOSE_FORBIDDEN,
  WS_CLOSE_UNAUTHENTICATED,
} from '@/stores/wsConnectionStore';
import {
  applyTaskDatesDelta,
  applyTaskFloatDelta,
  parseTaskFloatDeltaRows,
  type TaskDatesDelta,
  holdsOtherProjectDates,
} from '@/hooks/useScheduleTasks';
import { needsBaselineVarianceRefetch } from '@/lib/baselineFinishVariance';
import { fetchWsTicket } from '@/api/wsTicket';
import {
  createTaskRowSplicer,
  isRollupChange,
  isLoadChange,
  TASK_SPLICE_MAX_BURST,
  isSpliceableChange,
  type TaskRowSplicer,
} from '@/hooks/taskRowSplice';
import { fullJitterDelay } from '@/lib/reconnectBackoff';
import { SeqGate } from '@/hooks/wsSeqGate';
import { toast } from '@/components/Toast/toast';
import type { Task, TaskLink } from '@/types';
import type { CpmError } from '@/stores/schedulerStore';
import { boardSavedViewsKey } from '@/hooks/boardSavedViewsKey';
import { invalidateMyWork } from '@/hooks/myWorkQueryKeys';
import {
  invalidateCommitmentHealth,
  invalidateGettingStarted,
  invalidateProgramHealth,
} from '@/lib/gettingStartedCache';
import { isSameUser } from '@/lib/userId';
import {
  addHandler,
  dispatchHandlers,
  type Unsubscribe,
  type WsHandler,
  type WsHandlerTable,
} from './wsHandlerRegistry';
import { invalidateCost } from '../lib/invalidateCost';
import { invalidateForecast } from '../lib/invalidateForecast';

interface WsEnvelope {
  event_type: string;
  payload: Record<string, unknown>;
  // ADR-0236 (#321), ADR-1285 (#4386): per-project, dense, commit-ordered replay
  // sequence for a persisted event; null for an ephemeral one (presence / task-run
  // progress) and absent on legacy servers.
  seq?: number | null;
  // True on a frame streamed from the reconnect replay buffer (informational).
  replayed?: boolean;
}

const WS_BASE = (() => {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}`;
})();

const MAX_BACKOFF_MS = 30_000;

/**
 * Throttle window (with a trailing flush) for coalescing a burst of Gantt-data
 * invalidations (`tasks`, `dependencies`). A sync batch broadcasts one mutation
 * event per row, and each event would otherwise trigger an independent multi-page
 * refetch of the tasks/dependencies queries. The first event in a burst arms a
 * timer that is never reset, so the flush fires this long after the FIRST event
 * and a new window then opens: a long burst flushes about every 300 ms (a ~3.3 Hz
 * throttle), not once after it ends. That is the intended shape — a debounce would
 * starve the view for the whole of a continuous burst.
 */
const TASKS_INVALIDATE_DEBOUNCE_MS = 300;

// Coalescable query keys — the burst-prone invalidations routed through
// scheduleInvalidate (see the hook's effect) rather than fired immediately.
type InvalidateKey =
  | 'tasks'
  | 'dependencies'
  | 'board-activity'
  | 'standup'
  | 'project-overview'
  | 'project-cost'
  | 'project-attention'
  | 'project-my-tasks'
  | 'cp-tasks'
  | 'monte-carlo-latest'
  | 'project-resource-pool'
  | 'sprints'
  | 'project-phases'
  | 'poker'
  | 'sprint-backlog'
  // Both project forecast reads, ['project', id, 'forecast' | 'sprint-forecast'].
  | 'project-forecasts'
  // The opt-in view-tab badges, ['shellStats', id, 'viewBadges'] (#1465).
  | 'viewBadges';
// What the sprint planning card reads. The server hides a poker round while its task is
// deleted, so every event that can carry a task delete or restore refreshes both: the
// rounds, and the candidates the card offers next.
const POKER_CARD_KEYS = ['poker', 'sprint-backlog'] as const;
// Whole-project multi-page loads: invalidating one mid-flight stacks overlapping fetches.
const SLOW_LOAD_KEYS: ReadonlySet<InvalidateKey> = new Set(['tasks', 'dependencies']);
type ScheduleInvalidateFn = (...keys: InvalidateKey[]) => void;

/**
 * The Overview page's server-computed rollups (#2912).
 *
 * The KPI cards, health chip, blocked-task rollup and critical-path panel were
 * invalidated by **no** WebSocket event. With `staleTime: 60_000` and
 * `refetchOnWindowFocus: false` (`lib/queryClient.ts`), they sat stale after a
 * collaborator's edit or a completed CPM run until the route remounted — and a stale
 * critical path looks exactly like a current one, so the user has no way to tell.
 *
 * Every member is `[key, projectId]`-shaped, which is what lets them ride the existing
 * coalescing helper: a burst of task edits collapses into one refetch per key rather
 * than one per event.
 *
 * `monte-carlo-latest` — the fifth key named in #2912 — was deliberately **excluded**
 * here, on the grounds that it serves the cached result of the most recent simulation
 * and "invalidating it on a task edit would re-fetch the identical row". **#3140 made
 * that false**: the payload now carries a per-response staleness discriminant
 * (`forecast_staleness`, derived from the project's live sync version and last recalc),
 * so after a task edit the row is genuinely different — and the forecast bar gates its
 * Rerun *action* on that field, which makes refetching it the difference between the
 * user having the recompute affordance and not. So it is in the list now.
 *
 * The **other half** of #2912's note still stands and is not solved by this: propagating
 * a *collaborator's completed simulation* needs a server-side event that still does not
 * exist. This change refreshes the staleness verdict, not the forecast itself. Do not
 * read the key's presence here as that backend work being done.
 */
const OVERVIEW_KEYS = [
  'project-overview',
  'project-cost',
  'project-attention',
  'project-my-tasks',
  'cp-tasks',
  'monte-carlo-latest',
  // The tab badges move with the same writes (overdue critical work, WIP, sprint trend).
  'viewBadges',
] as const satisfies readonly InvalidateKey[];

// A single dispatched-event handler. `on(...)` appends these to one or more
// event_type keys (additive, #3050); `dispatch` runs every handler for the type.
type OnFn = (types: string | readonly string[], handler: WsHandler) => Unsubscribe;

// Store slices whose setters the handlers dispatch into. Deriving the setter
// types from the live store state keeps them exact without hand-typing (and
// with no `any`): a store signature change surfaces here at compile time.
type SchedulerStoreState = ReturnType<typeof useSchedulerStore.getState>;
type TaskRunStoreState = ReturnType<typeof useTaskRunStore.getState>;
type PresenceStoreState = ReturnType<typeof usePresenceStore.getState>;

/**
 * Everything an event handler needs, threaded explicitly so the `register*`
 * functions can live at module scope (out of the connection effect) and close
 * over nothing but their arguments. `queryClient` and the store setters are
 * stable across the effect's lifetime; the refs give handlers the current
 * project id / seq cursor / seen-versions map without recapturing them.
 */
interface WsHandlerDeps {
  queryClient: QueryClient;
  projectIdRef: MutableRefObject<string | null | undefined>;
  seenTaskVersionsRef: MutableRefObject<Map<string, number>>;
  lastSeqRef: MutableRefObject<number>;
  scheduleInvalidate: ScheduleInvalidateFn;
  /** Single-row read-back for a remote task_updated (#2341). */
  taskRowSplicer: TaskRowSplicer;
  /** Bounded re-read of `schedule_failed_at` after a recalculation frame (#4831). */
  refreshScheduleFailedMarker: (outcome: ScheduleOutcome) => void;
  setRecalculating: SchedulerStoreState['setRecalculating'];
  setCpmError: SchedulerStoreState['setCpmError'];
  setCpmComplete: SchedulerStoreState['setCpmComplete'];
  addRun: TaskRunStoreState['addRun'];
  updateProgress: TaskRunStoreState['updateProgress'];
  completeRun: TaskRunStoreState['completeRun'];
  failRun: TaskRunStoreState['failRun'];
  cancelRun: TaskRunStoreState['cancelRun'];
  addPresenceUser: PresenceStoreState['addUser'];
  removePresenceUser: PresenceStoreState['removeUser'];
}

// Project-scoped refetch shared by resync_required and the seq-gap signal (#2848).
function invalidateProjectCaches(
  queryClient: QueryClient,
  projectIdRef: MutableRefObject<string | null | undefined>,
): void {
  // Frames were lost, so date moves inside the gap reach the Schedule through the
  // full re-read with nothing to itemize them. Mark it so the snapshot path states
  // that once instead of saying nothing (#4949).
  useReconcileStore.getState().expectReload();
  void queryClient.invalidateQueries({
    predicate: (q) => q.queryKey.includes(projectIdRef.current),
  });
  // ['sprint', sprintId, 'burndown'] carries no project id, so the predicate
  // above misses it; without this a 5-minute-cached burndown survives a resync.
  void queryClient.invalidateQueries({
    predicate: (q) => q.queryKey[0] === 'sprint' && q.queryKey[2] === 'burndown',
  });
  // Poker rounds are keyed by sprint, so the first predicate misses them too.
  void queryClient.invalidateQueries({ queryKey: ['poker'] });
  void queryClient.invalidateQueries({ queryKey: ['projects'] });
  // A lost lifecycle frame changes which projects feed a program's band.
  invalidateProgramHealth(queryClient);
}

type ScheduleOutcome = 'failed' | 'succeeded';

/**
 * Delays before each follow-up re-read of the marker, after the immediate one.
 * Bounded on purpose: the server writes the column a few milliseconds after the
 * frame, so the first follow-up almost always settles it, and a server that never
 * writes it must not cost the client an endless poll.
 */
export const SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS: readonly number[] = [500, 1000, 2000];

interface ScheduleMarkerRefresher {
  refresh: (outcome: ScheduleOutcome) => void;
  dispose: () => void;
}

function readScheduleFailedAt(queryClient: QueryClient, projectId: string): string | null {
  const cached = queryClient.getQueryData<{ schedule_failed_at?: string | null }>([
    'project',
    projectId,
  ]);
  return cached?.schedule_failed_at ?? null;
}

/**
 * Re-read the project detail so `schedule_failed_at` (#4831, #5186) agrees with
 * what the socket just said. The column is the persisted fact every later visitor
 * sees; the live `task_run_failed` / `cpm_error` frames only reach clients
 * connected at that moment. On a failure the marker is re-read unconditionally.
 * On a success it is re-read only when the cached detail still shows it set, so
 * the ordinary recalculation does not cost every client a detail fetch.
 *
 * The server sends the frame BEFORE it writes the column (the success UPDATE runs
 * after the tracker closes; on a failure the dead-letter and the marker write run
 * after `task_run_failed`), so one re-read can come back with the old value and
 * leave the banner missing or stale until a reload. The refresher therefore keeps
 * re-reading, on a short backoff and a hard cap, while the fetched marker and the
 * frame disagree: a failure wants a marker newer than the one cached when the
 * frame arrived (the server stamps a fresh time on every failure), a success wants
 * it cleared. A later frame supersedes a pending follow-up, and `dispose` (unmount
 * or project change) cancels it. The refresher lives outside the socket effect, so
 * a token refresh, which re-dials the socket, does not cancel a follow-up for a
 * frame that will never be replayed.
 *
 * Only the detail and the failure-reason query are re-read, not the whole
 * `['project', id]` prefix: nothing else under it (velocity, forecast, sprint
 * health, retro) reads the marker.
 */
function createScheduleMarkerRefresher(
  queryClient: QueryClient,
  getProjectId: () => string | null | undefined,
): ScheduleMarkerRefresher {
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Bumped by every new frame and by dispose; a re-read that resolves under an
  // older generation is abandoned rather than scheduling another one.
  let generation = 0;
  // Re-reads issued and not yet resolved, across generations. A superseded one
  // still writes its result into the cache when it lands, so a success frame
  // that arrives while any is outstanding cannot trust the cached null.
  let inFlight = 0;

  const cancel = () => {
    generation += 1;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const reread = (projectId: string) =>
    queryClient.invalidateQueries({
      predicate: (q) =>
        q.queryKey[0] === 'project' &&
        q.queryKey[1] === projectId &&
        (q.queryKey.length === 2 || q.queryKey[2] === 'latest-failed-recalculation'),
    });

  const refresh = (outcome: ScheduleOutcome) => {
    const projectId = getProjectId();
    if (!projectId) return;
    const before = readScheduleFailedAt(queryClient, projectId);
    // A success with the marker already clear costs nothing, unless an earlier
    // failure's follow-up is still pending or in flight: that loop could yet land
    // the earlier failure's marker after this success's clear, so this frame
    // supersedes it and re-reads until the marker is clear.
    const pending = timer !== null || inFlight > 0;
    if (outcome === 'succeeded' && before === null && !pending) return;
    cancel();
    const gen = generation;
    const agrees = () => {
      const now = readScheduleFailedAt(queryClient, projectId);
      return outcome === 'failed' ? now !== null && now !== before : now === null;
    };
    const attempt = (followUp: number) => {
      // A failed re-read still counts: the next follow-up retries it.
      inFlight += 1;
      void reread(projectId)
        .catch(() => undefined)
        .then(() => {
          inFlight -= 1;
          if (gen !== generation || getProjectId() !== projectId) return;
          if (agrees()) return;
          const delay = SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS[followUp];
          if (delay === undefined) return;
          timer = setTimeout(() => {
            timer = null;
            attempt(followUp + 1);
          }, delay);
        });
    };
    attempt(0);
  };

  return { refresh, dispose: cancel };
}

// --- ADR-0236 (#321): server could not replay the full gap ---
function registerReplayHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef, lastSeqRef } = deps;
  // The requested ?since= aged out of the retention window (or the client was
  // further behind than the replay cap). Refetch the project-scoped caches and
  // baseline the cursor to the buffer head so the next reconnect doesn't
  // re-request the purged gap. resync_required carries seq: null, so the seq
  // gate in handleMessage never drops it.
  on('resync_required', (payload) => {
    const latest = (payload as { latest_seq?: unknown }).latest_seq;
    invalidateProjectCaches(queryClient, projectIdRef);
    if (typeof latest === 'number') lastSeqRef.current = latest;
  });
}

// --- Task run progress events ---
function registerTaskRunHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const {
    queryClient,
    projectIdRef,
    refreshScheduleFailedMarker,
    setRecalculating,
    setCpmError,
    setCpmComplete,
    addRun,
    updateProgress,
    completeRun,
    failRun,
    cancelRun,
  } = deps;

  on('task_run_started', (payload) => {
    const taskRunId = payload.task_run_id as string;
    const taskName = payload.task_name as string;
    const pid = (payload.project_id as string | null) ?? null;
    addRun({ taskRunId, taskName, projectId: pid, pct: 0, msg: '', status: 'running' });
    // Scheduling integration: signal CPM is running.
    if (taskName === 'scheduling.recalculate') {
      setRecalculating(true);
    }
  });
  on('task_run_progress', (payload) => {
    const taskRunId = payload.task_run_id as string;
    const pct = typeof payload.pct === 'number' ? payload.pct : 0;
    const msg = typeof payload.msg === 'string' ? payload.msg : '';
    updateProgress(taskRunId, pct, msg);
  });
  on('task_run_completed', (payload) => {
    const taskRunId = payload.task_run_id as string;
    const resultSummary = (payload.result_summary as Record<string, unknown> | null) ?? null;
    // Capture the run's identity before completeRun mutates the store.
    const completedName = useTaskRunStore.getState().runs[taskRunId]?.taskName;
    const wasScheduling = completedName === 'scheduling.recalculate';
    completeRun(taskRunId, resultSummary);
    // An async import writes its rows only now, after the 202 the client already
    // handled, so this is when the getting-started checklist's facts can have moved.
    // A run this socket never saw start has no name (it connected mid-import, e.g.
    // after navigating to a project made from a file), so treat it as possibly one.
    if (completedName === undefined || completedName.startsWith('import.')) {
      invalidateGettingStarted(queryClient);
    }
    // A forecast this client did not ask for (the one a new project is owed, or a
    // teammate's run) has no mutation here to refresh what shows it. The event names its
    // task too, for a run that began before this socket connected: the first forecast of
    // a new project is queued while the client is still navigating to it.
    if ((completedName ?? payload.task_name) === 'scheduling.monte_carlo') {
      invalidateForecast(queryClient, projectIdRef.current);
    }
    // cpm_complete is still also broadcast for compatibility; this handles the task_run path.
    if (wasScheduling) {
      // With or without a finish date in the summary. A recalc can complete without
      // one (a project with no schedulable tasks, or a run that escalates to the
      // program) and then no compat cpm_complete follows, so skipping it here left
      // the "Recalculating…" badge spinning forever (#1976).
      setCpmComplete();
      staleDrivingChains(queryClient, projectIdRef.current);
      // Task-date freshness is owned by the task_dates_updated delta event
      // (ADR-0091) — we no longer invalidate the tasks query here. We still
      // refresh the project-finish pill and the shell health stats.
      void queryClient.invalidateQueries({ queryKey: ['shellStats', projectIdRef.current] });
      // A success clears the persisted stale marker; take the cleared value.
      refreshScheduleFailedMarker('succeeded');
    }
  });
  on('task_run_failed', (payload) => {
    const taskRunId = payload.task_run_id as string;
    const errorDetail = typeof payload.error_detail === 'string' ? payload.error_detail : '';
    // Capture the run's identity before failRun mutates the store.
    const taskName = useTaskRunStore.getState().runs[taskRunId]?.taskName;
    failRun(taskRunId, errorDetail);
    // Scheduling integration: if this was the CPM task, set error state.
    if (taskName === 'scheduling.recalculate') {
      setCpmError({ error: 'internal_error', cycle: [] } as CpmError);
      // The generic frame is all a live client gets; the persisted marker is what
      // the Schedule's stale banner reads, so re-read it to agree (#4831).
      refreshScheduleFailedMarker('failed');
    } else if (taskName?.startsWith('import.')) {
      // An async import (MS Project / Jira) that fails is otherwise invisible on
      // the Schedule that launched it: `task_run_failed` only updates the run
      // store, and the sole trace is a "Failed" chip in the Overview's import
      // provenance section — which the user has no reason to open. Without this
      // they wait on the Schedule for tasks that never arrive (#2151). Toast so
      // the failure surfaces on whatever project surface they are looking at.
      toast.error('Import failed — see recent imports on the project Overview.');
    }
  });
  on('task_run_cancelled', (payload) => {
    const taskRunId = payload.task_run_id as string;
    cancelRun(taskRunId);
  });
}

// --- Presence + CPM lifecycle events ---
function registerPresenceAndCpmHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const {
    queryClient,
    projectIdRef,
    scheduleInvalidate,
    refreshScheduleFailedMarker,
    setRecalculating,
    setCpmError,
    setCpmComplete,
    addPresenceUser,
    removePresenceUser,
  } = deps;

  // --- Presence events ---
  // Read once: this table belongs to one socket, and a late frame from it must not
  // be filed under the project the person has moved to.
  const socketProjectId = projectIdRef.current;
  on('presence_join', (payload) => {
    const userId = payload.user_id as string;
    const displayName = (payload.display_name as string | undefined) ?? userId;
    if (!socketProjectId) return;
    addPresenceUser(socketProjectId, { user_id: userId, display_name: displayName });
  });
  on('presence_leave', (payload) => {
    if (socketProjectId) removePresenceUser(socketProjectId, payload.user_id as string);
  });

  // --- CPM error (timeout / hard failure) ---
  on('cpm_error', (payload) => {
    setCpmError({
      error: (payload.error as string | undefined) ?? 'timeout',
      cycle: [],
    } as CpmError);
    setRecalculating(false);
    refreshScheduleFailedMarker('failed');
  });

  // --- Legacy CPM compat broadcast ---
  on('cpm_complete', (payload) => {
    // Not redundant with task_run_completed: a program pass sends every member
    // project this event, and a client that connected mid-run knows no run name.
    setCpmComplete();
    staleDrivingChains(queryClient, projectIdRef.current);
    if (projectIdRef.current) {
      announceForecast(
        projectIdRef.current,
        typeof payload.project_finish === 'string' ? payload.project_finish : null,
      );
    }
    refreshScheduleFailedMarker('succeeded');
    // A run that moves no dates sends no task_dates_updated, but can still change the
    // forecasts the header names.
    scheduleInvalidate('project-forecasts');
    // The tasks cache is maintained by task_dates_updated (ADR-0091); the
    // coarse compat event no longer invalidates it. Pill + stats only.
    void queryClient.invalidateQueries({ queryKey: ['shellStats', projectIdRef.current] });
    // #4659: the one exception. The data-date arming run (ADR-0752 §7) moves task
    // dates but withholds the per-task task_dates_updated delta, and the fallback
    // poll only runs while the socket is down — so without this a live peer's
    // Gantt keeps the pre-correction dates and may commit a drag against them.
    // The flag names no task; the re-read goes through REST.
    if (payload.dates_changed === true) scheduleInvalidate('tasks');
    // A link from another project carries that task's dates, which the drag preview
    // holds its successor at. This is the only event that reaches this project when
    // the other one moves: a program pass sends it to every member, and
    // task_dates_updated only to a member with a moved row of its own.
    const links = queryClient.getQueryData<TaskLink[]>(['dependencies', projectIdRef.current]);
    if (holdsOtherProjectDates(links)) scheduleInvalidate('dependencies');
  });

  // --- Working-time calendar changed (#4170; the event is #2845's) ---
  on('project_calendar_changed', (payload) => {
    // Fired for every project whose EFFECTIVE calendar changed — a Calendar row
    // edit, a holiday added or removed, or an upstream program/workspace
    // reassignment, by anyone. The project detail carries `scheduling_calendar`,
    // which the Schedule's drag preview steps on, so a stale copy would preview on
    // last week's holidays until the 60 s staleTime ran out. The calendar
    // settings caches (library, applied set, preview, detail) all key under
    // ['calendars']. Dates themselves arrive separately via task_dates_updated.
    void queryClient.invalidateQueries({ queryKey: ['project', projectIdRef.current] });
    void queryClient.invalidateQueries({ queryKey: ['calendars'] });
    // #3245: a shared-calendar edit moves finish dates on projects whose own
    // members did nothing, so name who did it rather than let dates move by
    // themselves. Skipped for the editor's own echo (they know) and for a
    // system-originated change, which carries no actor to name.
    const actor = typeof payload.actor === 'string' ? payload.actor.trim() : '';
    const actorId =
      typeof payload.actor_id === 'string' || typeof payload.actor_id === 'number'
        ? payload.actor_id
        : null;
    const currentUserId = queryClient.getQueryData<{ id: string }>(['current-user'])?.id ?? null;
    if (actor !== '' && !isSameUser(actorId, currentUserId)) {
      toast.info(`${actor} changed this project's working-time calendar. Dates may move.`);
    }
  });

  // --- Per-task CPM date deltas (ADR-0091) ---
  on('task_dates_updated', (payload, _eventType, replayed) => {
    // Batched per-task CPM deltas, broadcast at the end of recalculate_schedule.
    // This handler is the sole maintainer of CPM freshness in the tasks cache:
    // it splices the moved tasks in place so a collaborator's bars slide
    // instantly, with no full re-fetch. The coarse task_run_completed /
    // cpm_complete events above intentionally no longer invalidate tasks.
    // A CPM recompute landed, so every Overview rollup derived from the dates moved
    // with it — the finish-date KPI, the health chip, and the critical-path panel
    // above all. Invalidated unconditionally, before the splice/refetch branch below:
    // the aggregates are server-computed and the delta splice only maintains the
    // client's own task rows, so neither branch refreshes them (#2912). The project
    // forecasts move with them, and the mounted header names which one leads (#5134).
    scheduleInvalidate(...OVERVIEW_KEYS, 'project-forecasts');
    // The chart's baseline marks print the server's working-day moves, which this
    // recalculation just changed. Marked stale only: a chart showing them re-reads once per
    // burst through `useAfterRecalculation`, since every open client gets this event.
    // Only the marks: the rollup panels accept a minute's age.
    void queryClient.invalidateQueries({
      predicate: ({ queryKey: k }) =>
        k[0] === 'baselines' && k[1] === projectIdRef.current && k[4] === 'moves',
      refetchType: 'none',
    });
    if (payload.truncated === true) {
      // Too many tasks moved to ship economically — fall back to a re-fetch.
      scheduleInvalidate('tasks');
      // The re-fetch lands on the full-snapshot path, which carries no
      // `previous` and so opens no cascade entries — without this record the
      // largest cascades would leave the reforecast panel silent (#3158). Only
      // the count is known; nothing per-task is invented from it.
      // A replayed truncated frame is only a "something moved while you were
      // away" signal — the server stores no per-task payload for replay, so its
      // count is not a faithful size of the change. Say "reloaded", not "too many".
      if (replayed === true) {
        useReconcileStore.getState().recordUnitemizedRun(null, 'reloaded');
      } else {
        useReconcileStore.getState().recordUnitemizedRun(unitemizedRunCount(payload.count));
      }
    } else if (Array.isArray(payload.tasks)) {
      const deltas = payload.tasks as unknown as TaskDatesDelta[];
      // Split delta (#2598): rows whose only change is late dates / float — a
      // critical-path edit re-anchors them network-wide without moving a bar —
      // arrive compact in `float_tasks`. They move no bar, so they open no
      // reconcile observation; the bar rows in `tasks` still do, which is what
      // keeps the reforecast panel able to explain a critical-path edit.
      const floatRows = new Map(parseTaskFloatDeltaRows(payload.float_tasks).map((r) => [r[0], r]));
      if (deltas.length > 0 || floatRows.size > 0) {
        const byId = new Map(deltas.map((d) => [d.id, d]));
        const observations: ReconcileObservation[] = [];
        queryClient.setQueryData<Task[]>(['tasks', projectIdRef.current], (old) =>
          old?.map((t) => {
            const delta = byId.get(t.id);
            if (!delta) {
              const floatRow = floatRows.get(t.id);
              return floatRow ? applyTaskFloatDelta(t, floatRow) : t;
            }
            const next = applyTaskDatesDelta(t, delta);
            // ADR-0784 §D3: this is the LIVE reconciliation path — the moment a
            // CPM result overwrites a local preview. Observe the spliced values
            // (not the raw delta) so what we compare is exactly what the row
            // will render; `deriveBarGeometry` can pick planned_start over
            // early_start, and comparing the wrong one would report a phantom
            // divergence on every drag.
            // `t` is the row as cached a moment ago, `next` is the spliced result
            // — so this is the one place in the app that holds both halves of a
            // move. Passing `previous` is what lets `reconcile()` mark a row this
            // user never touched (#3041); the full-snapshot path cannot, and must
            // not, because it sees every task and knows nothing about movement.
            observations.push(
              {
                taskId: t.id,
                field: 'start',
                value: next.start || null,
                previous: t.start || null,
              },
              {
                taskId: t.id,
                field: 'finish',
                value: next.finish || null,
                previous: t.finish || null,
              },
            );
            return next;
          }),
        );
        // Deliberately outside `applyTaskDatesDelta`: that function is pure and
        // shared with mapTask's geometry rules, and giving it a store write
        // would make every bar-geometry unit test a store test.
        if (observations.length > 0) useReconcileStore.getState().observe(observations);
      }
      // A splice that moved a baselined row's finish (or a CPM result landing on a
      // row an optimistic drag already cleared) leaves it without the server's
      // working-time variance, and the chip on the shown-day fallback — the ±3d
      // bug #4203 fixed. The delta cannot carry the value, and with the socket
      // live nothing else re-fetches, so ask for one. Scans the whole list, not
      // only the delta rows: the dragged row's delta may equal its optimistic
      // finish and not be the row that changed here.
      const rows = queryClient.getQueryData<Task[]>(['tasks', projectIdRef.current]);
      // `float_truncated`: the bars above were spliced, but too many rows' float
      // re-anchored to ship even compactly, so re-read for float alone (#2598).
      if (payload.float_truncated === true || rows?.some(needsBaselineVarianceRefetch)) {
        scheduleInvalidate('tasks');
      }
    }
  });
}

/**
 * Record the newest version observed for a task and report whether this event
 * is a duplicate/replay (a version at or below one already seen). Only a
 * fresh version advances the seen map.
 */
function recordTaskVersion(
  seen: Map<string, number>,
  taskId: string | null,
  version: number | null,
): boolean {
  if (taskId === null || version === null) return false;
  const last = seen.get(taskId);
  if (last !== undefined && version <= last) return true;
  seen.set(taskId, version);
  return false;
}

/** Task-history cache key: scoped to one task when the event names it, else the whole project. */
function taskHistoryKey(projectId: string | null | undefined, taskId: string | null) {
  return taskId !== null ? ['task-history', projectId, taskId] : ['task-history', projectId];
}

// --- Task mutation + dependency + baseline events ---
function registerTaskMutationHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef, seenTaskVersionsRef, scheduleInvalidate, taskRowSplicer } =
    deps;

  on('task_updated', (payload) => {
    // ADR-0152 (#327): the enriched task_updated delta lets us avoid two
    // wasteful refetches.
    //  1. Self-echo: the originating client already applied its optimistic
    //     update; re-fetching here would clobber an in-flight edit and flicker.
    //  2. Duplicate/replayed events: ignore a version we've already observed
    //     for this task.
    // Either way the values themselves are role-gated (ADR-0104), so a genuine
    // remote change still goes through the coalesced list invalidate, which
    // re-reads via the serializer and keeps gating intact.
    const taskId = typeof payload.id === 'string' ? payload.id : null;
    const actorId = typeof payload.actor_id === 'string' ? payload.actor_id : null;
    const version = typeof payload.version === 'number' ? payload.version : null;
    const currentUserId = queryClient.getQueryData<{ id: string }>(['current-user'])?.id ?? null;

    const isSelfEcho = actorId !== null && actorId === currentUserId;
    const isDuplicate = recordTaskVersion(seenTaskVersionsRef.current, taskId, version);

    if (!isSelfEcho && !isDuplicate) {
      // #2341: a plain field edit on a cached row is read back as ONE row and
      // spliced in, instead of re-downloading every page. Structural fields, a
      // frame with no changed_fields (legacy emitters), or an uncached row keep
      // the full coalesced refetch; the splicer itself falls back on a failed
      // read or a stale version.
      const rows = queryClient.getQueryData<Task[]>(['tasks', projectIdRef.current]);
      const cached = taskId !== null && rows?.some((t) => t.id === taskId);
      if (cached && isSpliceableChange(payload.changed_fields)) {
        taskRowSplicer.request(taskId, version);
      } else if (cached && isLoadChange(payload.changed_fields)) {
        // Owner edits move overload flags on other rows too: read those back (#4950).
        const fields = payload.changed_fields as string[];
        if (taskRowSplicer.requestLoadPeers(taskId, true)) {
          taskRowSplicer.requestWithAncestors(taskId, version, fields.includes('status'));
        }
      } else if (cached && isRollupChange(payload.changed_fields)) {
        // Status/progress/duration edits move ancestor summaries' rolled-up values
        // too, and only the edited child is broadcast: read the chain back (#4950).
        const fields = payload.changed_fields as string[];
        taskRowSplicer.requestWithAncestors(taskId, version, fields.includes('status'));
      } else {
        scheduleInvalidate('tasks');
      }
    }
    // The Overview rollups refresh even on a SELF-echo, unlike the tasks cache above
    // (#2912). The self-echo skip exists because the originating client already applied
    // an optimistic update to its own task rows — but nobody optimistically computes a
    // server-side aggregate, so the editor's own health chip and critical path go stale
    // on their own edit exactly as a collaborator's does. A true duplicate/replay is
    // still skipped: the aggregate cannot have moved twice for one version.
    if (!isDuplicate) {
      // Story points and completion feed the team forecast without moving a date.
      scheduleInvalidate(...OVERVIEW_KEYS, 'project-forecasts');
      // The sprint list payload carries live task aggregates (wip_count,
      // completed_points, completed_task_count) and is cached for 5 minutes, so
      // a status/sprint move must refresh it. Coalesced: a burst is one refetch.
      // The burndown stays snapshot-driven (server writes daily snapshots), so
      // it is deliberately not invalidated per task event.
      scheduleInvalidate('sprints');
    }
    // The board colors its phase rails from the phases read, not the task rows
    // (#5210), so a recolor in Settings must refetch it. A frame that names no
    // fields (legacy emitters such as sync upload) may be a recolor too.
    const changed = Array.isArray(payload.changed_fields) ? payload.changed_fields : [];
    if (!isDuplicate && (changed.length === 0 || changed.includes('color'))) {
      scheduleInvalidate('project-phases');
    }
    // The board activity feed is an append-only audit log, so it refetches
    // even for the originating client's own edit (you want your action to land
    // in the feed) — only a true duplicate/replay at an already-seen version is
    // skipped. No-op while the panel is closed: an inactive infinite query is
    // marked stale, not refetched, until the panel remounts (ADR-0160 B1, issue 1264).
    if (!isDuplicate) {
      // The standup walk's done/in-progress/blocker buckets are derived from the
      // same card state, so a status/assignee/blocker move refetches it too
      // (inactive → marked stale while standup mode is closed; ADR-0166).
      scheduleInvalidate('board-activity', 'standup');
      // The task drawer's Activity tab merges the per-task history feed
      // (useTaskHistory), so a remote edit must refresh it too (#1867).
      void queryClient.invalidateQueries({
        queryKey: taskHistoryKey(projectIdRef.current, taskId),
      });
    }
  });
  on(['task_created', 'task_deleted', 'task_restored'], (payload, eventType) => {
    // 'project-phases': a new or restored phase brings its saved color (#5210).
    scheduleInvalidate(
      'tasks',
      'board-activity',
      'standup',
      'sprints',
      'project-phases',
      'project-forecasts',
      ...OVERVIEW_KEYS,
    );
    // A task just created has no round to hide.
    if (eventType !== 'task_created') scheduleInvalidate(...POKER_CARD_KEYS);
    // The drawer Activity tab merges the per-task history feed (#1867) —
    // create/delete/restore all append a history record for the affected task.
    const historyTaskId = typeof payload.id === 'string' ? payload.id : null;
    void queryClient.invalidateQueries({
      queryKey: taskHistoryKey(projectIdRef.current, historyTaskId),
    });
  });
  on(['dependency_created', 'dependency_updated', 'dependency_deleted'], (payload, eventType) => {
    // #4950: a single edge moves only its successor's row, so splice that row
    // rather than re-downloading the task list. The edge list itself is refetched.
    scheduleInvalidate('dependencies', 'project-forecasts', ...OVERVIEW_KEYS);
    if (typeof payload.id === 'string') {
      taskRowSplicer.requestDependency(payload.id, eventType === 'dependency_deleted');
    } else {
      scheduleInvalidate('tasks');
    }
  });
  on(['dependency_accepted', 'dependency_rejected'], () => {
    // Collaborators see new/edited dependency edges shortly after the event
    // rather than waiting for the next fallback poll. `accepted`/`rejected`
    // are the cross-project pending-edge resolutions (ADR-0120): accepting
    // binds the external edge, rejecting soft-deletes it — both change the
    // dependency list and the external edges drawn on the schedule, so peers
    // need the same refetch (issue 1323). Without a handler they stayed stale until
    // the next fallback poll. The follow-up cpm_complete event refreshes
    // computed dates; the edge itself becomes visible on the next coalesced flush.
    // The critical path is defined by these edges, so the Overview's critical-path
    // panel and finish-date KPI move with them (#2912).
    scheduleInvalidate('dependencies', 'tasks', 'project-forecasts', ...OVERVIEW_KEYS);
  });
  on(
    [
      // #3770: the aggregated form `POST /tasks/bulk/` emits for every edge a
      // batch applied — one event per request instead of one `dependency_created`
      // per edge (up to TASK_BULK_MAX_DEPENDENCIES=500). A batch within the splice
      // burst cap reads back each edge's successor; a larger one refetches (#4950).
      // #4481: `dependency_bulk_created` is the grammar-conforming name; the plural
      // above is its 0.4 alias, dual-emitted through 0.5 and removed in 0.6. Both
      // land on this one handler, so a client sees the same invalidation either way.
      // TODO(#5096): drop the plural alias in 0.6.
      'dependency_bulk_created',
      'dependencies_bulk_created',
    ],
    (payload) => {
      scheduleInvalidate('dependencies', 'project-forecasts', ...OVERVIEW_KEYS);
      const ids = Array.isArray(payload.dependency_ids) ? payload.dependency_ids : [];
      if (
        ids.length > 0 &&
        ids.length <= TASK_SPLICE_MAX_BURST &&
        ids.every((id): id is string => typeof id === 'string')
      ) {
        for (const id of ids) taskRowSplicer.requestDependency(id, false);
      } else {
        scheduleInvalidate('tasks');
      }
    },
  );
  // task_duration_changed is intentionally unregistered here (no-op, issue 1323).
  // The backend emits it as a live record of the duration/percent change. The
  // *editing* client's inline "Recalc %?" confirm affordance (ADR-0151) is built
  // locally by the edited row from the values it just submitted
  // (recalcPercentPrompt.ts), not from this event, so no client needs it. For peers, the duration delta already
  // arrives on the task_updated broadcast in the same commit batch, which refreshes
  // the tasks cache *with* ADR-0152 self-echo suppression. Re-invalidating tasks
  // here — the event carries no actor_id to suppress on — would clobber the
  // editor's in-flight optimistic edit, the exact regression ADR-0152 prevents.
  on(['slip_conflict_acknowledged', 'slip_conflicts_updated'], () => {
    // A downstream scope manager acknowledged a cross-project slip conflict
    // (ADR-0120 D4), or the program CPM pass detected/auto-resolved conflicts
    // (`slip_conflicts_updated`, issue 1359). Either way the conflict set on the
    // `/slip-conflicts/` endpoint changed — refetch so a mounted badge/view
    // (`SlipConflictBadge` on the Board, Sprints and program Schedule) reflects it
    // live instead of waiting on the next poll.
    void queryClient.invalidateQueries({ queryKey: ['slip-conflicts'] });
  });
  on('sprint_retro_updated', (payload) => {
    // A peer upserted the sprint retro (notes + action items) or toggled its
    // visibility (issue 1359). Both REST writes previously emitted nothing, so a
    // collaborator with the retro open silently desynced until a manual refresh.
    // Refetch the named sprint's retro; keyed to ['sprint', id, 'retro'] to match
    // useSprintRetro. A no-op until the retro panel is mounted.
    const sprintId = typeof payload.sprint_id === 'string' ? payload.sprint_id : null;
    if (sprintId !== null) {
      void queryClient.invalidateQueries({ queryKey: ['sprint', sprintId, 'retro'] });
    }
  });
  on(
    ['baseline_created', 'baseline_updated', 'baseline_activated', 'baseline_deleted'],
    (_payload, event_type) => {
      void queryClient.invalidateQueries({ queryKey: ['baselines', projectIdRef.current] });
      // A rename changes the name echoed by the changeset and per-task baseline reads.
      if (event_type === 'baseline_updated') {
        void queryClient.invalidateQueries({ queryKey: ['changeset', projectIdRef.current] });
        void queryClient.invalidateQueries({ queryKey: ['task-baseline', projectIdRef.current] });
      }
      // Health is measured against the active baseline's finish first (ADR-1464), so a
      // capture, activation or delete can move the band without touching the project row.
      if (event_type !== 'baseline_updated') {
        invalidateCommitmentHealth(queryClient, projectIdRef.current);
      }
      // Active baseline change affects the task overlay annotation.
      if (event_type === 'baseline_activated' || event_type === 'baseline_deleted') {
        scheduleInvalidate('tasks');
      }
    },
  );
  // ADR-1477: the payload carries counts only, never reason text; refetch the read.
  on('changeset_updated', () => {
    void queryClient.invalidateQueries({ queryKey: ['changeset', projectIdRef.current] });
    void queryClient.invalidateQueries({ queryKey: ['baselineDecisions', projectIdRef.current] });
    // A peer's "Take v2" moves the active baseline, and the counts-only payload
    // cannot say so. Refetch the baseline list and the task overlay too, or every
    // other client keeps drawing v1 until a reload (ADR-1477 §5). `tasks` goes
    // through the burst debounce: a structural write already invalidates it.
    void queryClient.invalidateQueries({ queryKey: ['baselines', projectIdRef.current] });
    scheduleInvalidate('tasks');
  });
}

// --- Bulk task mutations + product backlog rerank ---
function registerBulkAndBacklogHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef, scheduleInvalidate } = deps;

  // --- Bulk task mutations (reorder, indent/outdent, bulk ops) ---
  on(
    [
      'tasks_reordered',
      'tasks_bulk_mutated',
      'phases_reordered',
      // A collaborator promoted/demoted a queue row (issue 1610) — the board queue
      // orders by priority_rank, so refetch the tasks cache to snap to server order.
      'queue_reordered',
    ],
    (_payload, event_type) => {
      scheduleInvalidate('tasks');
      // `tasks/bulk/` accepts write-only `owners`, which creates TaskResource rows —
      // the rows every capacity/utilization/heat-map number reads. The payload is
      // just `{task_ids}` and does not say whether assignments changed, so a
      // collaborator's resource pool is invalidated on every bulk mutation (#2793).
      // This is cheap: invalidation only marks the query stale, and only an
      // observer that is mounted right now (roster, capacity view) refetches.
      // The ids do not say which rows were deleted, so the poker card refreshes too.
      // It can also move tasks into or out of a sprint, which changes the sprint totals.
      if (event_type === 'tasks_bulk_mutated') {
        scheduleInvalidate(
          'project-resource-pool',
          'sprints',
          'project-forecasts',
          ...POKER_CARD_KEYS,
        );
      }
    },
  );

  // `tasks_restructured` also moves dependency EDGES, unlike its neighbours above:
  // ungroup deletes the wrapper's own links, and structural undo restores them
  // (ADR-0880, #2974). The `dependencies` cache is otherwise invalidated only by the
  // `dependency_*` events, so a collaborator's Gantt kept drawing links that no longer
  // existed — or omitted links that had come back — until an unrelated refetch.
  //
  // `on()` is additive (#3050): a second registration for an event runs alongside the
  // first. These stay in one handler because they are one concern and share one
  // debounce, not because a split would drop one.
  on('tasks_restructured', () => {
    scheduleInvalidate('tasks');
    scheduleInvalidate('dependencies');
    scheduleInvalidate(...OVERVIEW_KEYS, 'project-forecasts');
    scheduleInvalidate(...POKER_CARD_KEYS);
  });

  // --- Product-backlog priority_rank change (ADR-0105 auto-rank / ADR-0110 reorder) ---
  on('backlog_reranked', () => {
    // A collaborator reordered or auto-ranked the backlog. Refresh the grooming view
    // and the tasks cache (the board/schedule may order by priority_rank).
    void queryClient.invalidateQueries({
      queryKey: ['product-backlog', projectIdRef.current],
    });
    scheduleInvalidate('tasks');
  });

  // --- Sprint backlog reorder (#2847) ---
  on('sprint_reranked', (payload) => {
    // A peer dragged a story within a sprint's backlog, rewriting Task.sprint_rank.
    // Refresh that sprint's planning list (useSprintBacklog's key) and the tasks
    // cache, which carries sprintRank for the board's in-sprint order. The payload
    // names the sprint as `id` (#4088); without one, every mounted sprint backlog
    // for this project is refreshed instead.
    const sprintId = typeof payload.id === 'string' ? payload.id : null;
    void queryClient.invalidateQueries({
      queryKey:
        sprintId !== null
          ? ['sprint-backlog', projectIdRef.current, sprintId]
          : ['sprint-backlog', projectIdRef.current],
    });
    scheduleInvalidate('tasks');
  });
}

// --- Risk, comment, note, attachment, link, suggestion events ---
function registerCollaborationHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef, scheduleInvalidate } = deps;

  // --- Risk events ---
  // `risks_imported` is the single batched event from a CSV import (issue 223) —
  // one refetch covers the whole batch rather than one per created risk.
  on(['risk_created', 'risk_updated', 'risk_deleted', 'risks_imported'], () => {
    void queryClient.invalidateQueries({ queryKey: ['risks', projectIdRef.current] });
  });

  // --- Risk comment events ---
  on('comment_created', () => {
    void queryClient.invalidateQueries({ queryKey: ['riskComments', projectIdRef.current] });
  });

  // --- Task collaboration events (ADR-0075) ---
  // Disambiguated from risk comments with the `task_` prefix so peers see
  // task-thread updates without falsely invalidating the riskComments cache.
  // Reactions (#837) and acknowledgements render inline on the comment, so
  // they refetch the same task-comments cache. The ack ping is body-less
  // (no acker identity) — the gated ack list is refetched via REST.
  on(
    [
      'task_comment_created',
      'task_comment_updated',
      'task_comment_deleted',
      'task_comment_reaction_added',
      'task_comment_reaction_removed',
      'task_comment_ack_changed',
    ],
    (payload, event_type) => {
      const taskId = payload?.task_id;
      if (typeof taskId === 'string') {
        void queryClient.invalidateQueries({ queryKey: ['task-comments', taskId] });
      }
      // Only a brand-new comment is a `comment_added` row in the board activity
      // feed; edits/deletes/reactions/acks don't add feed rows (ADR-0160 B1, issue 1264).
      if (event_type === 'task_comment_created') {
        scheduleInvalidate('board-activity');
      }
    },
  );
  on(['task_attachment_created', 'task_attachment_deleted'], (payload) => {
    const taskId = payload?.task_id;
    if (typeof taskId === 'string') {
      void queryClient.invalidateQueries({ queryKey: ['task-attachments', taskId] });
    }
  });

  // --- Task note events (ADR-0143, issue 740; decision toggle ADR-0167, issue 748) ---
  // A note create/edit/pin/delete invalidates the per-task notes list AND the
  // task list/board (the `latest_note_at` freshness chip is annotated on the
  // task serializer, so peers' cards re-fetch to show the new timestamp). A
  // `task_note_decision_toggled` additionally invalidates the project Decisions
  // list so an open Decisions view reflects a peer's flag without a reload.
  on(
    [
      'task_note_created',
      'task_note_updated',
      'task_note_deleted',
      'task_note_pinned',
      'task_note_decision_toggled',
    ],
    (payload, event_type) => {
      const taskId = payload?.task_id;
      if (typeof taskId === 'string') {
        void queryClient.invalidateQueries({ queryKey: ['task-notes', taskId] });
      }
      // Debounced: a burst of notes from a peer would otherwise trigger one full
      // multi-page serial task refetch per event. The payload carries no
      // timestamp, so latest_note_at cannot be spliced into the cache directly.
      scheduleInvalidate('tasks');
      if (event_type === 'task_note_decision_toggled') {
        void queryClient.invalidateQueries({ queryKey: ['decisions', projectIdRef.current] });
      }
    },
  );

  // --- Task external-link events (integrations) ---
  // The backend emits these on TaskLink create/refresh/delete; without a
  // handler peers keep a stale link list until reload.
  on(['task_link_created', 'task_link_updated', 'task_link_deleted'], (payload) => {
    const taskId = payload?.task_id;
    if (typeof taskId === 'string') {
      void queryClient.invalidateQueries({ queryKey: ['task-links', taskId] });
    }
  });

  // --- Task relation events (#2068, #3774) ---
  // TaskRelationViewSet._broadcast fans a create/update/delete to both endpoint
  // projects, but the payload is relation-id-only ({id: rel_id}) — it carries
  // neither the source nor target task id, so a handler here cannot target one
  // ['task-relations', taskId] cache the way task_link's handler above does.
  // Invalidate every mounted relations query instead; RelatedLinksSection only
  // ever mounts the one for the task detail drawer that is open, so this is a
  // single refetch in practice.
  on(['task_relation_created', 'task_relation_updated', 'task_relation_deleted'], () => {
    void queryClient.invalidateQueries({
      predicate: (q) => q.queryKey[0] === 'task-relations',
    });
  });

  // --- Task suggestion lifecycle (retro promotion + decline/revoke) ---
  // A promoted action item creates a TaskSuggestedAssignee; a decline or revoke
  // resolves it (issue 1323). Either way refresh the task feed and the suggested
  // user's My Work queue (same keys as useSuggestionAction) so the suggestion
  // surfaces — or clears — for connected peers without a manual refetch. The
  // decline/revoke payloads carry no actor identity, matching the backend's
  // psych-safety contract: this is a silent state reconciliation, not a callout.
  on(['suggestion_created', 'suggestion_declined', 'suggestion_revoked'], () => {
    scheduleInvalidate('tasks');
    invalidateMyWork(queryClient);
  });
}

// --- Project token, custom-field, estimation-poker events ---
function registerTokenAndFieldHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef } = deps;

  // --- Project API token events ---
  // Key must match useApiTokens' tokensKey: ['api-tokens', scope.kind, id].
  on(['api_token_minted', 'api_token_revoked'], () => {
    void queryClient.invalidateQueries({
      queryKey: ['api-tokens', 'project', projectIdRef.current],
    });
  });

  // --- Project custom-field schema events ---
  on('project_custom_fields_updated', () => {
    // Must match useProjectCustomFields' FIELDS_KEY exactly, or a live definition
    // change (incl. a show_on_card toggle #2144) never refreshes the board's fields.
    void queryClient.invalidateQueries({
      queryKey: ['project-custom-fields', projectIdRef.current],
    });
  });

  // --- Estimation poker (ADR-0179, issue 863) ---
  // A vote/reveal/commit nudge; the payload carries no sprint_id (and no vote values),
  // so invalidate every mounted poker query — only the live sprint's is mounted, and a
  // commit also writes story_points, so refresh the planning backlog.
  on('poker_session_updated', () => {
    void queryClient.invalidateQueries({ queryKey: ['poker'] });
    void queryClient.invalidateQueries({ queryKey: ['sprint-backlog', projectIdRef.current] });
  });
}

// --- Sprint, retro-board, scope-injection, review-curation, milestone events ---
function registerSprintHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef, scheduleInvalidate, taskRowSplicer } = deps;

  // --- Sprint events ---
  on(
    [
      'sprint_created',
      'sprint_updated',
      'sprint_deleted',
      'sprint_activated',
      'sprint_cancelled',
      'sprint_closed',
    ],
    (_payload, eventType) => {
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectIdRef.current] });
      scheduleInvalidate('viewBadges');
      // A close can change which surfaces the project offers, e.g. agile Monte
      // Carlo once there is velocity history (#3339). Detail only, not the subtree.
      if (eventType === 'sprint_closed') {
        void queryClient.invalidateQueries({
          queryKey: ['project', projectIdRef.current],
          exact: true,
        });
      }
      // useSprintBurndown is cached (5 min); an activate/close/cancel changes
      // the series, and the payload shape is not guaranteed to name the sprint.
      void queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'sprint' && q.queryKey[2] === 'burndown',
      });
      // Sprint state changes drive milestone rollup recompute (ADR-0074);
      // refresh task data so the Gantt milestone reflects the new value
      // even if the milestone_rollup_updated event lands first.
      scheduleInvalidate('tasks');
      // A sprint's velocity contribution changes on these events — close adds
      // a data point, exclude_from_velocity (ADR-0113) drops one, activate /
      // cancel move committed scope — so a peer's velocity band and delivery
      // forecast must refetch live, matching the local mutation in useSprints.
      // Without this, collaborators see stale velocity/forecast until a manual
      // refetch.
      void queryClient.invalidateQueries({
        queryKey: ['project', projectIdRef.current, 'velocity'],
      });
      void queryClient.invalidateQueries({
        queryKey: ['project', projectIdRef.current, 'forecast'],
      });
      // The velocity Monte Carlo behind the header's "Team forecast" date.
      void queryClient.invalidateQueries({
        queryKey: ['project', projectIdRef.current, 'sprint-forecast'],
      });
    },
  );

  // --- Terminal sprint-close failure (#2992) ---
  // Closing a sprint is asynchronous (202 + a drain), so it can fail long after
  // the button was pressed. This event is emitted only when the close has been
  // abandoned and the sprint will stay open — a failure the server still means
  // to retry emits nothing.
  //
  // Deliberately invalidate-only: no toast, no store write. The event is
  // persisted to the board-event buffer and replayed on every reconnect for the
  // retention window, so anything that renders on *receipt* would re-alarm the
  // user for the rest of the day. Refetching the close-request read route
  // instead means the surface is driven by the current server verdict, and the
  // role gate on the failure text is applied by the endpoint rather than
  // bypassed by the broadcast. The payload carries no error text for that
  // reason.
  //
  // Registered as its own event type, not folded into the sprint_* group above,
  // because its handler does different work (it refetches the close-request read).
  on('sprint_close_failed', (payload) => {
    // The sprint is still ACTIVE, so the list the user is looking at is wrong.
    void queryClient.invalidateQueries({ queryKey: ['sprints', projectIdRef.current] });
    const failedSprintId = payload?.id;
    if (typeof failedSprintId === 'string') {
      void queryClient.invalidateQueries({
        queryKey: ['sprint', failedSprintId, 'close-request'],
      });
    } else {
      void queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'sprint' && q.queryKey[2] === 'close-request',
      });
    }
  });

  // --- Live retro board events (ADR-0117 §4) ---
  // A peer created/edited/moved/deleted a sticky on the multi-writer retro
  // board. The board cache is keyed by sprint id, but the broadcast carries
  // the retro_id (the board is project-scoped, sprint-derived), so we
  // invalidate every open retro-board query rather than one key. Stale data
  // is the only failure mode of the best-effort channel; a blanket refetch
  // of the (at most one or two) open retro boards is cheap and reconciles
  // LWW collisions deterministically.
  on(['retro_item_created', 'retro_item_updated', 'retro_item_deleted', 'retro_item_moved'], () => {
    void queryClient.invalidateQueries({
      predicate: (q) => q.queryKey[0] === 'sprint' && q.queryKey[2] === 'retro-board',
    });
  });

  // --- Scope-injection accept/reject events (ADR-0102) ---
  // A peer accepting/rejecting a pending injection (or rejecting on close)
  // flips task.sprint_pending and the sprint's pending_count. Without this
  // handler, other clients kept showing the stale "Pending acceptance" chip
  // and the "accepted scope only" forecast caveat until a manual refetch.
  on('sprint_scope_changed', (payload) => {
    // Accept/reject flips a task's sprint membership → an entered/exited_sprint
    // row in the board activity feed (ADR-0160 B1, issue 1264) and changes which
    // cards the standup walk groups (ADR-0166).
    scheduleInvalidate('tasks', 'board-activity', 'standup', 'viewBadges');
    void queryClient.invalidateQueries({ queryKey: ['sprints', projectIdRef.current] });
    // The accepted/rejected task's points enter or leave the committed-scope
    // line, so an open burndown for that sprint must refetch too — it is a
    // separate query key (['sprint', id, 'burndown']) from the sprint list.
    // The broadcast carries the sprint id; fall back to all burndown queries.
    const scopeSprintId = payload?.sprint_id;
    if (typeof scopeSprintId === 'string') {
      void queryClient.invalidateQueries({
        queryKey: ['sprint', scopeSprintId, 'burndown'],
      });
      // The badge and the drawer: a peer's proposal or decision changes them.
      void queryClient.invalidateQueries({
        queryKey: ['sprint', scopeSprintId, 'scope-changes'],
      });
    } else {
      void queryClient.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === 'sprint' &&
          (q.queryKey[2] === 'burndown' || q.queryKey[2] === 'scope-changes'),
      });
    }
  });

  // --- Sprint Review curation events (ADR-0118 amend, #1130/#1131/#1132) ---
  // A peer reordered the demo list, set a presenter or contributor note, or
  // flagged a not-shipped story for the backlog. All four mutate the
  // consolidated Sprint Review read (['sprint', id, 'outcome']). demo_toggled
  // (#924) shares the same key and had no handler, so co-viewers' review
  // surfaces drifted until a manual refetch — fold it in here. The broadcast
  // carries sprint_id; fall back to every open outcome query when absent.
  // (flag-for-backlog also emits task_created, handled above, which refreshes
  // the task/backlog feed — so the new backlog item reaches peers too.)
  on(
    [
      'demo_toggled',
      'demo_reordered',
      'demo_presenter_set',
      'review_note_set',
      'flagged_for_backlog',
    ],
    (payload) => {
      const reviewSprintId = payload?.sprint_id;
      if (typeof reviewSprintId === 'string') {
        void queryClient.invalidateQueries({
          queryKey: ['sprint', reviewSprintId, 'outcome'],
        });
      } else {
        void queryClient.invalidateQueries({
          predicate: (q) => q.queryKey[0] === 'sprint' && q.queryKey[2] === 'outcome',
        });
      }
    },
  );

  // --- Milestone rollup events (ADR-0074) ---
  on('milestone_rollup_updated', (payload) => {
    // Aggregated rollup payload arrives independent of the task feed. Every save of
    // a task in a targeting sprint announces one, so read back only the milestone row
    // and the summaries above it (#4950). A load in flight may predate the rollup,
    // and an uncached milestone cannot be spliced: both take the list refetch.
    const id = typeof payload.milestone_id === 'string' ? payload.milestone_id : null;
    const key = ['tasks', projectIdRef.current];
    const cached = queryClient.getQueryData<Task[]>(key)?.some((t) => t.id === id) === true;
    if (id !== null && cached && queryClient.isFetching({ queryKey: key }) === 0) {
      taskRowSplicer.requestWithAncestors(id, null);
    } else {
      scheduleInvalidate('tasks');
    }
    // The rollup also mirrors onto SprintTargetMilestone.rollup.
    void queryClient.invalidateQueries({ queryKey: ['sprints', projectIdRef.current] });
  });

  // --- Milestone forecast events (ADR-0106 §3.4, #1007) ---
  on('milestone_forecast_updated', () => {
    // A sprint close or (re)bind reforecast a bound milestone and persisted a
    // new ForecastSnapshot. The per-milestone snapshot is served by the
    // project forecast read, and the promote dialog's live preview shares the
    // same CPM spine — refresh both (plus the slim milestone list, whose
    // early_finish may have shifted) so a peer viewing the forecast or promote
    // surfaces on another tab sees the new range without reloading. The
    // forecast read is project-scoped, so the payload's milestone_id is not
    // needed to target it.
    void queryClient.invalidateQueries({
      queryKey: ['project', projectIdRef.current, 'forecast'],
    });
    void queryClient.invalidateQueries({
      queryKey: ['project-milestones', projectIdRef.current],
    });
    // Today reads the band from the overview, and the story picker from the sprint.
    void queryClient.invalidateQueries({
      queryKey: ['project-overview', projectIdRef.current],
    });
    void queryClient.invalidateQueries({ queryKey: ['sprints', projectIdRef.current] });
    void queryClient.invalidateQueries({
      predicate: (q) => q.queryKey[0] === 'reforecast-preview',
    });
  });

  // --- Velocity-suggestion settlement (#2845, #3772) ---
  // _broadcast_settled's payload is {id: suggestion_id} only — no task_id, no
  // project_id — so this cannot target ['velocity-suggestions', taskId]
  // precisely. Invalidate every velocity-suggestions query (the task-scoped
  // banner key AND usePendingVelocitySuggestions' ['velocity-suggestions',
  // 'pending']) so EstimatesTab and SprintReforecastCard both drop the settled
  // row instead of showing it as pending indefinitely — this was #2845's own
  // motivating example. Also refresh the planning backlog, mirroring
  // poker_session_updated's shape below: an accept writes most_likely_duration,
  // which the reforecast card's estimate math reads.
  on(['velocity_suggestion_accepted', 'velocity_suggestion_dismissed'], () => {
    void queryClient.invalidateQueries({
      predicate: (q) => q.queryKey[0] === 'velocity-suggestions',
    });
    void queryClient.invalidateQueries({ queryKey: ['sprint-backlog', projectIdRef.current] });
  });
}

// --- Resource, membership, mention-group, team, board-config, project events ---
function registerMembershipAndBoardHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef, scheduleInvalidate, taskRowSplicer } = deps;

  // --- Resource assignment events ---
  // The roster/pool read (capacity, utilization, assignment counts) is built from the
  // same TaskResource rows, so a collaborator's pool is stale until it refetches too.
  // scheduleInvalidate coalesces, and only mounted observers refetch (staleTime 30s).
  // The Overview's cost read counts assigned people (#5103) and its over-allocated
  // count is built from the same assignments.
  const invalidateAssignmentReads = () => {
    scheduleInvalidate('project-resource-pool');
    scheduleInvalidate('project-cost', 'project-overview');
  };
  on(['assignment_created', 'assignment_updated', 'assignment_deleted'], (payload, event_type) => {
    // Assignments are surfaced on task rows (assignee chips, overalloc flag). An
    // assignment frame names its task, so read that row and the rows its owner's
    // load can move (#4950).
    const taskId = typeof payload.task_id === 'string' ? payload.task_id : null;
    if (taskId === null) {
      scheduleInvalidate('tasks');
    } else if (taskRowSplicer.requestLoadPeers(taskId, event_type !== 'assignment_deleted')) {
      taskRowSplicer.request(taskId, null);
    }
    invalidateAssignmentReads();
  });
  // A roster change moves capacity and names no task.
  on('roster_changed', () => {
    scheduleInvalidate('tasks');
    invalidateAssignmentReads();
    // It can also be a booking, which these two count across projects, so they have no
    // project in their key.
    void queryClient.invalidateQueries({ queryKey: ['people-load'] });
    void queryClient.invalidateQueries({ queryKey: ['capacity-what-if'] });
  });

  // --- Membership events ---
  on(['member_added', 'member_role_changed', 'member_removed'], (payload, event_type) => {
    void queryClient.invalidateQueries({ queryKey: ['members', projectIdRef.current] });
    // Also refresh the caller's *own* role row (#2039). `useCurrentUserRole`
    // caches `['project-member-self', projectId]` with a 5-min staleTime, and
    // nothing else invalidates it — so an admin demoting you would leave every
    // role gate (canEdit, canManageScope, Monte Carlo row…) rendering write
    // affordances that then 403 generically for minutes. Refetching here
    // reconciles the gates the moment the membership event lands. When the
    // event targets the current user, toast so the affordance change is
    // explained rather than silently appearing. The server only broadcasts
    // member_role_changed when the role actually moved, so no client-side
    // "did it change" comparison is needed.
    void queryClient.invalidateQueries({
      queryKey: ['project-member-self', projectIdRef.current],
    });
    const affectedUserId = typeof payload.user_id === 'string' ? payload.user_id : null;
    const currentUserId = queryClient.getQueryData<{ id: string }>(['current-user'])?.id ?? null;
    if (
      event_type === 'member_role_changed' &&
      affectedUserId !== null &&
      affectedUserId === currentUserId
    ) {
      toast.info('Your role in this project changed.');
    }
  });

  // --- User-defined @mention group events (issue 515 / #516) ---
  // A peer creating/renaming/deleting a group or editing its roster broadcasts
  // mention_group_changed; invalidate the group list so a second admin viewing
  // the same tab reconciles live (mirrors membership). A program-scoped group
  // (ADR-0248) rides project channels but targets the program cache, so branch
  // on scope and invalidate the program key by payload.program_id — never the
  // project key, which would spuriously refetch an unrelated project list.
  on('mention_group_changed', (payload) => {
    if (payload.scope === 'program') {
      const programId = payload.program_id;
      if (typeof programId === 'string') {
        void queryClient.invalidateQueries({
          queryKey: ['program-mention-groups', programId],
        });
      }
    } else {
      void queryClient.invalidateQueries({
        queryKey: ['mention-groups', projectIdRef.current],
      });
    }
  });

  // --- Team facet / role events (ADR-0078) ---
  // A peer flipping a Scrum Master / Product Owner facet or a team role on
  // the Project Settings → Team tab broadcasts team_member_changed. A facet
  // reassign is a soft-singleton, so the prior holder's row changed too; the
  // payload carries team_id (not project_id), so invalidate that team's
  // whole roster and let a second admin viewing the same tab see it live.
  on('team_member_changed', (payload) => {
    const teamId = payload?.team_id;
    if (typeof teamId === 'string') {
      void queryClient.invalidateQueries({ queryKey: ['team-members', teamId] });
    }
  });

  // --- Board config and saved-view events ---
  on('board_config_updated', () => {
    // WIP limits live here, so the Board tab's over-limit badge can flip.
    scheduleInvalidate('viewBadges');
    void queryClient.invalidateQueries({ queryKey: ['boardConfig', projectIdRef.current] });
  });
  on(['board_view_created', 'board_view_updated', 'board_view_deleted'], () => {
    void queryClient.invalidateQueries({ queryKey: boardSavedViewsKey(projectIdRef.current) });
  });

  // --- Project label catalog (#2847) ---
  // Keyed to useLabels' ['labels', projectId]. A rename/recolor or delete also
  // changes the chips every task row renders, so those two refresh the tasks cache
  // too, mirroring useUpdateLabel/useDeleteLabel's own onSuccess. A create adds an
  // unused catalog entry, which no task row shows yet.
  on(['label_created', 'label_updated', 'label_deleted'], (_payload, event_type) => {
    void queryClient.invalidateQueries({ queryKey: ['labels', projectIdRef.current] });
    if (event_type !== 'label_created') scheduleInvalidate('tasks');
  });

  // --- Guardrail policy events (#3773) ---
  // A peer with Project Settings → Guardrails open PATCHes a composition rule
  // level or acknowledges an external policy; the payload is signal-only
  // (policy id), so unconditionally refetch rather than try to splice it.
  on('guardrail_policy_updated', () => {
    void queryClient.invalidateQueries({
      queryKey: ['guardrail-policy', projectIdRef.current],
    });
  });

  // --- Project-level events ---
  // The backend emits archive/unarchive/transfer/hard-delete lifecycle
  // events, but the client had no handler — a user watching a project that
  // was archived or transferred under them saw no update until a refetch.
  on(
    [
      'project_created',
      'project_updated',
      'project_deleted',
      'project_hard_deleted',
      'project_archived',
      'project_unarchived',
      'project_transferred',
    ],
    () => {
      void queryClient.invalidateQueries({ queryKey: ['project', projectIdRef.current] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      // `shellStats` too, because the top bar's health chip word is now the
      // server's `health_band` and that folds in the manual `Project.health`
      // report a `project_updated` carries (#3501). Without this, a PM filing a
      // status flips the Overview chip and leaves the top bar on the old word
      // for every viewer — the same screen-vs-screen contradiction #3501 was
      // filed to remove, back through the write path. (Historical: this sat in one
      // handler because `on()` was last-write-wins until #3050; it is additive now.)
      void queryClient.invalidateQueries({ queryKey: ['shellStats', projectIdRef.current] });
      invalidateProgramHealth(queryClient);
      // A peer's commitment date or program move arrives as this event too, and the
      // forecast states its P80 against that commitment (ADR-1464).
      void queryClient.invalidateQueries({
        queryKey: ['monte-carlo-latest', projectIdRef.current],
      });
      // Budget is the main input to cost variance, so a peer's budget edit
      // (a `project_updated`) must refetch the Overview cost rollup (#5103).
      invalidateCost(queryClient, projectIdRef.current);
      // An Admin setting or clearing the project's default view set arrives as
      // `project_updated` and changes what other members resolve (#1593).
      void queryClient.invalidateQueries({ queryKey: ['project-views', projectIdRef.current] });
    },
  );
}

// --- Workspace area switches (ADR-1460, #4888) ---
function registerCapabilityHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient } = deps;
  // A switch changes navigation and route guards (workspace settings) and which
  // views the server reports as `enforced`.
  on(['capability_changed'], () => {
    void queryClient.invalidateQueries({ queryKey: ['workspace-settings'] });
    void queryClient.invalidateQueries({ queryKey: ['project-views'] });
  });
}

// --- Signal-privacy ceiling-voting events (ADR-0104 Amendment A, #2845, #3771) ---
function registerSignalPrivacyHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef } = deps;

  // signal_privacy_services.py emits all three on transaction.on_commit and all
  // three are live in FROZEN_WS_EVENT_TYPES, but this multi-member live-voting
  // UI (useSignalPrivacy's 60s/30s staleTime, no refetchInterval) had no
  // frontend handler — a peer's audience change, ceiling proposal, or cast vote
  // did not reach an open Settings → Signal privacy panel until a manual
  // reload. Architecturally the same shape as poker_session_updated above.
  // signal_privacy_changed (an audience/ceiling posture write) and
  // signal_ceiling_proposal_changed (a raise proposed/ratified/rejected/
  // expired) both move the policy payload's `signals`/`open_proposals`, so
  // both invalidate the policy query; a proposal transition additionally
  // invalidates the lazily-fetched decision-history list. A cast vote doesn't
  // change the posture itself — only the live tally on the open proposal — so
  // it invalidates just the proposal caches, not the policy.
  on(['signal_privacy_changed', 'signal_ceiling_proposal_changed'], () => {
    void queryClient.invalidateQueries({ queryKey: ['signal-privacy', projectIdRef.current] });
    void queryClient.invalidateQueries({
      queryKey: ['ceiling-proposals', projectIdRef.current],
    });
  });
  on('signal_ceiling_vote_cast', () => {
    void queryClient.invalidateQueries({
      queryKey: ['ceiling-proposals', projectIdRef.current],
    });
    // The tally embedded in the policy's open_proposals also moves per vote.
    void queryClient.invalidateQueries({ queryKey: ['signal-privacy', projectIdRef.current] });
  });
}

// --- Decisions-view visibility consent (ADR-0167 §3, #4283) ---
function registerDecisionsPolicyHandlers(on: OnFn, deps: WsHandlerDeps): void {
  const { queryClient, projectIdRef } = deps;

  // decisions_services.set_oversight_visible emits this on transaction.on_commit
  // (ProjectDecisionsPolicyView.patch), but the write path previously broadcast
  // nothing at all — a peer with the Decisions panel open silently rendered a
  // stale oversight-visibility posture until their next full refetch. Payload is
  // signal-only (id + the new value), so unconditionally invalidate rather than
  // try to splice it; useDecisionsPolicy's cache key is ['decisions-policy', id].
  //
  // This does NOT also invalidate the decisions LIST (useDecisions'
  // ['decisions', id, sprint] keys), and that is deliberate rather than an
  // oversight: ProjectConsumer.connect() closes with 4003 for any role below
  // Member (apps/sync/consumers.py), and can_read_decisions applies the
  // oversight_visible gate to exactly those same below-Member roles
  // (decisions_services.py). Every socket that can receive this event is
  // therefore already Member+, for whom the decisions-list read already
  // succeeds unconditionally regardless of oversight_visible — invalidating
  // their list would refetch identical content. An oversight reader (below
  // Member, the only role the switch actually gates) is never connected to
  // this socket at all and sees the new posture on their next page load, not
  // live — there is no live-sync path for that role today.
  // #5098: `decision_policy_changed` is the grammar-conforming name; the plural alias is
  // dual-emitted through 0.5 and removed in 0.6 (#5096). One on() handles both.
  on(['decision_policy_changed', 'decisions_policy_changed'], () => {
    void queryClient.invalidateQueries({
      queryKey: ['decisions-policy', projectIdRef.current],
    });
  });
}

/**
 * Register every event_type → handler binding on `on`, grouped into focused
 * families. Each `register*` call is self-contained (it closes only over its
 * arguments), so the connection effect never inlines the wall of handlers.
 */
function registerEventHandlers(on: OnFn, deps: WsHandlerDeps): void {
  registerReplayHandlers(on, deps);
  registerTaskRunHandlers(on, deps);
  registerPresenceAndCpmHandlers(on, deps);
  registerTaskMutationHandlers(on, deps);
  registerBulkAndBacklogHandlers(on, deps);
  registerCollaborationHandlers(on, deps);
  registerTokenAndFieldHandlers(on, deps);
  registerSprintHandlers(on, deps);
  registerMembershipAndBoardHandlers(on, deps);
  registerCapabilityHandlers(on, deps);
  registerSignalPrivacyHandlers(on, deps);
  registerDecisionsPolicyHandlers(on, deps);
}

// The hook-owned refs backing the trailing-invalidation debounce (#773).
interface InvalidateTimerRefs {
  pending: MutableRefObject<Set<InvalidateKey>>;
  timer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
}

/**
 * Mark every cached driving chain of the project out of date, without fetching.
 *
 * The read is a full CPM pass on the server and is throttled, so an open panel
 * refetches once per burst through `useAfterRecalculation`. This covers the chains no
 * panel is showing: `useDrivingChain` never goes stale on its own, so reopening a task
 * would otherwise show the chain from before the recalculation.
 */
function staleDrivingChains(queryClient: QueryClient, projectId: string | null | undefined): void {
  for (const queryKey of [
    ['schedule', 'driving-chain', projectId],
    ['driving-chain', projectId],
  ]) {
    void queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
  }
}

/**
 * Build the throttled `scheduleInvalidate` used to coalesce a burst of
 * invalidations into one refetch per query key per window. High-frequency
 * mutation events (task_*, dependency_*, cpm_complete, bulk/reorder,
 * assignment_*, sprint/rollup, board-activity) route through here instead of
 * invalidating immediately, so a sync batch of N row events produces 1 refetch
 * rather than N. Low-frequency, narrowly-scoped invalidations (per-task
 * comments, members, board config, project-level) stay immediate.
 */
function makeScheduleInvalidate(
  queryClient: QueryClient,
  projectIdRef: MutableRefObject<string | null | undefined>,
  refs: InvalidateTimerRefs,
): ScheduleInvalidateFn {
  return (...keys) => {
    for (const key of keys) refs.pending.current.add(key);
    if (refs.timer.current !== null) return;
    const flush = (): void => {
      refs.timer.current = null;
      const pending = refs.pending.current;
      refs.pending.current = new Set();
      for (const key of pending) {
        const queryKey = [key, projectIdRef.current];
        // A whole-project load takes seconds, and invalidating mid-flight cancels it
        // and starts a second overlapping multi-page load (#4655). Hold the key back
        // until the running load settles, so every event that arrived meanwhile
        // collapses into ONE follow-up fetch that reads post-event data.
        if (SLOW_LOAD_KEYS.has(key) && queryClient.isFetching({ queryKey }) > 0) {
          refs.pending.current.add(key);
          continue;
        }
        if (key === 'project-cost') invalidateCost(queryClient, projectIdRef.current);
        // Nested under the shell stats key, which must not refetch with it.
        else if (key === 'viewBadges') {
          void queryClient.invalidateQueries({
            queryKey: ['shellStats', projectIdRef.current, 'viewBadges'],
          });
        }
        // The header's headline kind, and the team P80 behind it.
        else if (key === 'project-forecasts') {
          for (const read of ['forecast', 'sprint-forecast']) {
            void queryClient.invalidateQueries({
              queryKey: ['project', projectIdRef.current, read],
            });
          }
        }
        // Keyed by sprint, not by project.
        else if (key === 'poker') void queryClient.invalidateQueries({ queryKey: [key] });
        else void queryClient.invalidateQueries({ queryKey });
      }
      if (refs.pending.current.size > 0) {
        refs.timer.current = setTimeout(flush, TASKS_INVALIDATE_DEBOUNCE_MS);
      }
    };
    refs.timer.current = setTimeout(flush, TASKS_INVALIDATE_DEBOUNCE_MS);
  };
}

interface ProjectSocketConfig {
  projectIdRef: MutableRefObject<string | null | undefined>;
  tokenRef: MutableRefObject<string | null | undefined>;
  // Guards every reconnect/callback so we never open or retry after unmount /
  // a projectId change (the effect re-arms it true and sets it false on cleanup).
  mountedRef: MutableRefObject<boolean>;
  lastSeqRef: MutableRefObject<number>;
  eventHandlers: WsHandlerTable;
  /**
   * Called once when the server refuses this caller (4003). The hook uses it to
   * re-read the project's `can_subscribe_live`, so a member demoted or removed
   * mid-session is not re-dialed on the next token refresh (#4375).
   */
  onRefused?: (projectId: string) => void;
  // The seq gate confirmed a hole in the dense sequence (a dropped frame, #2848).
  onSeqGap: () => void;
}

/**
 * Owns one project's WebSocket connection lifecycle: ticket mint → socket open →
 * message dispatch → exponential-backoff reconnect (1s → 2s → … → 30s) →
 * auth-reject / teardown. Split out of the connection effect so each step is an
 * independently-scored method rather than a deeply-nested inline closure (#2081);
 * the effect just constructs one, `start()`s it, and `stop()`s it on cleanup.
 * `handleMessage` is a bound field so the same reference can be removed on stop.
 */
class ProjectSocketController {
  private ws: WebSocket | null = null;
  private backoffMs = 1_000;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  // A 4001 since the last successful open. The first one re-mints a ticket (see
  // the close handler); a second in a row is treated as a real auth failure.
  private authRejected = false;
  // Set once by stop(), never cleared. Every async entry point checks it first:
  // the shared `mountedRef` cannot tell a stopped controller from its live
  // successor, because the effect re-arms it synchronously after cleanup (#4422).
  private stopped = false;

  // ADR-1285 (#4386): applies sequenced frames in seq order, holding one that
  // arrived ahead of its predecessor briefly instead of dropping the predecessor as
  // a duplicate when it lands. The cursor it advances is the shared lastSeqRef.
  private readonly gate: SeqGate<WsEnvelope>;

  constructor(private readonly cfg: ProjectSocketConfig) {
    this.gate = new SeqGate<WsEnvelope>({
      cursorRef: cfg.lastSeqRef,
      // A confirmed hole in the dense sequence is a frame the channel layer
      // dropped (#2848): refetch the project's caches, as resync_required does.
      onGap: () => cfg.onSeqGap(),
      deliver: (envelope) => this.dispatch(envelope),
    });
  }

  // Parse → seq-gate → O(1) dispatch for one incoming frame.
  private readonly handleMessage = (event: MessageEvent<string>): void => {
    if (this.stopped) return;
    let envelope: WsEnvelope;
    try {
      envelope = JSON.parse(event.data) as WsEnvelope;
    } catch {
      return;
    }

    // --- ADR-0236 (#321) / ADR-1285 (#4386): replay sequence ordering ---
    // A numeric seq is the project's dense sequence. The gate drops one already
    // applied (the replay↔live overlap, a redelivered replay), applies the next one
    // immediately, and holds one that overtook its predecessor until the
    // predecessor lands or a short window expires. Frames without a seq (presence,
    // task_run_*, control frames, legacy servers) are never gated.
    const seq = envelope.seq;
    if (typeof seq === 'number') {
      this.gate.accept(seq, envelope);
      return;
    }
    this.dispatch(envelope);
  };

  // O(1) dispatch. An unrecognized event_type has no handler and is a no-op
  // (e.g. task_duration_changed, intentionally unregistered). Guard the dynamic
  // lookup with Object.hasOwn so an inherited Object.prototype key arriving as
  // event_type ("constructor", "toString", "__proto__", …) can never resolve to a
  // prototype method and be invoked (CodeQL js/unvalidated-dynamic-method-call;
  // event_type is off the wire frame).
  private dispatch(envelope: WsEnvelope): void {
    const { event_type, payload, replayed } = envelope;
    dispatchHandlers(this.cfg.eventHandlers, event_type, payload, replayed);
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.retryTimer = setTimeout(() => {
      if (this.stopped) return;
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
      this.connect();
    }, fullJitterDelay(this.backoffMs));
  }

  private connect(): void {
    if (this.stopped || !this.cfg.mountedRef.current) return;

    const pid = this.cfg.projectIdRef.current;
    const token = this.cfg.tokenRef.current;
    if (!pid || !token) return;

    // Mint a single-use ticket, then open the socket with ?ticket= (ADR-0141)
    // so no JWT ever appears in a WebSocket URL / access log. Tickets are
    // single-use, so this runs on every (re)connect.
    void fetchWsTicket()
      .then((ticket) => {
        // The component may have unmounted, or projectId changed, during the
        // ticket round-trip — bail rather than open a stale socket.
        if (this.stopped || !this.cfg.mountedRef.current || this.cfg.projectIdRef.current !== pid)
          return;
        // Pass the last-processed sequence so a reconnect replays only the
        // missed events (ADR-0236). 0 on a fresh mount → the server skips
        // replay and the initial REST load provides current state.
        this.openSocket(pid, ticket, this.cfg.lastSeqRef.current);
      })
      .catch(() => {
        if (this.stopped || !this.cfg.mountedRef.current) return;
        // A failed mint usually means the session expired (apiClient already
        // ran refresh-and-retry). Treat it like the 4001 auth-reject close so
        // we don't retry into a void; otherwise back off and try again.
        if (useAuthStore.getState().sessionExpired) {
          useWsConnectionStore.getState().markFailed();
          return;
        }
        useWsConnectionStore.getState().markDisconnected();
        this.scheduleReconnect();
      });
  }

  private openSocket(pid: string, ticket: string, since: number): void {
    const base = `${WS_BASE}/ws/v1/projects/${pid}/?ticket=${encodeURIComponent(ticket)}`;
    // Only append &since= on a reconnect that has processed events (since > 0);
    // a fresh connect omits it so the server streams live without replay.
    const url = since > 0 ? `${base}&since=${since}` : base;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('message', this.handleMessage);

    ws.addEventListener('close', (event) => {
      if (this.stopped || !this.cfg.mountedRef.current) return;
      // ADR-1285 (#4386): any held frame is still waiting for its predecessor.
      // Drop it, cursor untouched, before any reconnect path below. Otherwise the
      // 750 ms window would expire during the >= 1 s backoff and apply it, moving
      // the cursor past the hole, and `?since=` would never replay the
      // predecessor. The replay re-sends both, in order.
      this.gate.dropHeld();
      // Policy refusal: this caller's role does not get live updates, or the
      // membership was revoked/demoted mid-session (`connection_evict`). Terminal
      // and not a fault — retrying can only be refused again, so stop, and do not
      // report it as `stale` (#4375). Reachable only because the consumer now
      // accepts before closing; a pre-accept close arrives here as 1006.
      if (event.code === WS_CLOSE_FORBIDDEN) {
        useWsConnectionStore.getState().markRefused();
        this.cfg.onRefused?.(pid);
        return;
      }
      // Server-side auth rejection: the ticket did not resolve to an active user.
      // Without this branch the socket would silently retry forever while the cache
      // stayed alive and the user kept editing into a void (#352). The FIRST one
      // re-mints rather than declaring the session dead: a ticket lives 30 s and is
      // single-use, so a tab suspended between mint and dial gets a 4001 on a
      // healthy session. The re-mint goes through apiClient's refresh-and-retry, so
      // a truly expired session fails there and lands in `connect()`'s catch.
      if (event.code === WS_CLOSE_UNAUTHENTICATED) {
        if (!this.authRejected) {
          this.authRejected = true;
          this.connect();
          return;
        }
        useWsConnectionStore.getState().markFailed();
        useAuthStore.getState().markSessionExpired();
        window.dispatchEvent(new CustomEvent('auth:sessionExpired'));
        return;
      }
      // Retryable close (network drop, server restart, idle timeout):
      // escalate the connection state (reconnecting → stale after a few
      // attempts) and schedule an exponential-backoff reconnect.
      useWsConnectionStore.getState().markDisconnected();
      this.scheduleReconnect();
    });

    ws.addEventListener('open', () => {
      if (this.stopped) return;
      // An accepted socket is not yet a live one: a policy refusal is
      // accept-then-close (#4375), so `open` fires and the 4001/4003 close follows
      // in the same tick. Marking live here is still right for every healthy
      // connect; a refusal's close handler overwrites it immediately. The auth
      // retry flag is reset only on an open that the server did not refuse — see
      // the `message` reset below.
      this.backoffMs = 1_000; // reset on successful connection
      useWsConnectionStore.getState().markLive();
    });
    ws.addEventListener(
      'message',
      () => {
        if (this.stopped) return;
        this.authRejected = false;
      },
      { once: true },
    );
  }

  // Initial handshake. Retries are driven from the close handler and must not
  // reset the connection state back to `connecting`.
  start(): void {
    useWsConnectionStore.getState().markConnecting();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    // Drop held frames, cursor untouched (see SeqGate.dropHeld): a held frame must
    // not be delivered after teardown, possibly into a project the user has left.
    // A same-project successor controller replays it from the cursor. `stopped`
    // keeps this controller's late close/open/timer events from reconnecting or
    // touching the cursor and connection store the successor now owns (#4422).
    this.gate.dispose();
    if (this.ws) {
      this.ws.removeEventListener('message', this.handleMessage);
      this.ws.close();
    }
    // Reset to idle so a stale `live`/`failed` does not linger after leaving
    // the project (StatusBar also gates the pill on projectId).
    useWsConnectionStore.getState().markConnecting();
  }
}

export interface UseProjectWebSocketOptions {
  /**
   * The project's `can_subscribe_live` — the server's verdict on whether its
   * socket will accept this caller (#4375). `false` means the consumer would
   * refuse with 4003, so no ticket is minted, no socket is opened, and the store
   * goes straight to `refused` (which relaxes the fallback poll). `undefined`
   * (unknown) dials anyway: the server is the enforcement point, and a refusal now
   * arrives as a terminal 4003 rather than an endless retry.
   */
  liveUpdates?: boolean;
}

export function useProjectWebSocket(
  projectId: string | null | undefined,
  options: UseProjectWebSocketOptions = {},
): void {
  const { liveUpdates } = options;
  const queryClient = useQueryClient();
  const accessToken = useAuthStore((s) => s.accessToken);
  const setRecalculating = useSchedulerStore((s) => s.setRecalculating);
  const setCpmError = useSchedulerStore((s) => s.setCpmError);
  const setCpmComplete = useSchedulerStore((s) => s.setCpmComplete);
  const addRun = useTaskRunStore((s) => s.addRun);
  const updateProgress = useTaskRunStore((s) => s.updateProgress);
  const completeRun = useTaskRunStore((s) => s.completeRun);
  const failRun = useTaskRunStore((s) => s.failRun);
  const cancelRun = useTaskRunStore((s) => s.cancelRun);
  const addPresenceUser = usePresenceStore((s) => s.addUser);
  const removePresenceUser = usePresenceStore((s) => s.removeUser);

  // Stable refs so the reconnect loop doesn't capture stale closures.
  const projectIdRef = useRef(projectId);
  const tokenRef = useRef(accessToken);
  projectIdRef.current = projectId;
  tokenRef.current = accessToken;

  // Track whether the component is still mounted so we don't reconnect after unmount.
  const mountedRef = useRef(true);

  // Trailing-debounce state for coalescing burst-prone invalidations (tasks,
  // dependencies, and the board activity feed). The set accumulates which query
  // keys a burst touched; the timer flushes them as a single invalidation per key
  // once the burst goes quiet (#773).
  const pendingInvalidationsRef = useRef<Set<InvalidateKey>>(new Set());
  const invalidateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // ADR-0152 (#327): highest task_updated server_version observed per task, so a
  // duplicate or out-of-order replayed delta is ignored rather than triggering a
  // redundant refetch.
  const seenTaskVersionsRef = useRef<Map<string, number>>(new Map());

  // ADR-0236 (#321), ADR-1285 (#4386): the contiguous replay cursor for the
  // current project — the highest seq applied with nothing missing below it (a
  // frame held by the reorder gate does not advance it). Sent as ?since= on
  // reconnect so the server replays exactly what is owed, and used to drop a
  // replay↔live duplicate (or a re-delivered replay) at the same seq.
  //
  // Held frames are dropped, cursor untouched, whenever the socket goes away: on a
  // retryable close (the controller's close handler) and on stop() (a token-refresh
  // reconnect or unmount). Both reconnect paths dial ?since=<this cursor>, so the
  // replay re-sends the hole and the dropped frames, in order. A project switch
  // also drops them, and then zeroes the cursor below. The new project starts
  // fresh, and nothing from the old one is owed.
  //
  // lastSeqProjectRef guards that reset: the cursor is zeroed only when the
  // project actually changes, NOT on a token-refresh reconnect (which must keep
  // replaying across the gap).
  const lastSeqRef = useRef<number>(0);
  const lastSeqProjectRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (invalidateTimerRef.current !== null) {
        clearTimeout(invalidateTimerRef.current);
        invalidateTimerRef.current = null;
      }
    };
  }, []);

  // The #4831 marker refresher outlives a socket re-dial: a token refresh re-runs
  // the socket effect, but an already-applied failure frame is not replayed (the
  // cursor is past it), so disposing the follow-up there would drop the banner
  // until a reload. It is rebuilt only when the project changes.
  const scheduleMarkerRef = useRef<ScheduleMarkerRefresher | null>(null);
  useEffect(() => {
    const refresher = createScheduleMarkerRefresher(queryClient, () => projectIdRef.current);
    scheduleMarkerRef.current = refresher;
    return () => {
      refresher.dispose();
      if (scheduleMarkerRef.current === refresher) scheduleMarkerRef.current = null;
    };
  }, [queryClient, projectId]);

  useEffect(() => {
    // Re-arm mountedRef so connect() doesn't exit early after the previous
    // cleanup set it false on a projectId/token change.
    mountedRef.current = true;

    // ADR-0236: reset the replay cursor only when the project actually changes,
    // not on a token-refresh reconnect (which must keep replaying across the gap).
    if (lastSeqProjectRef.current !== projectId) {
      lastSeqRef.current = 0;
      lastSeqProjectRef.current = projectId;
    }

    if (!projectId || !accessToken) return;

    // The server has already said it will refuse this caller (#4375): do not mint
    // a ticket or dial a socket, and report `refused` rather than leaving the store
    // in `connecting` — which every polling hook reads as "socket down, poll at
    // 30 s". Cleanup resets to idle exactly as `controller.stop()` does.
    if (liveUpdates === false) {
      useWsConnectionStore.getState().markRefused();
      return () => {
        useWsConnectionStore.getState().markConnecting();
      };
    }

    const scheduleInvalidate = makeScheduleInvalidate(queryClient, projectIdRef, {
      pending: pendingInvalidationsRef,
      timer: invalidateTimerRef,
    });

    // event_type → handler dispatch table. Handlers receive queryClient / refs /
    // store setters through the `deps` bag; grouped event types register one
    // shared handler under every member key. The controller's handleMessage is
    // a flat O(1) lookup into this table (#2081).
    // Rebuilt from empty on every effect run, so a re-render that re-runs the effect
    // cannot accumulate duplicates in an additive table (#3050).
    const eventHandlers: WsHandlerTable = {};
    const on: OnFn = (types, handler) => addHandler(eventHandlers, types, handler);

    const taskRowSplicer = createTaskRowSplicer({
      queryClient,
      getProjectId: () => projectIdRef.current,
      fallback: () => scheduleInvalidate('tasks'),
    });

    registerEventHandlers(on, {
      queryClient,
      projectIdRef,
      seenTaskVersionsRef,
      lastSeqRef,
      scheduleInvalidate,
      taskRowSplicer,
      refreshScheduleFailedMarker: (outcome) => {
        scheduleMarkerRef.current?.refresh(outcome);
        // A run that moved no date still settles which engine run the dates came from.
        void queryClient.invalidateQueries({ queryKey: ['unscheduled', projectIdRef.current] });
      },
      setRecalculating,
      setCpmError,
      setCpmComplete,
      addRun,
      updateProgress,
      completeRun,
      failRun,
      cancelRun,
      addPresenceUser,
      removePresenceUser,
    });

    const controller = new ProjectSocketController({
      projectIdRef,
      tokenRef,
      mountedRef,
      lastSeqRef,
      eventHandlers,
      // Re-read the verdict so a member evicted mid-session (4003 via
      // `connection_evict`) flips `liveUpdates` to false and is not re-dialed on
      // the next token refresh.
      onRefused: (pid) => {
        void queryClient.invalidateQueries({ queryKey: ['project', pid] });
      },
      onSeqGap: () => invalidateProjectCaches(queryClient, projectIdRef),
    });
    controller.start();

    return () => {
      mountedRef.current = false;
      controller.stop();
      taskRowSplicer.dispose();
      // Drop any pending coalesced invalidation — the project/token changed, so
      // the new effect run will refetch the correct project's caches on its own.
      if (invalidateTimerRef.current !== null) {
        clearTimeout(invalidateTimerRef.current);
        invalidateTimerRef.current = null;
        pendingInvalidationsRef.current = new Set();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, accessToken, liveUpdates]);
}
