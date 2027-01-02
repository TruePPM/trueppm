/**
 * E2E for #609 — "Log time" inline action in the board card popover, and #611 —
 * the My-tasks chip / empty state linking to /me/work.
 *
 * Time entries live in a stateful store: POST appends, the weekly GET serves what was
 * posted. A stateless mock would re-serve an empty week after reload and could not
 * prove the entry persisted.
 */
import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { pinShellV1 } from './fixtures/shell-pin';

// The v1 card popover. v2 logs time in the task drawer: task-detail-expand.spec.ts and
// shell-v2-pin-coverage.spec.ts.
test.beforeEach(async ({ page }) => {
  await pinShellV1(page);
});

const FIXTURE_PROJECT_ID = 'e2e-609-00000000-0000-0000-0000-000000000609';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Card Popover Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const PHASE_TASK = {
  id: 'p1', wbs_path: '1', name: 'Alpha Phase',
  early_start: '2026-04-05', early_finish: '2026-04-30',
  planned_start: '2026-04-05',
  duration: 20, percent_complete: 50, is_critical: false,
  is_milestone: false, is_summary: true, parent_id: null,
  status: 'IN_PROGRESS', total_float: null,
  predecessor_count: 0, is_blocked: false,
  linked_risks_count: 0, linked_risks_max_severity: null,
};

const TASK = {
  id: 't1', wbs_path: '1.1', name: 'Design Review',
  early_start: '2026-04-07', early_finish: '2026-04-14',
  planned_start: '2026-04-07',
  duration: 7, percent_complete: 30, is_critical: true,
  is_milestone: false, is_summary: false, parent_id: 'p1',
  status: 'IN_PROGRESS',
  total_float: 0,
  predecessor_count: 0, is_blocked: false,
  linked_risks_count: 0, linked_risks_max_severity: null,
  readiness: 'ready',
  can_log_time: true,
};

interface StoredEntry {
  id: string; task: string; task_short_id: string; task_name: string; project: string;
  project_code: string; project_name: string; minutes: number; entry_date: string;
  note: string; source: string; server_version: number; created_at: string;
}

async function setup(
  page: import('@playwright/test').Page,
  opts: { canLogTime?: boolean; failPost?: boolean } = {},
) {
  const entries: StoredEntry[] = [];
  // Per-test clone: the module-level TASK must stay immutable so the file is safe
  // under --repeat-each and parallel workers.
  const task = { ...structuredClone(TASK), can_log_time: opts.canLogTime !== false };
  const posts: Record<string, unknown>[] = [];

  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  // 404 (not 401) for any endpoint this spec doesn't mock, so a stray unmocked
  // request never triggers the token-refresh → session-expired modal that
  // intercepts card clicks under parallel load. Registered first so the
  // specific routes below win (Playwright: last-registered wins).
  await setupCatchAll(page);
  // Project detail — BoardCard reads `effective_estimation_scale` via `useProject`
  // on every card. Without this the catch-all 404s it and TanStack retries 3×,
  // re-rendering the card mid-click. A resolved GET keeps the card static.
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: FIXTURE_PROJECT_ID,
        name: 'Card Popover Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
        estimation_scale: null,
        effective_estimation_scale: 'fibonacci',
        inherited_estimation_scale: 'fibonacci',
      }),
    }),
  );

  const tasks = [PHASE_TASK, task];

  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: FIXTURE_PROJECTS }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/overview/`, (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        schedule_health: 'unknown', spi: null, tasks_late_count: 0,
        critical_task_count: 0, total_tasks: 0, complete_tasks: 0,
        next_milestone: null, team_utilization_pct: null, owner_name: null,
        start_date: '2026-04-01',
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/attention/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }) }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/my-tasks/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tasks: [] }) }),
  );
  await page.route('**/api/v1/projects/*/presence/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        task_count: tasks.length, health_band: 'on_track', monte_carlo_p80: null,
        at_risk_count: 0, critical_count: 0, at_risk_tasks: [], critical_tasks: [],
        last_saved: null, recalculated_at: null,
      }),
    }),
  );
  await page.route('**/api/v1/tasks/**', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ count: tasks.length, next: null, previous: null, results: tasks }),
    }),
  );
  await page.route('**/api/v1/dependencies/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/risks/**`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/resource-allocation/**`, (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        project_id: FIXTURE_PROJECT_ID,
        window_start: '2026-04-01',
        window_end: '2026-05-30',
        resources: [],
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/board-views/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  // BoardView reads the self-membership role (`useCurrentUserRole`) to pessimistically
  // gate write affordances (#2146). Left unmocked it 401s under parallel load and pops
  // the session-expired modal, which intercepts the card click. Return an Admin so the
  // role resolves; card-open is read-only and works for any role regardless.
  await page.route('**/api/v1/projects/*/members/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: route.request().url().includes('self=true')
        ? JSON.stringify([{ id: 'mem-self', role: 300, role_label: 'Project Manager' }])
        : JSON.stringify({ count: 1, next: null, previous: null, results: [{ id: 'mem-self', role: 300, role_label: 'Project Manager' }] }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/sprints/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/board-config/`, (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        columns: [
          { status: 'BACKLOG',     label: 'Backlog',     visible: true, wip_limit: null, color: '#94A3B8' },
          { status: 'NOT_STARTED', label: 'To Do',       visible: true, wip_limit: null, color: '#64748B' },
          { status: 'IN_PROGRESS', label: 'In Progress', visible: true, wip_limit: null, color: '#3B82F6' },
          { status: 'REVIEW',      label: 'Review',      visible: true, wip_limit: null, color: '#A855F7' },
          { status: 'COMPLETE',    label: 'Done',        visible: true, wip_limit: null, color: '#22C55E' },
        ],
      }),
    }),
  );
  await page.route('**/api/v1/tasks/*/time-entries/', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (opts.failPost) {
      return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ detail: 'nope' }) });
    }
    const body = route.request().postDataJSON() as { minutes: number; entry_date: string; note: string };
    posts.push(body);
    const entry: StoredEntry = {
      id: `entry-${entries.length + 1}`, task: TASK.id, task_short_id: 't1', task_name: TASK.name,
      project: FIXTURE_PROJECT_ID, project_code: 'CP', project_name: 'Card Popover Project',
      minutes: body.minutes, entry_date: body.entry_date, note: body.note, source: 'manual',
      server_version: 1, created_at: new Date().toISOString(),
    };
    entries.push(entry);
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({
      id: entry.id, task: entry.task, user: 1, minutes: entry.minutes, entry_date: entry.entry_date,
      note: entry.note, source: 'manual', server_version: 1, created_at: entry.created_at,
    }) });
  });
  await page.route('**/api/v1/me/time-entries/**', (route) => {
    const total = entries.reduce((n, e) => n + e.minutes, 0);
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        results: entries,
        totals: { by_day: {}, by_cell: {}, today_minutes: total, week_minutes: total },
        submission: { week_start: entries[0]?.entry_date ?? '2026-04-06', submitted: false, submitted_at: null },
      }),
    });
  });
  return { entries, posts };
}


test.describe('Board card popover — Log time (#609)', () => {
  test('log 1.5h from the popover, announce, and see the entry after reload', async ({ page }) => {
    const { posts } = await setup(page);
    await page.goto(`${BASE_URL}/board`);
    await page.getByText('Design Review').click();
    const popover = page.getByRole('dialog', { name: /^Design Review$/ });
    await popover.getByRole('button', { name: 'Log time' }).click();

    const form = popover.getByRole('group', { name: 'Log time on Design Review' });
    const time = form.getByRole('textbox', { name: 'Time' });
    await expect(time).toBeFocused();
    await time.fill('1.5');
    await form.getByLabel(/Note/).fill('pairing');
    await form.getByRole('button', { name: 'Log 1:30' }).click();

    await expect(popover).not.toBeVisible();
    await expect(page.getByText('Logged 1:30 to Design Review')).toBeVisible();
    expect(posts).toHaveLength(1);
    expect(posts[0].minutes).toBe(90);
    expect(posts[0].note).toBe('pairing');

    await page.reload();
    await page.goto(`${BASE_URL.replace(/\/projects\/.*/, '')}/me/timesheet`);
    // The reload dropped every client cache; 1:30 can only come from the stored entry.
    await expect(page.getByText('1:30', { exact: true }).first()).toBeVisible({ timeout: 10_000 });
  });

  test('Escape collapses the form and returns focus; second Escape closes the popover', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/board`);
    await page.getByText('Design Review').click();
    const popover = page.getByRole('dialog', { name: /^Design Review$/ });
    const trigger = popover.getByRole('button', { name: 'Log time' });
    await trigger.click();
    await expect(popover.getByRole('textbox', { name: 'Time' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(popover.getByRole('textbox', { name: 'Time' })).toHaveCount(0);
    await expect(popover).toBeVisible();
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(popover).not.toBeVisible();
  });

  test('a server refusal shows inline and keeps the form open', async ({ page }) => {
    await setup(page, { failPost: true });
    await page.goto(`${BASE_URL}/board`);
    await page.getByText('Design Review').click();
    const popover = page.getByRole('dialog', { name: /^Design Review$/ });
    await popover.getByRole('button', { name: 'Log time' }).click();
    await popover.getByRole('textbox', { name: 'Time' }).fill('2');
    await popover.getByRole('button', { name: 'Log 2:00' }).click();
    // The server's own reason, and what was typed stays (AC4.8).
    await expect(popover.getByRole('alert')).toContainText('nope');
    await expect(popover.getByRole('textbox', { name: 'Time' })).toHaveValue('2');
  });

  test('no Log time action when the server says the user cannot log time', async ({ page }) => {
    await setup(page, { canLogTime: false });
    await page.goto(`${BASE_URL}/board`);
    await page.getByText('Design Review').click();
    const popover = page.getByRole('dialog', { name: /^Design Review$/ });
    await expect(popover.getByRole('button', { name: 'Open detail' })).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Log time' })).toHaveCount(0);
  });
});
