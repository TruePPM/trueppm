/**
 * Tests for the useScheduleTasks API mapper (mapTask) and pagination loop.
 */
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import {
  mapTask,
  deriveBarGeometry,
  applyTaskDatesDelta,
  keysetCursorFromNext,
  scheduleRowToApiTask,
  HYDRATION_RETRY_DELAYS_MS,
  isSlimScheduleCache,
  useScheduleTasks,
  type ApiDependency,
  type ApiTask,
  type TaskDatesDelta,
} from './useScheduleTasks';
import {
  LIVE_POLL_INTERVAL_MS,
  REFUSED_POLL_INTERVAL_MS,
  useWsConnectionStore,
} from '@/stores/wsConnectionStore';
import { useDemoOverlayStore } from '@/stores/demoOverlayStore';
import type { TaskScheduleRow } from '@/api/types';
import type { TaskLink } from '@/types';

// ---------------------------------------------------------------------------
// Mocks for hook tests
// ---------------------------------------------------------------------------

const getMock = vi.hoisted(() => vi.fn());

vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'proj-1' }));

function makeWrapper(qc: QueryClient) {
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  }
  return Wrapper;
}

// ---------------------------------------------------------------------------
// Shared fixture
// ---------------------------------------------------------------------------

const base: ApiTask = {
  id: 'abc',
  wbs_path: '1.2',
  name: 'Backend work',
  early_start: '2026-10-05',
  early_finish: '2026-10-15',
  planned_start: null,
  duration: 10,
  percent_complete: 60,
  status: 'IN_PROGRESS',
  is_critical: true,
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  actual_start: null,
  actual_finish: null,
  schedule_variance_days: null,
  baseline_start: null,
  baseline_finish: null,
  late_finish: null,
  optimistic_duration: null,
  most_likely_duration: null,
  pessimistic_duration: null,
  estimate_status: null,
  total_float: null,
  story_points: null,
  remaining_points: null,
};

describe('useScheduleTasks mapper', () => {
  it('maps a normal API task to Task shape', () => {
    const task = mapTask(base);
    expect(task.id).toBe('abc');
    expect(task.wbs).toBe('1.2');
    expect(task.start).toBe('2026-10-05');
    expect(task.isCritical).toBe(true);
    expect(task.isComplete).toBe(false);
    expect(task.isMilestone).toBe(false);
    expect(task.isSummary).toBe(false);
    expect(task.baselineStart).toBeUndefined();
  });

  it('serves a SUMMARY the server duration, not a recomputed calendar span (#3530)', () => {
    // Oct 5 → Oct 15 is 10 calendar days but 9 working days. The mapper used to
    // overwrite the API's `duration` with the calendar number for summary rows,
    // mirroring a backend that stored the same wrong unit in a working-days
    // column. Both halves are fixed: the server value is authoritative, and it is
    // what the Σ cell renders as "9d" beside its leaves' working-day durations.
    const summary = mapTask({ ...base, is_summary: true, duration: 9 });
    expect(summary.duration).toBe(9);
    // The bar itself is unaffected — it draws from the CPM dates, not `duration`.
    expect(summary.start).toBe('2026-10-05');
    expect(summary.finish).toBe('2026-10-15');
  });

  it('maps the classification taxonomy (type / governance_class / delivery_mode)', () => {
    const task = mapTask({
      ...base,
      type: 'spike',
      governance_class: 'gated',
      delivery_mode: 'kanban',
    });
    expect(task.taskType).toBe('spike');
    expect(task.governanceClass).toBe('gated');
    expect(task.deliveryMode).toBe('kanban');
  });

  it('reads the decimal-string assignment units as a number (#4484)', () => {
    const task = mapTask({
      ...base,
      assignments: [{ resource_id: 'r1', resource_name: 'Ada', units: '0.50' }],
    });
    // Strict equality matters: the bulk-edit preview compares `units` with `===`.
    expect(task.assignees[0].units).toBe(0.5);
  });

  it('leaves taxonomy fields undefined on legacy payloads that omit them', () => {
    const task = mapTask(base);
    expect(task.governanceClass).toBeUndefined();
    expect(task.deliveryMode).toBeUndefined();
  });

  it('maps the agent-task fields, undefined when absent (ADR-1485 child 14)', () => {
    const task = mapTask({
      ...base,
      executor_kind: 'agent',
      agent_state: 'refused',
      agent_refusal_reason: 'out of scope',
      on_behalf_of: 7,
    });
    expect(task.executorKind).toBe('agent');
    expect(task.agentState).toBe('refused');
    expect(task.agentRefusalReason).toBe('out of scope');
    expect(task.onBehalfOf).toBe(7);
    expect(mapTask(base).executorKind).toBeUndefined();
  });

  it('maps the server-declared sprint date lock, undefined when absent (#2984)', () => {
    expect(mapTask({ ...base, dates_locked_by_sprint: true }).datesLockedBySprint).toBe(true);
    expect(mapTask({ ...base, dates_locked_by_sprint: false }).datesLockedBySprint).toBe(false);
    expect(mapTask(base).datesLockedBySprint).toBeUndefined();
  });

  it('maps free_float, and reads an older payload without it as "not computed" (#3344)', () => {
    expect(mapTask({ ...base, free_float: 2 }).freeFloat).toBe(2);
    expect(mapTask({ ...base, free_float: 0 }).freeFloat).toBe(0);
    // `?? null` and not `?? 0`: a payload predating the field has not told us
    // this task has no slack, it has told us nothing.
    expect(mapTask(base).freeFloat).toBeNull();
  });

  it('maps late_finish onto the web Task (issue #1493)', () => {
    const task = mapTask({ ...base, late_finish: '2026-11-01' });
    expect(task.lateFinish).toBe('2026-11-01');
  });

  it('leaves lateFinish undefined before the first CPM run (late_finish null)', () => {
    const task = mapTask(base);
    expect(task.lateFinish).toBeUndefined();
  });

  it('maps the progressive-disclosure annotations (#2317)', () => {
    const task = mapTask({
      ...base,
      has_related_links: true,
      has_recurrence: true,
      recurrence_template_id: 'tpl',
    });
    expect(task.hasRelatedLinks).toBe(true);
    expect(task.hasRecurrence).toBe(true);
    expect(task.recurrenceTemplateId).toBe('tpl');
  });

  it('defaults the disclosure annotations to false on payloads that omit them', () => {
    // A row from a path that bypasses annotate_tasks_queryset (or a pre-field
    // WebSocket delta) must read as NOT populated, so the drawer offers the
    // section behind "Add detail" rather than expanding it empty.
    const task = mapTask(base);
    expect(task.hasRelatedLinks).toBe(false);
    expect(task.hasRecurrence).toBe(false);
    expect(task.recurrenceTemplateId).toBeNull();
  });

  it('maps server-derived can_edit / can_delete capabilities (ADR-0133)', () => {
    const task = mapTask({ ...base, can_edit: true, can_delete: false });
    expect(task.canEdit).toBe(true);
    expect(task.canDelete).toBe(false);
  });

  it('preserves undefined capabilities on pre-field payloads so the drawer can fall back', () => {
    // A WebSocket-synced row that predates the field must NOT be coerced to false —
    // the drawer's `canEdit ?? canEditTask(role)` fallback depends on undefined.
    const task = mapTask(base);
    expect(task.canEdit).toBeUndefined();
    expect(task.canDelete).toBeUndefined();
  });

  it('uses early_finish for leaf tasks once CPM has produced it', () => {
    const task = mapTask(base);
    expect(task.finish).toBe('2026-10-15');
  });

  it('falls back to start + duration when early_finish is missing (pre-CPM)', () => {
    const task = mapTask({ ...base, early_finish: null });
    // 2026-10-05 + 10 calendar days = 2026-10-15
    expect(task.finish).toBe('2026-10-15');
  });

  it('summary leaf parity: leaf finish matches early_finish so summary roll-up does not visibly extend past its widest child', () => {
    const validate = mapTask({
      ...base,
      id: 'validate',
      early_start: '2026-05-28',
      early_finish: '2026-06-10',
      planned_start: null,
      duration: 10,
    });
    const engSummary = mapTask({
      ...base,
      id: 'eng',
      is_summary: true,
      early_start: '2026-05-11',
      early_finish: '2026-06-10',
      planned_start: null,
      duration: 30,
    });
    expect(validate.finish).toBe(engSummary.finish);
  });

  it('falls back to empty string when CPM has not run (null early_start)', () => {
    const task = mapTask({
      ...base,
      id: 'xyz',
      early_start: null,
      early_finish: null,
      planned_start: null,
      duration: 5,
      percent_complete: 0,
      status: 'NOT_STARTED',
    });
    expect(task.start).toBe('');
    expect(task.finish).toBe('');
  });

  it('marks isComplete when percent_complete is 100', () => {
    expect(mapTask({ ...base, percent_complete: 100 }).isComplete).toBe(true);
  });

  // ---- max(planned_start, early_start) logic ----

  it('uses planned_start when CPM has not run yet (early_start null)', () => {
    const task = mapTask({ ...base, planned_start: '2026-11-01', early_start: null });
    expect(task.start).toBe('2026-11-01');
  });

  it('uses early_start when no SNET constraint (planned_start null)', () => {
    const task = mapTask({ ...base, planned_start: null, early_start: '2026-10-05' });
    expect(task.start).toBe('2026-10-05');
  });

  it('uses early_start when dependency pushes it later than planned_start', () => {
    const task = mapTask({
      ...base,
      planned_start: '2026-10-05',
      early_start: '2026-10-20',
    });
    expect(task.start).toBe('2026-10-20');
  });

  it('uses planned_start right after drag (planned_start > stale early_start)', () => {
    const task = mapTask({
      ...base,
      planned_start: '2026-11-01',
      early_start: '2026-10-05',
    });
    expect(task.start).toBe('2026-11-01');
  });

  it('uses either when planned_start equals early_start', () => {
    const task = mapTask({
      ...base,
      planned_start: '2026-10-05',
      early_start: '2026-10-05',
    });
    expect(task.start).toBe('2026-10-05');
  });

  // ---- actual dates ----

  it('maps actual dates when present', () => {
    const task = mapTask({
      ...base,
      actual_start: '2026-10-06',
      actual_finish: '2026-10-16',
      schedule_variance_days: 1,
    });
    expect(task.actualStart).toBe('2026-10-06');
    expect(task.actualFinish).toBe('2026-10-16');
    expect(task.scheduleVarianceDays).toBe(1);
  });

  it('maps the server working-time baseline variance (#4203)', () => {
    expect(mapTask({ ...base, baseline_finish_variance_days: 0 }).baselineFinishVarianceDays).toBe(
      0,
    );
    expect(
      mapTask({ ...base, baseline_finish_variance_days: null }).baselineFinishVarianceDays,
    ).toBeNull();
    // A payload that predates the field leaves it undefined, so the chip falls back.
    expect(mapTask(base).baselineFinishVarianceDays).toBeUndefined();
  });

  it('maps actual dates as undefined when null', () => {
    const task = mapTask(base);
    expect(task.actualStart).toBeUndefined();
    expect(task.actualFinish).toBeUndefined();
    expect(task.scheduleVarianceDays).toBeNull();
  });

  // ---- summary task rollup ----

  it('summary: finish uses early_finish directly (ignores duration)', () => {
    const task = mapTask({
      ...base,
      is_summary: true,
      early_start: '2026-01-06',
      early_finish: '2026-02-06',
      duration: 1,
    });
    expect(task.finish).toBe('2026-02-06');
  });

  it('summary: finish is empty string when CPM has not run yet', () => {
    const task = mapTask({
      ...base,
      is_summary: true,
      early_start: null,
      early_finish: null,
      planned_start: '2026-01-06',
      duration: 5,
    });
    expect(task.finish).toBe('');
  });

  it('summary: duration is the server value even with CPM dates present (#3530)', () => {
    // Jan 6 → Feb 6 is 31 calendar days and 23 working days. The mapper used to
    // report 31 here — the calendar count — because the CPM write-back stored the
    // same calendar span into a column documented as working days. The server now
    // stores 23, and the mapper reports whatever the server says.
    const task = mapTask({
      ...base,
      is_summary: true,
      early_start: '2026-01-06',
      early_finish: '2026-02-06',
      duration: 23,
    });
    expect(task.duration).toBe(23);
  });

  it('summary: duration is the stored value when CPM has not run', () => {
    const task = mapTask({
      ...base,
      is_summary: true,
      early_start: null,
      early_finish: null,
      duration: 5,
    });
    expect(task.duration).toBe(5);
  });

  it('summary: isSummary is propagated', () => {
    const task = mapTask({ ...base, is_summary: true });
    expect(task.isSummary).toBe(true);
  });

  it('leaf task: finish prefers early_finish (working-day-correct) over start + duration', () => {
    const task = mapTask({
      ...base,
      is_summary: false,
      early_start: '2026-10-05',
      early_finish: '2026-10-20',
      duration: 10,
    });
    expect(task.finish).toBe('2026-10-20');
  });

  // ---- sprint effort fields (issue #366) ----

  it('maps story_points and remaining_points to camelCase', () => {
    const task = mapTask({ ...base, story_points: 8, remaining_points: 5 });
    expect(task.storyPoints).toBe(8);
    expect(task.remainingPoints).toBe(5);
  });

  it('maps null story_points and remaining_points to null', () => {
    const task = mapTask({ ...base, story_points: null, remaining_points: null });
    expect(task.storyPoints).toBeNull();
    expect(task.remainingPoints).toBeNull();
  });

  it('maps absent story_points and remaining_points to null', () => {
    const task = mapTask({ ...base });
    expect(task.storyPoints).toBeNull();
    expect(task.remainingPoints).toBeNull();
  });

  // ---- sprint scope changes + milestone rollup (ADR-0060/#308, ADR-0074) ----
  // These optional payload fields are absent from `base`; without explicit
  // coverage a wire-shape change (renamed key, dropped status default) would
  // pass every test above by coincidence (#849 shape-drift guard).

  it('leaves sprintScopeChanges undefined and milestoneRollup null when the payload omits them', () => {
    const task = mapTask(base);
    expect(task.sprintScopeChanges).toBeUndefined();
    expect(task.milestoneRollup).toBeNull();
  });

  it('maps sprint_scope_changes rows to camelCase, defaulting goalImpact', () => {
    const task = mapTask({
      ...base,
      sprint_scope_changes: [
        {
          id: 'sc1',
          item_name: 'Add retry',
          added_by_name: 'Alex',
          added_at: '2026-10-06T12:00:00Z',
          status: 'pending',
        },
      ],
    });
    expect(task.sprintScopeChanges).toEqual([
      {
        id: 'sc1',
        subtaskName: 'Add retry',
        itemName: 'Add retry',
        addedByName: 'Alex',
        addedAt: '2026-10-06T12:00:00Z',
        goalImpact: false,
        status: 'pending',
      },
    ]);
  });

  it('treats legacy scope-change rows with no status as accepted (never resurface as pending)', () => {
    const task = mapTask({
      ...base,
      sprint_scope_changes: [
        {
          item_name: 'Legacy item (full)',
          added_by_name: null,
          added_at: '2026-10-01T00:00:00Z',
        },
      ],
    });
    expect(task.sprintScopeChanges?.[0].status).toBe('accepted');
    expect(task.sprintScopeChanges?.[0].itemName).toBe('Legacy item (full)');
    expect(task.sprintScopeChanges?.[0].addedByName).toBeNull();
  });

  it('passes milestone_rollup through unchanged when present', () => {
    const rollup = {
      percent_complete: 42,
      rollup_basis: 'points' as const,
      variance_days: -3,
      sprint_scope_changed: true,
      scope_change_sprint_id: 'spr-1',
      sprint_count: 2,
    };
    const task = mapTask({ ...base, is_milestone: true, milestone_rollup: rollup });
    expect(task.milestoneRollup).toEqual(rollup);
  });
});

// ---------------------------------------------------------------------------
// Hook: pagination loop
// ---------------------------------------------------------------------------

function makeApiTask(id: string): ApiTask {
  return { ...base, id, wbs_path: null };
}

// A server without the Schedule bootstrap route (#3382) — the walk tests below
// exercise the full-list read the hook falls back to.
function notFound(): Error {
  return Object.assign(new Error('Request failed with status code 404'), {
    response: { status: 404 },
  });
}

function paginatedResponse(results: ApiTask[], next: string | null = null) {
  return { data: { results, next, previous: null, count: results.length } };
}

// A count-driven fake server (issue 1519). The hook derives the full page set
// from `count` (not the `next` cursor), so `count` can advertise more rows than
// any single page returns; each `page` param selects that page's slice. This
// lets us exercise the multi-page parallel walk without materializing 200+ rows.
type GetConfig = { params?: Record<string, unknown> };

// Extract the request params from a recorded getMock call (call[1] is the axios
// config). Typed so the assertions stay free of `any`-unsafe member access.
function callParams(call: unknown[]): Record<string, unknown> {
  return (call[1] as GetConfig | undefined)?.params ?? {};
}
function countDrivenGet<T>(
  path: string,
  total: number,
  pages: Record<number, T[]>,
): (url: string, config?: GetConfig) => Promise<{ data: unknown }> {
  return (url: string, config?: GetConfig) => {
    if (url === '/schedule-tasks/') return Promise.reject(notFound());
    if (url !== path) {
      return Promise.resolve({ data: { results: [], next: null, previous: null, count: 0 } });
    }
    const page = Number(config?.params?.page ?? 1);
    return Promise.resolve({
      data: { results: pages[page] ?? [], next: null, previous: null, count: total },
    });
  };
}

const KEYSET_NEXT = (cursor: string) =>
  `http://internal-api:8000/api/v1/tasks/?pagination=keyset&project=proj-1&cursor=${cursor}`;

// A keyset fake server (#3381): no `count`, the walk follows `next`. `pages` maps
// the request's cursor ('' for the first request) to that page's rows and the
// cursor of the page after it (null at the end).
function keysetGet(
  pages: Record<string, { rows: ApiTask[]; next: string | null }>,
  onRequest?: (cursor: string) => Promise<void>,
): (url: string, config?: GetConfig) => Promise<{ data: unknown }> {
  return async (url: string, config?: GetConfig) => {
    if (url === '/schedule-tasks/') throw notFound();
    if (url !== '/tasks/') return paginatedResponse([]);
    const raw = config?.params?.cursor;
    const cursor = typeof raw === 'string' ? raw : '';
    if (onRequest) await onRequest(cursor);
    const page = pages[cursor];
    return {
      data: {
        results: page?.rows ?? [],
        next: page?.next ? KEYSET_NEXT(page.next) : null,
        previous: null,
      },
    };
  };
}

describe('keysetCursorFromNext', () => {
  it('reads the cursor token off an absolute next link', () => {
    expect(keysetCursorFromNext(KEYSET_NEXT('abc_-'))).toBe('abc_-');
  });
  it('is null at the end of the walk', () => {
    expect(keysetCursorFromNext(null)).toBeNull();
  });
  it('refuses a next link with no cursor rather than restarting the walk', () => {
    expect(() => keysetCursorFromNext('http://x/api/v1/tasks/?page=2')).toThrow(/no cursor/);
  });
});

describe('useScheduleTasks keyset task walk (#3381)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    getMock.mockReset();
  });

  it('fetches a single page when next is null', async () => {
    getMock.mockImplementation(keysetGet({ '': { rows: [makeApiTask('t-1')], next: null } }));

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.tasks!.map((t) => t.id)).toEqual(['t-1']);
    const taskCalls = getMock.mock.calls.filter(([url]) => url === '/tasks/');
    expect(taskCalls).toHaveLength(1);
    expect(callParams(taskCalls[0])).toEqual({
      project: 'proj-1',
      pagination: 'keyset',
      page_size: 500,
    });
  });

  it('forwards the abort signal and stops walking once the run is cancelled (#4655)', async () => {
    // Page 1 resolves with a next cursor; the second read hangs until its signal aborts.
    const seenSignals: (AbortSignal | undefined)[] = [];
    let taskCalls = 0;
    getMock.mockImplementation((url: string, cfg?: { signal?: AbortSignal }) => {
      if (url !== '/tasks/') return Promise.resolve(paginatedResponse([]));
      seenSignals.push(cfg?.signal);
      taskCalls++;
      if (taskCalls === 1) {
        return Promise.resolve({
          data: { results: [makeApiTask('t-1')], next: KEYSET_NEXT('c1'), previous: null },
        });
      }
      return new Promise((_resolve, reject) => {
        cfg?.signal?.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')));
      });
    });

    renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });
    await waitFor(() => expect(taskCalls).toBe(2));
    expect(seenSignals.every((sig) => sig instanceof AbortSignal)).toBe(true);

    await act(async () => {
      await qc.cancelQueries({ queryKey: ['tasks', 'proj-1'] });
    });
    expect(seenSignals[1]?.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(taskCalls).toBe(2);
  });

  it('follows next by cursor, against the client base URL, and concatenates in order', async () => {
    getMock.mockImplementation(
      keysetGet({
        '': { rows: [makeApiTask('t-1'), makeApiTask('t-2')], next: 'c1' },
        c1: { rows: [makeApiTask('t-3')], next: 'c2' },
        c2: { rows: [makeApiTask('t-4')], next: null },
      }),
    );

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.tasks!.map((t) => t.id)).toEqual(['t-1', 't-2', 't-3', 't-4']);
    const taskCalls = getMock.mock.calls.filter(([url]) => url === '/tasks/');
    // Always the relative path — never the absolute (internal-host) next URL.
    expect(taskCalls.map((c) => c[0] as string)).toEqual(['/tasks/', '/tasks/', '/tasks/']);
    expect(taskCalls.map((c) => callParams(c).cursor)).toEqual([undefined, 'c1', 'c2']);
    expect(taskCalls.every((c) => callParams(c).page === undefined)).toBe(true);
  });

  it('walks serially and exposes no tasks until the last page has landed', async () => {
    let inFlight = 0;
    let peak = 0;
    let releaseLast: () => void = () => undefined;
    const lastPageGate = new Promise<void>((resolve) => {
      releaseLast = resolve;
    });
    getMock.mockImplementation(
      keysetGet(
        {
          '': { rows: [makeApiTask('t-1')], next: 'c1' },
          c1: { rows: [makeApiTask('t-2')], next: 'c2' },
          c2: { rows: [makeApiTask('t-3')], next: null },
        },
        async (cursor) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await Promise.resolve();
          if (cursor === 'c2') await lastPageGate;
          inFlight--;
        },
      ),
    );

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() =>
      expect(getMock.mock.calls.filter(([url]) => url === '/tasks/')).toHaveLength(3),
    );
    // Two pages are in hand, but a partial set renders a WRONG schedule
    // (computeWbsCodes numbers siblings by index), so none of it is exposed.
    expect(result.current.tasks).toBeUndefined();
    releaseLast();
    await waitFor(() => expect(result.current.tasks).toHaveLength(3));
    expect(peak).toBe(1);
  });

  it('falls back to the page-number walk when the server ignores pagination=keyset', async () => {
    const all = Array.from({ length: 450 }, (_, i) => makeApiTask(`t-${i + 1}`));
    getMock.mockImplementation((url: string, config?: GetConfig) => {
      if (url !== '/tasks/') return paginatedResponse([]);
      const page = Number(config?.params?.page ?? 1);
      const rows = all.slice((page - 1) * 200, page * 200);
      return Promise.resolve({
        data: {
          count: all.length,
          next: page < 3 ? `http://x/api/v1/tasks/?project=proj-1&page=${page + 1}` : null,
          previous: null,
          results: rows,
        },
      });
    });

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.tasks).toHaveLength(450);
    expect(result.current.tasks![0].id).toBe('t-1');
    expect(result.current.tasks![449].id).toBe('t-450');
  });

  it('fails the query when a later page repeats a task id (structural move mid-walk)', async () => {
    getMock.mockImplementation(
      keysetGet({
        '': { rows: [makeApiTask('t-1'), makeApiTask('t-2')], next: 'c1' },
        c1: { rows: [makeApiTask('t-2'), makeApiTask('t-3')], next: null },
      }),
    );

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(String(result.current.error)).toMatch(/served a task twice/);
    expect(result.current.tasks).toBeUndefined();
  });

  it('fails the query instead of looping when the server repeats a cursor', async () => {
    getMock.mockImplementation(
      keysetGet({
        '': { rows: [makeApiTask('t-1')], next: 'c1' },
        c1: { rows: [makeApiTask('t-2')], next: 'c1' },
      }),
    );

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(String(result.current.error)).toMatch(/no progress/);
    expect(result.current.tasks).toBeUndefined();
  });
});

describe('useScheduleTasks page-number walk (dependencies)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    getMock.mockReset();
  });

  function makeApiDep(id: string): ApiDependency {
    return { id, predecessor: 'a', successor: 'b', dep_type: 'FS', lag: 0 } as ApiDependency;
  }

  it('caps the remaining-page burst at 4 in flight (issue 2277)', async () => {
    // count=5000 at page_size=200 → 25 pages, i.e. 24 remaining. Before the cap
    // all 24 were dispatched in a single Promise.all tick.
    const totalPages = 25;
    let inFlight = 0;
    let peak = 0;
    getMock.mockImplementation((url: string, config?: GetConfig) => {
      if (url !== '/dependencies/') {
        return Promise.resolve(paginatedResponse([]));
      }
      const page = Number(config?.params?.page ?? 1);
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Two microtask yields so concurrently-dispatched requests overlap rather
      // than each completing before the next is issued.
      return Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => {
          inFlight--;
          return {
            data: { results: [makeApiDep(`d-${page}`)], next: null, previous: null, count: 5000 },
          };
        });
    });

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    const depCalls = getMock.mock.calls.filter(([url]) => url === '/dependencies/');
    expect(depCalls).toHaveLength(totalPages);
    expect(result.current.links).toHaveLength(totalPages);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('stops scheduling further page requests once the run is aborted (#4655)', async () => {
    // 25 pages; every page after the first hangs until its signal aborts. With a
    // concurrency of 4 only pages 2-5 may ever be issued once the run is cancelled.
    let depCalls = 0;
    const abortErrors: string[] = [];
    getMock.mockImplementation((url: string, config?: GetConfig & { signal?: AbortSignal }) => {
      if (url !== '/dependencies/') return Promise.resolve(paginatedResponse([]));
      depCalls++;
      const page = Number(config?.params?.page ?? 1);
      if (page === 1) {
        return Promise.resolve({
          data: { results: [makeApiDep('d-1')], next: null, previous: null, count: 5000 },
        });
      }
      return new Promise((_resolve, reject) => {
        config?.signal?.addEventListener('abort', () => {
          const err = new DOMException('aborted', 'AbortError');
          abortErrors.push(err.name);
          reject(err);
        });
      });
    });

    renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });
    await waitFor(() => expect(depCalls).toBe(5));

    await act(async () => {
      await qc.cancelQueries({ queryKey: ['dependencies', 'proj-1'] });
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(abortErrors).toEqual(['AbortError', 'AbortError', 'AbortError', 'AbortError']);
    // Pages 6..25 were never requested.
    expect(depCalls).toBe(5);
  });

  it('preserves page order across the capped burst (issue 2277)', async () => {
    // 5 pages, served slowest-first, so a "push as they resolve" concatenation
    // would come back reversed.
    getMock.mockImplementation((url: string, config?: GetConfig) => {
      if (url !== '/dependencies/') return Promise.resolve(paginatedResponse([]));
      const page = Number(config?.params?.page ?? 1);
      let chain = Promise.resolve();
      // Later pages resolve after fewer yields, so page 5 lands before page 2.
      for (let i = 0; i < (6 - page) * 2; i++) chain = chain.then(() => Promise.resolve());
      return chain.then(() => ({
        data: { results: [makeApiDep(`d-${page}`)], next: null, previous: null, count: 900 },
      }));
    });

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.links!.map((l) => l.id)).toEqual(['d-1', 'd-2', 'd-3', 'd-4', 'd-5']);
  });
});

// ---------------------------------------------------------------------------
// Hook: dependency-links pagination (#773)
// ---------------------------------------------------------------------------

function makeApiDep(id: string) {
  return {
    id,
    predecessor: 'p-' + id,
    successor: 's-' + id,
    dep_type: 'FS' as const,
    lag: 0,
  };
}

function depPage(results: ApiDependency[], next: string | null = null) {
  return { data: { results, next, previous: null, count: results.length } };
}

describe('useScheduleTasks dependency pagination (#773)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    getMock.mockReset();
  });

  it('fetches remaining dependency pages in parallel and preserves order (issue 1519)', async () => {
    const depPage1 = [makeApiDep('d-1'), makeApiDep('d-2')];
    const depPage2 = [makeApiDep('d-3')];
    // count=250 with page_size=200 → 2 pages.
    getMock.mockImplementation(countDrivenGet('/dependencies/', 250, { 1: depPage1, 2: depPage2 }));

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.links).toHaveLength(3);
    expect(result.current.links!.map((l) => l.id)).toEqual(['d-1', 'd-2', 'd-3']);
  });

  it('requests dependency pages by explicit page number (page 1 at page_size=200)', async () => {
    getMock.mockImplementation(
      countDrivenGet('/dependencies/', 250, {
        1: [makeApiDep('d-1')],
        2: [makeApiDep('d-2')],
      }),
    );

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const depCalls = getMock.mock.calls.filter(([url]) => url === '/dependencies/');
    expect(callParams(depCalls[0])).toEqual({ involves_project: 'proj-1', page_size: 200 });
    expect(depCalls.map((c) => callParams(c).page).filter(Boolean)).toEqual([2]);
    expect(depCalls).toHaveLength(2);
  });

  it('derives link isCritical from endpoint task criticality (the API has no is_critical on deps)', async () => {
    const a = { ...base, id: 'a', is_critical: true };
    const b = { ...base, id: 'b', is_critical: true };
    const c = { ...base, id: 'c', is_critical: false };
    // dc: both endpoints critical → critical edge. dm: one endpoint non-critical → not.
    const dc = { id: 'dc', predecessor: 'a', successor: 'b', dep_type: 'FS' as const, lag: 0 };
    const dm = { id: 'dm', predecessor: 'a', successor: 'c', dep_type: 'FS' as const, lag: 0 };

    getMock.mockImplementation((url: string) => {
      if (url === '/tasks/') return Promise.resolve(paginatedResponse([a, b, c]));
      if (url === '/dependencies/') return Promise.resolve(depPage([dc, dm]));
      return Promise.resolve(paginatedResponse([]));
    });

    const { result } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const byId = Object.fromEntries(result.current.links!.map((l) => [l.id, l.isCritical]));
    expect(byId['dc']).toBe(true);
    expect(byId['dm']).toBe(false);
  });

  it('keeps a link from another project out of `links` and returns it as an anchor (#5462)', async () => {
    const card = {
      project_id: 'proj-2',
      is_milestone: false,
      early_start: '2027-03-01',
      early_finish: '2027-03-12',
      milestone_at_day_end: false,
    };
    const incoming = { predecessor: 'ext', successor: 'b', dep_type: 'FS' as const, lag: 0 };
    getMock.mockImplementation((url: string) => {
      if (url === '/tasks/') {
        return Promise.resolve(
          paginatedResponse([
            { ...base, id: 'a' },
            { ...base, id: 'b' },
          ]),
        );
      }
      if (url === '/dependencies/') {
        return Promise.resolve(
          depPage([
            { id: 'local', predecessor: 'a', successor: 'b', dep_type: 'FS' as const, lag: 0 },
            // Outgoing cross-project link: its predecessor is ours, so it stays in `links`.
            {
              id: 'out',
              predecessor: 'a',
              successor: 'ext',
              dep_type: 'FS' as const,
              lag: 0,
              predecessor_card: { ...card, project_id: 'proj-1' },
            },
            { id: 'in', ...incoming, pending_acceptance: false, predecessor_card: card },
            // Neither holds anything on the server: one is unaccepted, one undated. The
            // undated one stays in the cache, so a recalculation that dates it is seen.
            { id: 'pending', ...incoming, pending_acceptance: true, predecessor_card: card },
            { id: 'undated', ...incoming, predecessor_card: { ...card, early_start: null } },
          ]),
        );
      }
      return Promise.resolve(paginatedResponse([]));
    });

    const { result } = renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.links!.map((l) => l.id)).toEqual(['local', 'out']);
    expect(result.current.externalLinks!.map((l) => l.id)).toEqual(['in']);
    expect(result.current.externalLinks![0].externalPredecessor).toEqual({
      start: '2027-03-01',
      finish: '2027-03-12',
      isMilestone: false,
      milestoneAtDayEnd: false,
    });
    const cached = qc.getQueryData<TaskLink[]>(['dependencies', 'proj-1'])!;
    expect(cached.map((l) => l.id)).toEqual(['local', 'out', 'in', 'undated']);
    expect(cached[3].externalPredecessor).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Hook: fallback polling gated on WS connection state (#773)
// ---------------------------------------------------------------------------

describe('useScheduleTasks fallback polling gate (#773)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    getMock.mockReset();
    // No bootstrap route, and a keyset envelope (no `count`) for /tasks/, so one
    // tasks read is exactly one /tasks/ request: a page-number envelope would make
    // the walk re-read through its page-number fallback, two requests per poll.
    getMock.mockImplementation((url: string) => {
      if (url === '/schedule-tasks/') return Promise.reject(notFound());
      if (url === '/tasks/') {
        return Promise.resolve({ data: { results: [], next: null, previous: null } });
      }
      return Promise.resolve(paginatedResponse([]));
    });
    // Reset the connection store to a known state between tests.
    useWsConnectionStore.getState().markConnecting();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Count GET calls to the tasks endpoint (first page of the tasks query). */
  function tasksFetchCount() {
    return getMock.mock.calls.filter(([url]) => url === '/tasks/').length;
  }

  it('polls the tasks query only slowly (safety net) while the WebSocket is live (#2848)', async () => {
    useWsConnectionStore.getState().markLive();

    renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });

    await vi.waitFor(() => expect(tasksFetchCount()).toBe(1));
    const initial = tasksFetchCount();

    // Well past the 30 s down-socket window: no extra fetch while live.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_POLL_INTERVAL_MS - 10_000);
    });
    expect(tasksFetchCount()).toBe(initial);

    // A live socket can still be losing frames, so the slow poll does fire.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await vi.waitFor(() => expect(tasksFetchCount()).toBeGreaterThan(initial));
  });

  it.each([
    ['polls the links with the tasks when one carries another project’s dates', 'proj-2', true],
    ['does not poll links that are all inside the project', 'proj-1', false],
  ])('%s', async (_name, predecessorProject, polls) => {
    const link = {
      id: 'in',
      predecessor: 'x',
      successor: 'b',
      dep_type: 'FS',
      lag: 0,
      predecessor_card: {
        project_id: predecessorProject,
        is_milestone: false,
        early_start: '2027-03-01',
        early_finish: '2027-03-12',
        milestone_at_day_end: false,
      },
    };
    const inner = getMock.getMockImplementation()!;
    getMock.mockImplementation((url: string) =>
      url === '/dependencies/'
        ? Promise.resolve({ data: { count: 1, results: [link], next: null, previous: null } })
        : (inner(url) as Promise<unknown>),
    );
    const linkReads = () => getMock.mock.calls.filter(([url]) => url === '/dependencies/').length;
    const store = useWsConnectionStore.getState();
    store.markDisconnected();
    store.markDisconnected();
    store.markDisconnected();

    renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });
    await vi.waitFor(() => expect(linkReads()).toBe(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(linkReads() > 1).toBe(polls);
  });

  it('polls the tasks query as a fallback when the WebSocket is disconnected', async () => {
    // Three retryable drops → `stale` (not `live`), so polling is armed.
    const store = useWsConnectionStore.getState();
    store.markDisconnected();
    store.markDisconnected();
    store.markDisconnected();
    expect(useWsConnectionStore.getState().state).toBe('stale');

    renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });

    await vi.waitFor(() => expect(tasksFetchCount()).toBe(1));
    const initial = tasksFetchCount();

    // One 30 s window should trigger at least one fallback refetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    await vi.waitFor(() => expect(tasksFetchCount()).toBeGreaterThan(initial));
  });

  it('relaxes the poll to the read-only interval when the socket refuses this role (#4375)', async () => {
    useWsConnectionStore.getState().markRefused();

    renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });

    await vi.waitFor(() => expect(tasksFetchCount()).toBe(1));
    const initial = tasksFetchCount();

    // Several 30 s windows pass with no refetch — a Viewer tab is not a 30 s poller.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFUSED_POLL_INTERVAL_MS - 5_000);
    });
    expect(tasksFetchCount()).toBe(initial);

    // …but the view does not freeze for the session either.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    await vi.waitFor(() => expect(tasksFetchCount()).toBeGreaterThan(initial));
  });
});

// ---------------------------------------------------------------------------
// deriveBarGeometry — shared bar-positioning rules (ADR-0091)
// ---------------------------------------------------------------------------

describe('deriveBarGeometry', () => {
  it('uses the later of planned_start (SNET) and early_start', () => {
    // planned_start later than early_start → planned_start wins (pre-CPM drag).
    expect(
      deriveBarGeometry({
        plannedStart: '2026-10-10',
        earlyStart: '2026-10-05',
        earlyFinish: '2026-10-15',
        duration: 10,
        isSummary: false,
      }).start,
    ).toBe('2026-10-10');
    // early_start later (CPM pushed it) → early_start wins.
    expect(
      deriveBarGeometry({
        plannedStart: '2026-10-01',
        earlyStart: '2026-10-05',
        earlyFinish: '2026-10-15',
        duration: 10,
        isSummary: false,
      }).start,
    ).toBe('2026-10-05');
  });

  // ADR-0752 / #2622: the bar's geometry must be the task's SPAN
  // (scheduled_start..early_finish), not early_start's remaining-work window
  // — otherwise a 4-day task at 83% renders as 83% of the ONE remaining day
  // instead of 83% of its full 4-day bar (drawProgressOverlay applying
  // progress on top of an already-shrunken geometry).
  it('uses scheduled_start (the span), not early_start (the remaining window), for bar geometry', () => {
    const g = deriveBarGeometry({
      plannedStart: null,
      // early_start/early_finish are the remaining-work window for this
      // in-progress task: 1 day left, ending on the 25th.
      earlyStart: '2026-10-24',
      earlyFinish: '2026-10-24',
      // scheduled_start is the SPAN start — where the full 4-day estimate
      // actually began.
      scheduledStart: '2026-10-21',
      duration: 4,
      isSummary: false,
    });
    expect(g.start).toBe('2026-10-21'); // NOT '2026-10-24' (the remaining window)
    expect(g.finish).toBe('2026-10-24'); // finish is unaffected — always early_finish
  });

  it('falls back to early_start for bar geometry when scheduled_start is absent (pre-ADR-0752 payload)', () => {
    const g = deriveBarGeometry({
      plannedStart: null,
      earlyStart: '2026-10-24',
      earlyFinish: '2026-10-24',
      // scheduledStart omitted entirely — a payload/delta that predates the field.
      duration: 4,
      isSummary: false,
    });
    expect(g.start).toBe('2026-10-24');
  });

  it('the SNET floor still wins over a later scheduled_start (drag-optimistic feedback)', () => {
    expect(
      deriveBarGeometry({
        plannedStart: '2026-10-25',
        earlyStart: '2026-10-20',
        earlyFinish: '2026-10-24',
        scheduledStart: '2026-10-21',
        duration: 4,
        isSummary: false,
      }).start,
    ).toBe('2026-10-25');
  });

  describe('done work whose planned_start is past its finish', () => {
    // 10 days, complete with no actual dates, dropped on 03-15 with the data date
    // 03-10: the server keeps 02-25 to 03-10 and stores the drop as planned_start.
    const dropped = {
      plannedStart: '2027-03-15',
      earlyStart: '2027-02-25',
      earlyFinish: '2027-03-10',
      scheduledStart: '2027-02-25',
      duration: 10,
      isSummary: false,
    };

    it('paints its own span, never a bar that ends before it begins', () => {
      expect(deriveBarGeometry({ ...dropped, isDone: true })).toEqual({
        start: '2027-02-25',
        finish: '2027-03-10',
      });
    });

    it('still paints from a planned_start inside the span, up to the finish itself', () => {
      for (const plannedStart of ['2027-03-08', '2027-03-10']) {
        expect(deriveBarGeometry({ ...dropped, plannedStart, isDone: true }).start).toBe(
          plannedStart,
        );
      }
    });

    it('keeps the floor for open work, whose finish has yet to be recomputed', () => {
      expect(deriveBarGeometry(dropped).start).toBe('2027-03-15');
    });

    const row = {
      ...base,
      duration: 10,
      planned_start: '2027-03-15',
      early_start: '2027-02-25',
      early_finish: '2027-03-10',
      scheduled_start: '2027-02-25',
    };

    it.each([
      ['100%', { percent_complete: 100 }],
      ['a recorded finish', { percent_complete: 80, actual_finish: '2027-03-10' }],
    ])('is read as done from %s, by a refetch and by a pushed delta', (_label, done) => {
      const task = mapTask({ ...row, ...done });
      expect([task.start, task.finish]).toEqual(['2027-02-25', '2027-03-10']);
      // The stored date itself is untouched.
      expect(task.plannedStart).toBe('2027-03-15');
      const spliced = applyTaskDatesDelta(task, {
        id: task.id,
        early_start: row.early_start,
        early_finish: row.early_finish,
        scheduled_start: row.scheduled_start,
        late_start: null,
        late_finish: null,
        total_float: 0,
        free_float: 0,
        is_critical: false,
        planned_start: row.planned_start,
        duration: 10,
      });
      expect([spliced.start, spliced.finish]).toEqual(['2027-02-25', '2027-03-10']);
    });

    it('keeps a closed milestone on the edge of the day the server gives', () => {
      const milestone = mapTask({
        ...row,
        duration: 0,
        is_milestone: true,
        milestone_at_day_end: true,
        percent_complete: 100,
        early_start: '2027-03-10',
        scheduled_start: '2027-03-10',
      });
      expect(milestone.start).toBe('2027-03-10');
      expect(milestone.milestoneAtDayEnd).toBe(true);
    });
  });

  it('falls back to start + duration for a leaf with no early_finish yet', () => {
    const g = deriveBarGeometry({
      plannedStart: '2026-10-05',
      earlyStart: null,
      earlyFinish: null,
      duration: 4,
      isSummary: false,
    });
    expect(g.start).toBe('2026-10-05');
    expect(g.finish).toBe('2026-10-09');
  });

  // #3530: deriveBarGeometry used to return a `displayDuration` that replaced a
  // summary's server `duration` with a client-computed CALENDAR-day span, mirroring
  // a backend that wrote the same wrong unit into a working-days column. Both are
  // fixed; the geometry helper now returns dates only, and the duration a summary
  // renders is the server's.
  it('derives a summary bar from its CPM dates and reports no duration of its own', () => {
    const g = deriveBarGeometry({
      plannedStart: null,
      earlyStart: '2026-10-05',
      earlyFinish: '2026-10-15',
      duration: 9,
      isSummary: true,
    });
    expect(g.start).toBe('2026-10-05');
    expect(g.finish).toBe('2026-10-15');
    expect(g).not.toHaveProperty('displayDuration');
  });
});

// ---------------------------------------------------------------------------
// applyTaskDatesDelta — WebSocket CPM delta splice (ADR-0091)
// ---------------------------------------------------------------------------

describe('applyTaskDatesDelta', () => {
  const delta: TaskDatesDelta = {
    id: 'abc',
    early_start: '2026-11-02',
    early_finish: '2026-11-12',
    late_start: '2026-11-05',
    late_finish: '2026-11-15',
    total_float: 3,
    free_float: 1,
    is_critical: false,
    planned_start: null,
    duration: 10,
  };

  it('keeps the server baseline variance only while the finish is unchanged (#4203)', () => {
    const unmoved = mapTask({
      ...base,
      early_start: delta.early_start,
      early_finish: delta.early_finish,
      baseline_finish_variance_days: 0,
    });
    expect(applyTaskDatesDelta(unmoved, delta).baselineFinishVarianceDays).toBe(0);
    // The delta carries no fresh variance, so a moved finish must not keep the
    // stale one — undefined sends the chip to its shown-day fallback.
    const moved = applyTaskDatesDelta(unmoved, { ...delta, early_finish: '2026-11-13' });
    expect(moved.finish).toBe('2026-11-13');
    expect(moved.baselineFinishVarianceDays).toBeUndefined();
  });

  it('produces the same bar fields a full re-fetch would (parity with mapTask)', () => {
    const existing = mapTask(base);
    const spliced = applyTaskDatesDelta(existing, delta);

    const refetched = mapTask({
      ...base,
      early_start: delta.early_start,
      early_finish: delta.early_finish,
      total_float: delta.total_float,
      late_finish: delta.late_finish,
      is_critical: delta.is_critical,
      planned_start: delta.planned_start,
      duration: delta.duration,
    });

    expect(spliced.start).toBe(refetched.start);
    expect(spliced.finish).toBe(refetched.finish);
    expect(spliced.duration).toBe(refetched.duration);
    expect(spliced.isCritical).toBe(refetched.isCritical);
    expect(spliced.totalFloat).toBe(refetched.totalFloat);
    expect(spliced.lateFinish).toBe(refetched.lateFinish);
    expect(spliced.plannedStart).toBe(refetched.plannedStart);
  });

  it('splices the server duration for a SUMMARY instead of recomputing a calendar span (#3530)', () => {
    // Mon Nov 2 → Thu Nov 12 is 9 working days but 10 calendar days. The splice
    // used to substitute the calendar number (matching a backend that wrote the
    // same wrong unit); it must now carry the server's working-day value through
    // untouched, and the bar must still span the CPM dates.
    const existing = { ...mapTask(base), isSummary: true };
    const spliced = applyTaskDatesDelta(existing, { ...delta, duration: 9 });
    expect(spliced.duration).toBe(9);
    expect(spliced.start).toBe('2026-11-02');
    expect(spliced.finish).toBe('2026-11-12');
  });

  it('splices free_float, which the wire has always carried and the splice used to drop (#3344)', () => {
    // `free_float` was in `TaskDatesDelta` from ADR-0091 and the splice ignored
    // it, because nothing on the web read it. Now that a column does, a
    // collaborator's CPM run has to move BOTH numbers or the Free float column
    // silently keeps a stale value until the next full refetch — visible only as
    // two columns disagreeing about a task nobody touched.
    const existing = { ...mapTask(base), freeFloat: 99 };
    expect(applyTaskDatesDelta(existing, delta).freeFloat).toBe(1);
  });

  it('splices a null free_float rather than leaving the previous number in place', () => {
    const existing = { ...mapTask(base), freeFloat: 7 };
    expect(applyTaskDatesDelta(existing, { ...delta, free_float: null }).freeFloat).toBeNull();
  });

  it('splices scheduled_start (the span) into bar geometry, not just early_start (ADR-0752)', () => {
    const existing = mapTask(base);
    const spliced = applyTaskDatesDelta(existing, {
      ...delta,
      early_start: '2026-11-11', // remaining-work window: 1 day left
      early_finish: '2026-11-11',
      scheduled_start: '2026-11-02', // the actual span start
    });
    expect(spliced.start).toBe('2026-11-02');
    expect(spliced.finish).toBe('2026-11-11');
  });

  it('splices late_finish so the drag preview stays fresh after a CPM re-run (issue #1493)', () => {
    const existing = mapTask(base); // lateFinish undefined (base.late_finish = null)
    const spliced = applyTaskDatesDelta(existing, delta);
    expect(spliced.lateFinish).toBe('2026-11-15');
  });

  it('preserves every non-CPM field of the existing task', () => {
    const existing = mapTask(base);
    const spliced = applyTaskDatesDelta(existing, delta);

    expect(spliced.id).toBe(existing.id);
    expect(spliced.name).toBe(existing.name);
    expect(spliced.progress).toBe(existing.progress);
    expect(spliced.status).toBe(existing.status);
    expect(spliced.wbs).toBe(existing.wbs);
    expect(spliced.assignees).toEqual(existing.assignees);
  });

  it('flips the bar to the new dates and criticality', () => {
    const existing = mapTask(base); // base.is_critical = true, early_start 2026-10-05
    const spliced = applyTaskDatesDelta(existing, delta);

    expect(existing.isCritical).toBe(true);
    expect(spliced.isCritical).toBe(false); // delta cleared criticality
    expect(spliced.start).toBe('2026-11-02');
    expect(spliced.finish).toBe('2026-11-12');
    expect(spliced.totalFloat).toBe(3);
  });

  it('does not mutate the input task', () => {
    const existing = mapTask(base);
    const snapshot = { ...existing };
    applyTaskDatesDelta(existing, delta);
    expect(existing).toEqual(snapshot);
  });
});

// ---------------------------------------------------------------------------
// Read-only demo preview overlay (ADR-1197 D4, #3926)
// ---------------------------------------------------------------------------

describe('useScheduleTasks demo preview overlay (#3926)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    getMock.mockReset();
    useDemoOverlayStore.getState().clear();
  });

  afterEach(() => {
    useDemoOverlayStore.getState().clear();
  });

  function serveTasks(tasks: ApiTask[]) {
    getMock.mockImplementation((url: string) => {
      if (url === '/dependencies/') return Promise.resolve(paginatedResponse([]));
      return Promise.resolve(paginatedResponse(tasks, null));
    });
  }

  it('overlays the dropped dates over what the server keeps serving', async () => {
    // The point of the store: the server never accepted the change, so every refetch
    // re-serves the ORIGINAL dates. The bar must not snap back to them (D4).
    serveTasks([{ ...base, id: 't-1', wbs_path: null, planned_start: '2026-10-05' }]);
    useDemoOverlayStore.getState().set('t-1', { start: '2026-11-02', finish: '2026-11-12' });

    const { result } = renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.tasks![0].start).toBe('2026-11-02');
    expect(result.current.tasks![0].finish).toBe('2026-11-12');

    // A refetch (the 30 s fallback, or any invalidation) serves the server's own
    // dates again — and the overlay re-applies above them.
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['tasks', 'proj-1'] });
    });
    await waitFor(() => expect(result.current.tasks![0].start).toBe('2026-11-02'));
  });

  it('is ignored when the store is empty (every normal install)', async () => {
    serveTasks([{ ...base, id: 't-1', wbs_path: null, planned_start: '2026-10-05' }]);
    const { result } = renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.tasks![0].start).toBe('2026-10-05');
  });

  it('leaves WBS codes and row order untouched, with and without an overlay', async () => {
    // WBS display codes are numbered by sibling INDEX inside the queryFn, so an
    // overlay applied above it must not be able to renumber or reorder anything.
    const parent = { ...base, id: 'p-1', wbs_path: null, parent_id: null, is_summary: true };
    const childA = { ...base, id: 'c-1', wbs_path: null, parent_id: 'p-1' };
    const childB = { ...base, id: 'c-2', wbs_path: null, parent_id: 'p-1' };
    serveTasks([parent, childA, childB]);

    const { result, rerender } = renderHook(() => useScheduleTasks('proj-1'), {
      wrapper: makeWrapper(qc),
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const before = result.current.tasks!.map((t) => [t.id, t.wbs]);

    act(() => {
      useDemoOverlayStore.getState().set('c-2', { start: '2026-12-01', finish: '2026-12-09' });
    });
    rerender();
    await waitFor(() => expect(result.current.tasks![2].start).toBe('2026-12-01'));
    expect(result.current.tasks!.map((t) => [t.id, t.wbs])).toEqual(before);
  });
});

describe('milestone_at_day_end (#4079)', () => {
  const gate: ApiTask = {
    ...base,
    id: 'gate',
    early_start: '2026-01-09',
    early_finish: '2026-01-09',
    planned_start: '2026-01-05',
    duration: 0,
    percent_complete: 0,
    is_milestone: true,
    milestone_at_day_end: true,
  };

  it('maps the server flag onto a milestone', () => {
    expect(mapTask(gate).milestoneAtDayEnd).toBe(true);
    expect(mapTask({ ...gate, milestone_at_day_end: false }).milestoneAtDayEnd).toBe(false);
    // A payload predating the field reads as the start of the day.
    const legacy: ApiTask = { ...gate };
    delete legacy.milestone_at_day_end;
    expect(mapTask(legacy).milestoneAtDayEnd).toBe(false);
  });

  it('never flags work, whatever the payload says', () => {
    expect(mapTask({ ...base, milestone_at_day_end: true }).milestoneAtDayEnd).toBe(false);
  });

  it('reads a planned_start past the span as a floor — the start of the day', () => {
    // A drag the recompute has not answered yet: the bar draws from the SNET,
    // and a floor holds a milestone at the START of its day.
    const dragged = mapTask({ ...gate, planned_start: '2026-01-14' });
    expect(dragged.start).toBe('2026-01-14');
    expect(dragged.milestoneAtDayEnd).toBe(false);
  });

  it('splices the flag from a CPM delta exactly as a re-fetch maps it', () => {
    const existing = mapTask({ ...gate, milestone_at_day_end: false });
    const delta: TaskDatesDelta = {
      id: 'gate',
      early_start: '2026-01-09',
      early_finish: '2026-01-09',
      late_start: '2026-01-09',
      late_finish: '2026-01-09',
      total_float: 0,
      free_float: 0,
      is_critical: true,
      planned_start: '2026-01-05',
      duration: 0,
      milestone_at_day_end: true,
    };
    expect(applyTaskDatesDelta(existing, delta).milestoneAtDayEnd).toBe(true);
    expect(
      applyTaskDatesDelta(existing, { ...delta, milestone_at_day_end: false }).milestoneAtDayEnd,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Schedule bootstrap projection (#3382)
// ---------------------------------------------------------------------------

function slimRow(id: string, wbs: string, extra: Partial<TaskScheduleRow> = {}): TaskScheduleRow {
  return {
    id,
    short_id: '00000001',
    short_id_display: 'T-1',
    name: id,
    wbs_path: wbs,
    status: 'NOT_STARTED',
    status_source: 'committed',
    board_lane: '',
    structure_role: 'work',
    own_status: null,
    own_estimate: null,
    auto_container: false,
    is_milestone: false,
    milestone_at_day_end: false,
    is_subtask: false,
    is_summary: false,
    is_phase: false,
    parent_id: null,
    duration: 3,
    duration_is_placeholder: false,
    remaining_duration: 3,
    percent_complete: 0,
    planned_start: null,
    effective_start_floor: null,
    deadline: null,
    early_start: '2026-01-05',
    early_finish: '2026-01-07',
    scheduled_start: '2026-01-05',
    late_finish: '2026-01-07',
    total_float: 0,
    free_float: 0,
    is_critical: true,
    actual_start: null,
    actual_finish: null,
    optimistic_duration: null,
    most_likely_duration: null,
    pessimistic_duration: null,
    estimate_status: null,
    sprint: null,
    story_points: null,
    remaining_points: null,
    type: 'task',
    governance_class: 'standard',
    delivery_mode: 'waterfall',
    executor_kind: 'human',
    agent_state: '',
    server_version: 1,
    assignments: [],
    labels: [],
    ...extra,
  };
}

describe('scheduleRowToApiTask', () => {
  it('draws the same bar as the full row it projects', () => {
    const row = slimRow('t-1', '1', { planned_start: '2026-01-06', percent_complete: 40 });
    const full: ApiTask = { ...base, ...scheduleRowToApiTask(row), latest_note_at: '2026-01-01' };
    const fromSlim = mapTask(scheduleRowToApiTask(row));
    const fromFull = mapTask(full);
    for (const key of [
      'start',
      'finish',
      'duration',
      'progress',
      'isCritical',
      'parentId',
    ] as const) {
      expect(fromSlim[key]).toEqual(fromFull[key]);
    }
  });

  it('reads the omitted annotations as not-yet-known, not as asserted values', () => {
    const task = mapTask(scheduleRowToApiTask(slimRow('t-1', '1')));
    expect(task.baselineStart).toBeUndefined();
    expect(task.canEdit).toBeUndefined();
    expect(task.blockedReason).toBeUndefined();
    expect(task.externalLinkSummary).toBeUndefined();
  });
});

describe('useScheduleTasks bootstrap projection (#3382)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    getMock.mockReset();
  });

  it('paints from one bootstrap request, then settles on the full rows', async () => {
    let releaseWalk: () => void = () => undefined;
    const walkGate = new Promise<void>((resolve) => {
      releaseWalk = resolve;
    });
    getMock.mockImplementation(async (url: string) => {
      if (url === '/schedule-tasks/') {
        return {
          data: { count: 2, results: [slimRow('a', '1'), slimRow('b', '1.1', { parent_id: 'a' })] },
        };
      }
      if (url === '/tasks/') {
        await walkGate;
        return {
          data: {
            results: [
              { ...makeApiTask('a'), wbs_path: '1', latest_note_at: '2026-02-01' },
              { ...makeApiTask('b'), wbs_path: '1.1', parent_id: 'a' },
            ],
            next: null,
            previous: null,
          },
        };
      }
      return paginatedResponse([]);
    });

    const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });

    // First paint: the whole set, from the bootstrap alone, before the walk answers.
    await waitFor(() => expect(result.current.tasks?.map((t) => t.id)).toEqual(['a', 'b']));
    expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(1);
    expect(result.current.tasks![1].parentId).toBe('a');
    expect(result.current.tasks![0].latestNoteAt).toBeNull();
    expect(result.current.isSlim).toBe(true);

    // Then the full rows replace it, so every reader of the cache gets the rich shape.
    releaseWalk();
    await waitFor(() => expect(result.current.tasks![0].latestNoteAt).toBe('2026-02-01'));
    expect(result.current.isSlim).toBe(false);
    expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(1);
  });

  it('walks the full list when the server has no bootstrap route', async () => {
    getMock.mockImplementation(keysetGet({ '': { rows: [makeApiTask('t-1')], next: null } }));
    const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });
    await waitFor(() => expect(result.current.tasks?.map((t) => t.id)).toEqual(['t-1']));
  });

  it('refuses a malformed envelope and walks the full list', async () => {
    getMock.mockImplementation(async (url: string) => {
      if (url === '/schedule-tasks/') {
        return { data: { count: 1, results: null } };
      }
      return keysetGet({ '': { rows: [makeApiTask('t-1')], next: null } })(url);
    });
    const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });
    await waitFor(() => expect(result.current.tasks?.map((t) => t.id)).toEqual(['t-1']));
  });

  it('reads the full list, not the bootstrap, once the cache holds tasks', async () => {
    qc.setQueryData(['tasks', 'proj-1'], []);
    getMock.mockImplementation(keysetGet({ '': { rows: [makeApiTask('t-1')], next: null } }));
    const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['tasks', 'proj-1'] });
    });
    await waitFor(() => expect(result.current.tasks?.map((t) => t.id)).toEqual(['t-1']));
    expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(0);
  });

  /** A get mock: the bootstrap answers slim rows; `/tasks/` runs `walk`. */
  function slimThen(walk: () => Promise<unknown>) {
    return async (url: string) => {
      if (url === '/schedule-tasks/') {
        return { data: { count: 1, results: [slimRow('a', '1')] } };
      }
      if (url === '/tasks/') return walk();
      return paginatedResponse([]);
    };
  }
  const fullPage = () =>
    Promise.resolve({
      data: {
        results: [{ ...makeApiTask('a'), wbs_path: '1', notes: 'real' }],
        next: null,
        previous: null,
      },
    });

  it('drops a bootstrap answer that lands after a full read completed, even into an empty cache', async () => {
    // The empty-cache guard alone would admit this write: the Schedule unmounts and
    // the query is collected while the bootstrap is still in flight, so the cache IS
    // empty when the slim rows arrive. The `fullReads` counter is what drops them —
    // a full read finished meanwhile, and slim rows must never follow full ones.
    let releaseSlim: () => void = () => undefined;
    const slimGate = new Promise<void>((resolve) => {
      releaseSlim = resolve;
    });
    getMock.mockImplementation(async (url: string) => {
      if (url === '/schedule-tasks/') {
        await slimGate;
        return { data: { count: 1, results: [slimRow('a', '1')] } };
      }
      if (url === '/tasks/') return fullPage();
      return paginatedResponse([]);
    });
    const { result, unmount } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });
    await waitFor(() => expect(result.current.tasks?.[0]?.notes).toBe('real'));
    expect(result.current.isSlim).toBe(false);
    expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(1);

    unmount();
    qc.removeQueries({ queryKey: ['tasks', 'proj-1'], exact: true });
    expect(qc.getQueryData(['tasks', 'proj-1'])).toBeUndefined();
    releaseSlim();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(qc.getQueryData(['tasks', 'proj-1'])).toBeUndefined();
    expect(isSlimScheduleCache('proj-1')).toBe(false);
  });

  it('never lands on rows written while the bootstrap was in flight', async () => {
    // No full read has completed, so only the cache-is-empty re-check protects rows
    // put there meanwhile (a restored snapshot, an optimistic write).
    let releaseSlim: () => void = () => undefined;
    const slimGate = new Promise<void>((resolve) => {
      releaseSlim = resolve;
    });
    getMock.mockImplementation(async (url: string) => {
      if (url === '/schedule-tasks/') {
        await slimGate;
        return { data: { count: 1, results: [slimRow('a', '1')] } };
      }
      if (url === '/tasks/') return new Promise(() => undefined);
      return paginatedResponse([]);
    });
    renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });
    await waitFor(() => expect(getMock).toHaveBeenCalledWith('/schedule-tasks/', expect.anything()));
    act(() => void qc.setQueryData(['tasks', 'proj-1'], [{ id: 'written' }]));
    releaseSlim();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(qc.getQueryData(['tasks', 'proj-1'])).toEqual([{ id: 'written' }]);
    expect(isSlimScheduleCache('proj-1')).toBe(false);
  });

  it('sends one bootstrap request however many observers mount (the Grid)', async () => {
    getMock.mockImplementation(async (url: string) => {
      if (url === '/dependencies/') return paginatedResponse([]);
      return new Promise(() => undefined);
    });
    const wrapper = makeWrapper(qc);
    renderHook(() => useScheduleTasks('proj-9', { bootstrap: true }), { wrapper });
    renderHook(() => useScheduleTasks('proj-9', { bootstrap: true }), { wrapper });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(1);
  });

  it('is never requested by a caller that did not opt in (Board, Sprints, task pages)', async () => {
    getMock.mockImplementation(keysetGet({ '': { rows: [makeApiTask('t-1')], next: null } }));
    const { result } = renderHook(() => useScheduleTasks('proj-1'), { wrapper: makeWrapper(qc) });
    await waitFor(() => expect(result.current.tasks?.map((t) => t.id)).toEqual(['t-1']));
    expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(0);
    expect(result.current.isSlim).toBe(false);
  });

  it('hides slim rows from a caller that did not opt in, until the full rows land', async () => {
    let releaseWalk: () => void = () => undefined;
    const walkGate = new Promise<void>((resolve) => {
      releaseWalk = resolve;
    });
    getMock.mockImplementation(slimThen(() => walkGate.then(fullPage)));
    const wrapper = makeWrapper(qc);
    const schedule = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), { wrapper });
    await waitFor(() => expect(schedule.result.current.isSlim).toBe(true));

    // A drawer / task page sharing the cache sees "loading", never the slim row.
    const drawer = renderHook(() => useScheduleTasks('proj-1'), { wrapper });
    expect(drawer.result.current.isSlim).toBe(true);
    expect(drawer.result.current.tasks).toBeUndefined();
    expect(drawer.result.current.isLoading).toBe(true);

    releaseWalk();
    await waitFor(() => expect(drawer.result.current.tasks?.[0]?.notes).toBe('real'));
    expect(drawer.result.current.isSlim).toBe(false);
    expect(drawer.result.current.isLoading).toBe(false);
  });

  describe('when the hydration read fails', () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries with backoff and settles on the full rows', async () => {
      // The cold full read and the first hydration attempt both fail; a retry lands.
      let calls = 0;
      getMock.mockImplementation(
        slimThen(() => {
          calls += 1;
          return calls < 3 ? Promise.reject(new Error('502')) : fullPage();
        }),
      );
      const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
        wrapper: makeWrapper(qc),
      });
      await waitFor(() => expect(result.current.isSlim).toBe(true));
      await waitFor(() => expect(calls).toBe(2));
      // Nothing more until the backoff elapses.
      expect(result.current.tasks?.[0]?.notes).toBe('');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HYDRATION_RETRY_DELAYS_MS[0]);
      });
      await waitFor(() => expect(result.current.tasks?.[0]?.notes).toBe('real'));
      expect(result.current.isSlim).toBe(false);
      expect(calls).toBe(3);
    });

    it('gives up after the bounded retries and surfaces the error', async () => {
      let calls = 0;
      getMock.mockImplementation(
        slimThen(() => {
          calls += 1;
          return Promise.reject(new Error('502'));
        }),
      );
      const wrapper = makeWrapper(qc);
      const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
        wrapper,
      });
      const drawer = renderHook(() => useScheduleTasks('proj-1'), { wrapper });
      await waitFor(() => expect(result.current.isSlim).toBe(true));
      await waitFor(() => expect(calls).toBe(2));
      for (const delay of HYDRATION_RETRY_DELAYS_MS) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
      }
      // The cold full read, the first hydration attempt, then one per backoff delay.
      await waitFor(() => expect(calls).toBe(HYDRATION_RETRY_DELAYS_MS.length + 2));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(calls).toBe(HYDRATION_RETRY_DELAYS_MS.length + 2);
      expect(result.current.isSlim).toBe(true);
      expect(result.current.error).toBeInstanceOf(Error);
      // A caller that cannot use slim rows reads the failure, not an endless spinner.
      await waitFor(() => expect(drawer.result.current.isLoading).toBe(false));
      expect(drawer.result.current.error).toBeInstanceOf(Error);
      expect(drawer.result.current.tasks).toBeUndefined();
    });
  });
});

describe('the first bar does not wait for the dependencies walk (#3382)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    getMock.mockReset();
  });

  function deferred() {
    let resolve: () => void = () => undefined;
    let reject: (e: Error) => void = () => undefined;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /** Bootstrap answers one slim row once `bars` settles; `/dependencies/` waits on `links`. */
  function gated(bars: Promise<unknown>, links: () => Promise<unknown>) {
    return async (url: string) => {
      if (url === '/dependencies/') {
        await links();
        return paginatedResponse([]);
      }
      await bars;
      if (url === '/schedule-tasks/') {
        return { data: { count: 1, results: [slimRow('a', '1')] } };
      }
      return { data: { results: [makeApiTask('a')], next: null, previous: null } };
    };
  }

  it('draws bars while the links are still loading, then adds them', async () => {
    const walk = deferred();
    getMock.mockImplementation(gated(Promise.resolve(), () => walk.promise));
    const wrapper = makeWrapper(qc);
    const schedule = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), { wrapper });
    const other = renderHook(() => useScheduleTasks('proj-1'), { wrapper });

    await waitFor(() => expect(schedule.result.current.tasks).toHaveLength(1));
    expect(schedule.result.current.isLoading).toBe(false);
    expect(schedule.result.current.links).toBeUndefined();
    expect(schedule.result.current.linksStatus).toBe('loading');
    // A caller that did not opt in waits for both, as before.
    expect(other.result.current.isLoading).toBe(true);

    walk.resolve();
    await waitFor(() => expect(schedule.result.current.links).toEqual([]));
    expect(schedule.result.current.linksStatus).toBeUndefined();
    await waitFor(() => expect(other.result.current.isLoading).toBe(false));
  });

  it('holds the skeleton for the bars when the links arrive first', async () => {
    const bars = deferred();
    getMock.mockImplementation(gated(bars.promise, () => Promise.resolve()));
    const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });
    await waitFor(() => expect(result.current.links).toEqual([]));
    expect(result.current.isLoading).toBe(true);
    expect(result.current.tasks).toBeUndefined();
    bars.resolve();
    await waitFor(() => expect(result.current.tasks).toHaveLength(1));
  });

  it('keeps the bars when the walk fails, reports it apart, and can retry', async () => {
    let fail = true;
    getMock.mockImplementation(
      gated(Promise.resolve(), () => (fail ? Promise.reject(new Error('502')) : Promise.resolve())),
    );
    const wrapper = makeWrapper(qc);
    const schedule = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), { wrapper });

    await waitFor(() => expect(schedule.result.current.linksStatus).toBe('error'));
    expect(schedule.result.current.tasks).toHaveLength(1);
    expect(schedule.result.current.error).toBeNull();
    expect(schedule.result.current.links).toBeUndefined();

    // A caller that needs the links to say anything still gets the error.
    const other = renderHook(() => useScheduleTasks('proj-1'), { wrapper });
    await waitFor(() => expect(other.result.current.error).toBeInstanceOf(Error));

    fail = false;
    act(() => schedule.result.current.retryLinks?.());
    await waitFor(() => expect(schedule.result.current.links).toEqual([]));
    expect(schedule.result.current.linksStatus).toBeUndefined();
  });

  it('marks each bootstrap row slim, and a full row not', async () => {
    const full = deferred();
    getMock.mockImplementation(async (url: string) => {
      if (url === '/dependencies/') return paginatedResponse([]);
      if (url === '/schedule-tasks/') {
        return { data: { count: 1, results: [slimRow('a', '1')] } };
      }
      await full.promise;
      return { data: { results: [makeApiTask('a')], next: null, previous: null } };
    });
    const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });
    await waitFor(() => expect(result.current.tasks?.[0]?.isSlim).toBe(true));
    full.resolve();
    await waitFor(() => expect(result.current.tasks?.[0]?.isSlim).toBeUndefined());
  });

  it('never carries one project’s links or slim rows into the next, mid-load', async () => {
    const walkA = deferred();
    getMock.mockImplementation(
      async (url: string, config?: { params?: Record<string, unknown> }) => {
        const id = (config?.params?.project ?? config?.params?.involves_project) as string;
        if (url === '/dependencies/') {
          if (id === 'proj-a') await walkA.promise;
          return paginatedResponse([]);
        }
        if (url === '/schedule-tasks/') {
          return { data: { count: 1, results: [slimRow(`${id}-task`, '1')] } };
        }
        return {
          data: { results: [makeApiTask(`${id}-task`)], next: null, previous: null },
        };
      },
    );
    const { result, rerender } = renderHook(({ id }) => useScheduleTasks(id, { bootstrap: true }), {
      wrapper: makeWrapper(qc),
      initialProps: { id: 'proj-a' },
    });
    await waitFor(() => expect(result.current.tasks?.[0]?.id).toBe('proj-a-task'));
    expect(result.current.linksStatus).toBe('loading');

    rerender({ id: 'proj-b' });
    await waitFor(() => expect(result.current.tasks?.[0]?.id).toBe('proj-b-task'));
    await waitFor(() => expect(result.current.linksStatus).toBeUndefined());
    // The abandoned walk answering late changes nothing on the new project.
    walkA.resolve();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(result.current.tasks?.[0]?.id).toBe('proj-b-task');
    expect(result.current.links).toEqual([]);
  });

  it('offline: keeps cached rows and links without a bootstrap request', async () => {
    qc.setQueryData(['tasks', 'proj-1'], [{ id: 'cached' }]);
    qc.setQueryData(['dependencies', 'proj-1'], []);
    getMock.mockRejectedValue(new Error('Network Error'));
    const { result } = renderHook(() => useScheduleTasks('proj-1', { bootstrap: true }), {
      wrapper: makeWrapper(qc),
    });
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
    expect(result.current.tasks?.map((t) => t.id)).toEqual(['cached']);
    expect(result.current.links).toEqual([]);
    expect(result.current.linksStatus).toBeUndefined();
    expect(result.current.isSlim).toBe(false);
    expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(0);
  });
});
