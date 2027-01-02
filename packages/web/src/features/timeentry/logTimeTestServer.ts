/**
 * The fake API behind the log time tests. Apart from the kit because each test's
 * `vi.mock('@/api/client')` factory imports it: a module that reached the client itself
 * would wait for that factory forever. Type imports only.
 */
import { vi } from 'vitest';
import type { ActiveTimer } from '@/hooks/useActiveTimer';
import type { LogTimeTask } from './timeEditStore';

/** Tuesday. Its week starts on Mon 2026-04-06, and the one before on Mar 30. */
export const TODAY = '2026-04-07';

export const REVIEW: LogTimeTask = {
  id: 'task-review',
  name: 'Structural review',
  ref: 'MT-T-2',
  projectId: 'proj-mt',
  projectName: 'Meridian Tower',
};

export const PERMIT_TIMER: ActiveTimer = {
  id: 'timer-1',
  task: 'task-permit',
  task_short_id: '00000001',
  task_qualified_id: 'MT-T-1',
  task_name: 'Permit submission',
  project: 'proj-mt',
  started_at: '2026-04-07T11:18:00Z',
  elapsed_seconds: 42 * 60,
  note: '',
  stale: false,
};

/** What the fake server holds and was asked. Reset by `resetServer`. */
export const server = {
  timer: null as ActiveTimer | null,
  /** Mondays whose week is approved. */
  approved: new Set<string>(),
  recent: [] as Record<string, unknown>[],
  assigned: [] as Record<string, unknown>[],
  hits: [] as Record<string, unknown>[],
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
};

const savedEntry = (body: Record<string, unknown>) => ({
  source: 'manual',
  server_version: 3,
  created_at: '2026-04-07T12:00:00Z',
  ...body,
});

/** Answer like the API does; a test overrides one call with `mockImplementationOnce`. */
export function resetServer(): void {
  server.timer = null;
  server.approved = new Set();
  server.recent = [];
  server.assigned = [];
  server.hits = [];
  for (const call of [server.get, server.post, server.patch, server.delete]) call.mockReset();
  server.get.mockImplementation((url: string, config?: { params?: Record<string, string> }) => {
    const answer = (data: unknown) => Promise.resolve({ data });
    if (url === '/me/timer/') {
      return answer(server.timer ? { active: true, ...server.timer } : { active: false });
    }
    if (url === '/me/time-entries/recent-tasks/') return answer({ results: server.recent });
    if (url === '/me/time-entries/') {
      const start = config?.params?.start ?? '';
      const approved = server.approved.has(start);
      return answer({
        results: [],
        totals: { by_day: {}, by_cell: {}, today_minutes: 330, week_minutes: 705 },
        submission: {
          week_start: start,
          submitted: approved,
          submitted_at: null,
          status: approved ? 'approved' : 'draft',
        },
      });
    }
    if (url === '/me/work/') return answer({ results: server.assigned, next: null });
    if (url === '/me/search/') return answer({ results: server.hits, next: null });
    return answer({ id: '7', username: 'aisha' });
  });
  server.post.mockImplementation((url: string, body?: Record<string, unknown>) => {
    if (url === '/me/timer/start/') {
      const prior = server.timer;
      server.timer = {
        ...PERMIT_TIMER,
        id: 'timer-2',
        task: String(body?.task),
        task_name: REVIEW.name,
        started_at: '2026-04-07T12:00:00Z',
      };
      const finalized = prior && {
        ...savedEntry({ id: 'entry-prior', minutes: 42, entry_date: TODAY, note: '' }),
        task: prior.task,
      };
      return Promise.resolve({ data: { active_timer: server.timer, finalized_entry: finalized } });
    }
    if (url === '/me/timer/stop/') {
      const prior = server.timer;
      server.timer = null;
      return Promise.resolve({
        data: savedEntry({
          id: 'entry-stopped',
          task: prior?.task,
          minutes: 42,
          entry_date: TODAY,
          note: '',
        }),
      });
    }
    return Promise.resolve({ data: savedEntry({ ...body, task: url.split('/')[2] }) });
  });
  server.patch.mockResolvedValue({ data: {} });
  server.delete.mockResolvedValue({ data: undefined });
}

export const postsTo = (url: string) => server.post.mock.calls.filter((call) => call[0] === url);

/** The time entries the form asked the server to create. */
export const entryPosts = () =>
  server.post.mock.calls.filter((call) => String(call[0]).endsWith('/time-entries/'));
