/**
 * Live updates for the program schedule view (ADR-0182, ADR-0091).
 *
 * There is no program-level WebSocket channel in 0.3, so the program schedule
 * view subscribes to **each member project's** existing channel group and
 * refetches the compute-on-read `GET /programs/{id}/schedule/` whenever a
 * schedule-affecting event arrives. The server answers from the current state of
 * every member project, so any per-project dependency/CPM change can move the
 * cross-project critical path.
 *
 * Why a purpose-built socket instead of {@link useProjectWebSocket}: that hook
 * writes the shared scheduler/task-run/presence stores, which drive the global
 * TaskRunIndicator and presence UI. Mounting it once per member project would
 * surface a spurious "tasks running" indicator on the program page from another
 * project's recalc. This subscriber touches no global store — it only invalidates
 * the program-schedule query — so the program page stays side-effect free.
 */
import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/authStore';
import { useDemoMode } from '@/hooks/useDemoMode';
import { fetchWsTicket } from '@/api/wsTicket';
import { WS_CLOSE_FORBIDDEN, WS_CLOSE_UNAUTHENTICATED } from '@/stores/wsConnectionStore';
import { fullJitterDelay } from '@/lib/reconnectBackoff';

const WS_BASE = (() => {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}`;
})();

const MAX_BACKOFF_MS = 30_000;
const INVALIDATE_DEBOUNCE_MS = 300;

/**
 * WebSocket event types that can change the merged program schedule. Anything
 * touching a task's dates/structure, a dependency, a sprint window, or a member
 * project's lifecycle is included; collaboration noise (comments, reactions,
 * presence) is deliberately excluded so the program schedule only refetches when
 * the chart can actually change.
 *
 * `task_created` is deliberately absent and `task_updated` is filtered by field
 * (below): a write that can move a date, or add or remove a bar, requests a
 * recalculation on the server, whose end reports it. Refetching on the write too
 * would run the merged pass twice per edit for every open page, the first time
 * before the recalculation it is waiting for (#4094).
 *
 * That makes every way a recalculation can end part of this set, not only
 * `cpm_complete`: a refused run sends `task_run_failed`, a timed-out one
 * `task_run_failed` and `cpm_error`, a canceled one `task_run_cancelled`. The edit
 * is saved in all of them and this page's endpoint computes from the saved tasks, so
 * without these the page would keep showing the plan from before the edit.
 */
const SCHEDULE_AFFECTING_EVENTS: ReadonlySet<string> = new Set([
  'task_dates_updated',
  'cpm_complete',
  'cpm_error',
  'task_run_completed',
  'task_run_failed',
  'task_run_cancelled',
  'task_updated',
  'task_deleted',
  'tasks_reordered',
  'tasks_restructured',
  'tasks_bulk_mutated',
  'phases_reordered',
  'dependency_created',
  'dependency_updated',
  'dependency_deleted',
  // #3770: the aggregated form POST /tasks/bulk/ emits for a batch of applied
  // edges — never a per-edge dependency_created for a bulk request.
  'dependency_bulk_created',
  // 0.4 alias of the above, dual-emitted through 0.5 and removed in 0.6 (#4481).
  // TODO(#5096): drop this alias in 0.6.
  'dependencies_bulk_created',
  'sprint_created',
  'sprint_updated',
  'sprint_deleted',
  'sprint_activated',
  'sprint_cancelled',
  'sprint_closed',
  'sprint_scope_changed',
  'milestone_rollup_updated',
  'milestone_forecast_updated',
  'project_updated',
  'project_archived',
  'project_unarchived',
  'project_deleted',
]);

/**
 * Task runs whose end, however it ends, cannot move the merged schedule. A Monte Carlo run
 * (#2273) only refreshes the project's forecast cache, and every member project's
 * forecast would otherwise trigger a merged-CPM refetch here. Keyed on the
 * `task_name` the server names on every terminal `task_run_*` event; an event
 * without one (an older API pod mid-rollout) still refetches, the safe direction.
 */
const NON_SCHEDULE_TASK_RUNS: ReadonlySet<string> = new Set(['scheduling.monte_carlo']);

/** The terminal task-run events, each of which names its `task_name`. */
const TASK_RUN_ENDED_EVENTS: ReadonlySet<string> = new Set([
  'task_run_completed',
  'task_run_failed',
  'task_run_cancelled',
]);

/**
 * Fields this page shows that a `task_updated` can change with no recalculation
 * behind it. The server skips the recalculation only for `name`, `notes` and
 * `board_lane` (`_NON_SCHEDULE_TASK_FIELDS`), and of those the page renders the name alone, so a rename has no other signal. A field added to that
 * server list and shown here must be added here too.
 */
const FIELDS_WITHOUT_RECALC: ReadonlySet<unknown> = new Set(['name']);

/** Whether one socket frame can change the merged program schedule. */
function isScheduleAffectingFrame(envelope: {
  event_type?: string;
  payload?: { task_name?: unknown; changed_fields?: unknown } | null;
}): boolean {
  const { event_type: eventType } = envelope;
  if (!eventType || !SCHEDULE_AFFECTING_EVENTS.has(eventType)) return false;
  if (TASK_RUN_ENDED_EVENTS.has(eventType)) {
    const taskName = envelope.payload?.task_name;
    if (typeof taskName === 'string' && NON_SCHEDULE_TASK_RUNS.has(taskName)) return false;
  }
  if (eventType === 'task_updated') {
    // A frame that names no fields (a token-authenticated inbound write) is "unknown",
    // and unknown refetches.
    const fields = envelope.payload?.changed_fields;
    if (Array.isArray(fields) && fields.length > 0) {
      return fields.some((field) => FIELDS_WITHOUT_RECALC.has(field));
    }
  }
  return true;
}

interface MemberProjectScheduleChannelProps {
  projectId: string;
  /** True once this project's socket refused the caller (4003) on this page. */
  isRefused: (projectId: string) => boolean;
  /** Record a 4003 so no later effect run (e.g. a token refresh) re-dials it. */
  onRefused: (projectId: string) => void;
  /** Report a schedule-affecting event; the parent's shared debounce coalesces them. */
  onScheduleAffecting: () => void;
  /** Report an event that changes only the slip-conflict or pending-link lists. */
  onSideListEvent: (eventType: string) => void;
}

/** What the shared debounce can refetch: the merged schedule and its two side lists. */
type RefetchTarget = 'schedule' | 'slip-conflicts' | 'pending-incoming-deps';

/** One socket to a single member project's channel; invalidates the program schedule. */
function MemberProjectScheduleChannel({
  projectId,
  isRefused,
  onRefused,
  onScheduleAffecting,
  onSideListEvent,
}: MemberProjectScheduleChannelProps) {
  const accessToken = useAuthStore((s) => s.accessToken);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!accessToken) return;

    let ws: WebSocket | null = null;
    let backoffMs = 1_000;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    // A 4001 since the last socket that delivered a frame — see the close handler.
    let authRejected = false;
    // Per effect run, set by cleanup. The shared mountedRef is re-armed
    // synchronously by the next run, so it cannot tell this run's late events
    // from its successor's (#4422).
    let stopped = false;

    const handleMessage = (event: MessageEvent<string>) => {
      if (stopped) return;
      try {
        const envelope = JSON.parse(event.data) as Parameters<typeof isScheduleAffectingFrame>[0];
        if (isScheduleAffectingFrame(envelope)) {
          onScheduleAffecting();
        }
        if (envelope.event_type) onSideListEvent(envelope.event_type);
      } catch {
        // Ignore malformed frames.
      }
    };

    const scheduleReconnect = () => {
      if (stopped) return;
      retryTimer = setTimeout(() => {
        if (stopped) return;
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        connect();
      }, fullJitterDelay(backoffMs));
    };

    const openSocket = (ticket: string) => {
      const url = `${WS_BASE}/ws/v1/projects/${projectId}/?ticket=${encodeURIComponent(ticket)}`;
      ws = new WebSocket(url);
      ws.addEventListener('message', handleMessage);
      // Only a socket that actually delivered a frame earns back the 4001 re-mint
      // allowance: a refusal is accept-then-close (#4375), so `open` fires for a
      // refused socket too, and resetting there would re-mint forever.
      ws.addEventListener(
        'message',
        () => {
          if (stopped) return;
          authRejected = false;
        },
        { once: true },
      );
      ws.addEventListener('open', () => {
        if (stopped) return;
        backoffMs = 1_000;
      });
      ws.addEventListener('close', (closeEvent) => {
        if (stopped || !mountedRef.current) return;
        // 4003: the caller's role on THIS member project does not get live
        // updates (a Viewer, or not a member). Terminal — every retry is refused
        // again, so stop rather than re-minting a ticket on a 30 s backoff for as
        // long as the page is open (#4375). The program schedule query still
        // refreshes from the other member projects' channels and on remount.
        if (closeEvent.code === WS_CLOSE_FORBIDDEN) {
          onRefused(projectId);
          return;
        }
        // 4001: the ticket did not resolve. The first one re-mints once — a ticket
        // lives 30 s and is single-use, so an aged ticket is not an expired session.
        // A second in a row is a real auth failure: stop, and let the apiClient
        // refresh path (and the project socket) drive re-auth.
        if (closeEvent.code === WS_CLOSE_UNAUTHENTICATED) {
          if (authRejected) return;
          authRejected = true;
          connect();
          return;
        }
        scheduleReconnect();
      });
    };

    const connect = () => {
      if (stopped || !mountedRef.current || !accessToken) return;
      // A refusal outlives this effect: the effect re-runs on every access-token
      // refresh (~15 min), and without this guard each run would re-mint a ticket
      // and re-handshake a project that already said no (#4375).
      if (isRefused(projectId)) return;
      void fetchWsTicket()
        .then((ticket) => {
          if (stopped || !mountedRef.current) return;
          openSocket(ticket);
        })
        .catch(() => {
          if (stopped || !mountedRef.current) return;
          // A failed mint usually means the session expired; the project page's
          // own socket surfaces that. Back off and retry unless expired.
          if (useAuthStore.getState().sessionExpired) return;
          scheduleReconnect();
        });
    };

    connect();

    return () => {
      stopped = true;
      mountedRef.current = false;
      if (retryTimer !== null) clearTimeout(retryTimer);
      if (ws) {
        ws.removeEventListener('message', handleMessage);
        ws.close();
      }
    };
  }, [projectId, accessToken, isRefused, onRefused, onScheduleAffecting, onSideListEvent]);

  return null;
}

export interface ProgramScheduleLiveSyncProps {
  programId: string;
  /** Member project ids to subscribe to (one socket each). */
  projectIds: string[];
}

/**
 * Mounts one {@link MemberProjectScheduleChannel} per member project. Rendered
 * by the program schedule page; renders nothing. Each child's socket lifecycle
 * is keyed by project id, so a project added to / removed from the program
 * cleanly opens / closes its subscription.
 */
export function ProgramScheduleLiveSync({ programId, projectIds }: ProgramScheduleLiveSyncProps) {
  const queryClient = useQueryClient();
  // The read-only demo refuses the ticket POST every channel starts with, so no
  // socket could connect; mounting one would only retry forever (as ProjectShell).
  const { isDemoReadOnly } = useDemoMode();
  // ONE debounce for every member project's socket (#2839). Each refetch is a
  // merged CPM pass on the server, rate-limited per account; a per-channel timer
  // let N busy projects send N refetches per window, so the page's ceiling grew
  // with the program's size. Shared, it is one refetch per window per open tab
  // (<= 200/min at 300 ms), whatever N is. The first event in a window starts the
  // timer and later ones ride along; the refetch fires when the window closes, so
  // it still starts after every event in it.
  // The slip badge and pending-link lists have their own queries (D2/D4), two per
  // lane for the links, so they share the window: a frame names what it changed and
  // the flush refetches each named target once.
  const pendingRef = useRef<Set<RefetchTarget>>(new Set());
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queueRefetch = useCallback(
    (target: RefetchTarget) => {
      pendingRef.current.add(target);
      if (debounceRef.current !== null) return;
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null;
        const targets = [...pendingRef.current];
        pendingRef.current.clear();
        for (const name of targets) {
          void queryClient.invalidateQueries({
            queryKey: name === 'schedule' ? ['programs', programId, 'schedule'] : [name],
          });
        }
      }, INVALIDATE_DEBOUNCE_MS);
    },
    [queryClient, programId],
  );
  useEffect(() => {
    const pending = pendingRef.current;
    return () => {
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      pending.clear();
    };
  }, [programId]);
  const onScheduleAffecting = useCallback(() => queueRefetch('schedule'), [queueRefetch]);
  // Projects whose socket refused this caller (4003) during this page's life. Held
  // here, above the per-project channels, so it survives both a channel's effect
  // re-run and a channel remount when the lane list changes (#4375).
  const refusedRef = useRef<Set<string>>(new Set());
  const onSideListEvent = useCallback(
    (eventType: string) => {
      if (eventType.startsWith('slip_conflict')) queueRefetch('slip-conflicts');
      else if (eventType.startsWith('dependenc')) queueRefetch('pending-incoming-deps');
    },
    [queueRefetch],
  );

  const isRefused = useCallback((projectId: string) => refusedRef.current.has(projectId), []);
  const onRefused = useCallback(
    (projectId: string) => {
      refusedRef.current.add(projectId);
      // Re-read the lanes: a member demoted or removed mid-session comes back with
      // `can_subscribe_live: false`, and the page then stops mounting the channel.
      void queryClient.invalidateQueries({ queryKey: ['programs', programId, 'schedule'] });
    },
    [queryClient, programId],
  );
  return (
    <>
      {(isDemoReadOnly ? [] : projectIds).map((projectId) => (
        <MemberProjectScheduleChannel
          key={projectId}
          projectId={projectId}
          isRefused={isRefused}
          onRefused={onRefused}
          onScheduleAffecting={onScheduleAffecting}
          onSideListEvent={onSideListEvent}
        />
      ))}
    </>
  );
}
