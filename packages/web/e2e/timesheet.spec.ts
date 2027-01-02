import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth } from './fixtures/auth';
import { setupApiMocks, setupCatchAll } from './fixtures/api-mocks';

/**
 * E2E for the weekly cross-project timesheet grid (#1435, ADR-0224).
 *
 * Golden path + key states: the grid renders with row/day/week totals, a daily total over
 * 8h is flagged amber, typing hours into an empty cell creates an entry and moves the
 * totals, the week stepper re-reads a different week, and `Submit week` toggles the marker.
 *
 * The mock is **stateful and week-relative**: `GET /me/time-entries/` synthesizes the seed
 * onto whichever Monday the page requests (so the spec is independent of the real current
 * date), and create/patch/delete/submit mutate that state so a refetch reflects the write
 * (avoids the stateless-mock flake class).
 */

const TASK_A = {
  id: 'task-aaaa',
  short_id: 'RIV-1',
  name: 'Foundation pour',
  project_id: 'proj-1',
  project_name: 'Riverside',
};
const TASK_B = {
  id: 'task-bbbb',
  short_id: 'RIV-2',
  name: 'Framing',
  project_id: 'proj-1',
  project_name: 'Riverside',
};
const TASK_C = {
  id: 'task-cccc',
  short_id: 'RIV-3',
  name: 'Roofing',
  project_id: 'proj-1',
  project_name: 'Riverside',
};
const TASKS = [TASK_A, TASK_B, TASK_C];
// A completed assignment: the timesheet asks `/me/work/?open=1`, so it is never read (#4783).
const TASK_DONE = {
  id: 'task-dddd',
  short_id: 'RIV-4',
  name: 'Site survey',
  project_id: 'proj-1',
  project_name: 'Riverside',
  status: 'COMPLETE',
};
// An open assignment scheduled after the pinned week: no zero row, but one pick away (#4783).
const TASK_LATER = {
  id: 'task-eeee',
  short_id: 'RIV-5',
  name: 'Landscaping',
  project_id: 'proj-1',
  project_name: 'Riverside',
  scheduled_start: '2026-07-06',
  scheduled_finish: '2026-07-17',
};

// Seed as (task, day-offset-from-Monday, minutes): Mon = 5h(A) + 4h(B) = 9h (over 8h),
// Tue = 2h(A). Week total = 11h.
const SEED = [
  { id: 'ts-a-mon', task: TASK_A, offset: 0, minutes: 300 },
  { id: 'ts-b-mon', task: TASK_B, offset: 0, minutes: 240 },
  { id: 'ts-a-tue', task: TASK_A, offset: 1, minutes: 120 },
];

// Pinned wall-clock (a Friday) so "today" is deterministic across runs and timezones: this
// week's Mon–Thu are past (editable), Sat/Sun are future (inert, #1926). Noon UTC keeps the
// browser-local date stable regardless of the runner's timezone.
const CLOCK = new Date('2026-06-19T12:00:00Z');

function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

function mondayOf(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return addDaysIso(iso, -((dt.getUTCDay() + 6) % 7));
}

interface MockEntry {
  id: string;
  /** Null for non-project time recorded with no task (#5243); so are the labels. */
  task: string | null;
  task_short_id: string | null;
  task_name: string | null;
  project: string | null;
  project_code: string | null;
  project_name: string | null;
  minutes: number;
  entry_date: string;
  category?: string;
}

interface TimesheetOpts {
  /** Seed the week's entries (default true). False = a week with nothing logged yet. */
  seedEntries?: boolean;
  /** A second entry on Foundation pour's Tuesday, so that cell holds two. */
  secondEntry?: boolean;
  /** Entries on any week before the pinned one: 'task-c' (default none) — drives copy-last-week (#1950). */
  lastWeek?: 'roofing' | 'none';
  /** Tasks `/me/work/` reports as assigned (default all three). */
  assigned?: Array<
    (typeof TASKS)[number] & {
      status?: string;
      scheduled_start?: string;
      scheduled_finish?: string;
    }
  >;
}

function seedFor(
  monday: string,
  seedEntries: boolean,
  lastWeek?: 'roofing' | 'none',
  secondEntry = false,
): MockEntry[] {
  if (lastWeek !== undefined && monday < mondayOf('2026-06-19')) {
    if (lastWeek === 'none') return [];
    return [
      {
        id: 'lw-c',
        task: TASK_C.id,
        task_short_id: TASK_C.short_id,
        task_name: TASK_C.name,
        project: TASK_C.project_id,
        project_code: 'RIV',
        project_name: TASK_C.project_name,
        minutes: 480,
        entry_date: monday,
      },
    ];
  }
  if (!seedEntries) return [];
  const second = { id: 'ts-a-tue-2', task: TASK_A, offset: 1, minutes: 45 };
  return (secondEntry ? [...SEED, second] : SEED).map((s) => ({
    id: s.id,
    task: s.task.id,
    task_short_id: s.task.short_id,
    task_name: s.task.name,
    project: s.task.project_id,
    project_code: 'RIV',
    project_name: s.task.project_name,
    minutes: s.minutes,
    entry_date: addDaysIso(monday, s.offset),
  }));
}

async function setupTimesheet(page: Page, opts: TimesheetOpts = {}): Promise<void> {
  const { seedEntries = true, assigned = TASKS, lastWeek, secondEntry } = opts;
  // Pin the wall-clock before any navigation so "today" (and therefore which day-columns are
  // future/inert, #1926) is reproducible on any machine, any calendar day.
  await page.clock.setFixedTime(CLOCK);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: [{ id: 'proj-1', name: 'Riverside' }] });

  // Stateful, week-relative store.
  const state = { from: '', entries: [] as MockEntry[], submitted: new Set<string>() };
  let idSeq = 0;

  function ensureWeek(from: string) {
    if (state.from !== from) {
      state.from = from;
      state.entries = seedFor(from, seedEntries, lastWeek, secondEntry);
    }
  }

  // /me/work/ — the contributor's assignments, the same source My Work renders. Honors
  // `?open=1` like the server (#4783): COMPLETE tasks are dropped when it is set, so a
  // client that stopped sending it would visibly regress here.
  await page.route('**/api/v1/me/work/**', (route) => {
    const openOnly = new URL(route.request().url()).searchParams.get('open') === '1';
    const rows = assigned
      .map((t) => ({
        status: 'IN_PROGRESS',
        scheduled_start: null,
        scheduled_finish: null,
        ...t,
        group: 'today',
        is_critical: false,
        is_blocked: false,
        blocked_reason: '',
        due: null,
        due_source: null,
        server_version: 1,
      }))
      .filter((t) => !openOnly || t.status !== 'COMPLETE');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: rows,
        next: null,
        previous: null,
        active_sprints: [],
        due_today_count: 0,
      }),
    });
  });

  // Weekly rollup + per-cell writes + submit marker.
  await page.route('**/api/v1/me/time-entries/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();

    if (method === 'GET') {
      const from = url.searchParams.get('start') ?? mondayOf(new Date().toISOString().slice(0, 10));
      ensureWeek(from);
      const by_day: Record<string, number> = {};
      const by_cell: Record<string, number> = {};
      let week = 0;
      for (const e of state.entries) {
        by_day[e.entry_date] = (by_day[e.entry_date] ?? 0) + e.minutes;
        const cell = `${e.task ?? ''}|${e.entry_date}`;
        by_cell[cell] = (by_cell[cell] ?? 0) + e.minutes;
        week += e.minutes;
      }
      const results = state.entries.map((e) => ({
        category: 'task',
        ...e,
        note: '',
        source: 'manual',
        server_version: 1,
        created_at: '2026-01-01T00:00:00Z',
      }));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results,
          totals: { by_day, by_cell, today_minutes: 0, week_minutes: week },
          submission: {
            week_start: from,
            submitted: state.submitted.has(from),
            submitted_at: state.submitted.has(from) ? '2026-01-01T00:00:00Z' : null,
          },
        }),
      });
      return;
    }

    // POST /me/time-entries/ — non-project time with no task (#5243). Stateful, so the
    // refetch the app fires on success serves the entry back.
    if (method === 'POST' && url.pathname.endsWith('/me/time-entries/')) {
      const body = JSON.parse(req.postData() ?? '{}') as {
        minutes: number;
        entry_date: string;
        category: string;
      };
      const entry: MockEntry = {
        id: `np-${idSeq++}`,
        task: null,
        task_short_id: null,
        task_name: null,
        project: null,
        project_code: null,
        project_name: null,
        minutes: body.minutes,
        entry_date: body.entry_date,
        category: body.category,
      };
      state.entries.push(entry);
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: entry.id,
          task: null,
          user: 1,
          minutes: entry.minutes,
          entry_date: entry.entry_date,
          note: '',
          source: 'manual',
          category: entry.category,
          server_version: 1,
          created_at: '2026-01-01T00:00:00Z',
        }),
      });
      return;
    }

    // PATCH / DELETE /me/time-entries/{id}/
    const id = url.pathname.replace(/\/$/, '').split('/').pop() ?? '';
    if (method === 'PATCH') {
      const body = JSON.parse(req.postData() ?? '{}');
      const e = state.entries.find((x) => x.id === id);
      if (e && typeof body.minutes === 'number') e.minutes = body.minutes;
      // The PATCH returns the plain TimeEntry shape, without the weekly read's labels.
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id,
          task: e?.task ?? null,
          user: 1,
          minutes: e?.minutes ?? 0,
          entry_date: e?.entry_date,
          note: '',
          source: 'manual',
          category: e?.category ?? 'task',
          server_version: 1,
          created_at: '2026-01-01T00:00:00Z',
        }),
      });
      return;
    }
    if (method === 'DELETE') {
      state.entries = state.entries.filter((x) => x.id !== id);
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    await route.continue();
  });

  // POST /tasks/{taskId}/time-entries/ — create.
  await page.route('**/api/v1/tasks/*/time-entries/', async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const taskId = new URL(req.url()).pathname.split('/').filter(Boolean).at(-2) ?? '';
    const task = TASKS.find((t) => t.id === taskId) ?? TASK_A;
    const body = JSON.parse(req.postData() ?? '{}');
    const entry: MockEntry = {
      id: `new-${idSeq++}`,
      task: task.id,
      task_short_id: task.short_id,
      task_name: task.name,
      project: task.project_id,
      project_code: 'RIV',
      project_name: task.project_name,
      minutes: body.minutes,
      entry_date: body.entry_date,
    };
    state.entries.push(entry);
    // The POST returns the plain TimeEntry shape; the task/project labels belong to
    // the weekly read serializer only.
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        id: entry.id,
        task: entry.task,
        minutes: entry.minutes,
        entry_date: entry.entry_date,
        note: '',
        source: 'manual',
        server_version: 1,
        created_at: '2026-01-01T00:00:00Z',
      }),
    });
  });

  // POST / DELETE /me/timesheets/{week}/submit — the marker.
  await page.route('**/api/v1/me/timesheets/*/submit/', async (route) => {
    const req = route.request();
    const week = new URL(req.url()).pathname.split('/').filter(Boolean).at(-2) ?? '';
    const monday = mondayOf(week);
    if (req.method() === 'POST') {
      state.submitted.add(monday);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ week_start: monday, submitted_at: '2026-01-01T00:00:00Z' }),
      });
    } else {
      state.submitted.delete(monday);
      await route.fulfill({ status: 204, body: '' });
    }
  });
}

test.describe('Timesheet — weekly grid (#1435, ADR-0224)', () => {
  test('renders the grid with row/day/week totals and flags a day over 8h', async ({ page }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');

    await expect(page.getByRole('heading', { level: 1, name: 'Timesheet' })).toBeVisible();
    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid).toBeVisible();

    // Both task rows render with their labels.
    await expect(grid.getByText('Foundation pour')).toBeVisible();
    await expect(grid.getByText('Framing')).toBeVisible();

    // Monday total is 9h → flagged amber (asserted via the accessible label, not styling).
    await expect(page.getByLabel(/Mon total 9:00, over 8 hours/)).toBeVisible();

    // Week total 11:00 in the footer.
    await expect(page.getByLabel('Week total 11:00')).toBeVisible();
  });

  test('typing hours into an empty cell creates an entry and updates the totals', async ({
    page,
  }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');

    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid).toBeVisible();
    await expect(page.getByLabel('Week total 11:00')).toBeVisible();

    // Foundation pour row: Wednesday (3rd day cell) is empty → type 3 hours.
    const row = grid.getByRole('row').filter({ hasText: 'Foundation pour' });
    const wedCell = row.getByRole('gridcell').nth(2);
    const input = wedCell.locator('input');
    await input.click();
    await input.fill('3');
    await input.press('Enter');

    // POST create fired, refetch reflects it: week total 11:00 → 14:00.
    await expect(page.getByLabel('Week total 14:00')).toBeVisible();
  });

  test('a future-day cell is inert — no loggable input (#1926)', async ({ page }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');

    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid).toBeVisible();

    // Today is pinned to Fri 2026-06-19, so this week's Saturday (6th day column) hasn't
    // happened yet: it renders inert (no input) so the client can't POST a future entry_date
    // the server rejects with 400.
    const row = grid.getByRole('row').filter({ hasText: 'Foundation pour' });
    const satCell = row.getByRole('gridcell').nth(5);
    await expect(satCell).toHaveAttribute('aria-readonly', 'true');
    await expect(satCell.locator('input')).toHaveCount(0);

    // A past/today cell in the same row stays editable (Wednesday, 3rd column).
    await expect(row.getByRole('gridcell').nth(2).locator('input')).toHaveCount(1);
  });

  test('a cell with two entries lists them, 15 asks, 0 clears, and the header logs time', async ({
    page,
  }) => {
    await setupTimesheet(page, { secondEntry: true });
    await page.route('**/api/v1/me/time-entries/recent-tasks/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [] }),
      }),
    );
    await page.goto('/me/timesheet');

    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    const row = grid.getByRole('row').filter({ hasText: 'Foundation pour' });
    await row.getByRole('button', { name: /Tue 16, 2:45, 2 entries — open the list/ }).click();

    const list = page.getByRole('dialog', { name: 'Foundation pour' });
    await expect(list.getByRole('status')).toContainText('2 entries · 2:45');
    await expect(list.getByRole('button', { name: 'Add time to this day' })).toBeVisible();

    // 15 is not saved until its unit is picked (AC4.4).
    const second = list.getByRole('textbox', { name: 'Time of entry 2' });
    await second.fill('15');
    await second.press('Enter');
    await expect(list.getByRole('status')).toContainText('2:45');
    await list.getByRole('button', { name: '15 minutes' }).click();
    await expect(list.getByRole('status')).toContainText('2 entries · 2:15');

    await list.getByRole('button', { name: 'Delete entry 1, 2:00' }).click();
    await expect(list.getByRole('status')).toContainText('1 entry · 0:15');
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(page.getByLabel('Week total 9:15')).toBeVisible();

    // A cell asks the same question, and 0 clears one.
    const wed = row.getByRole('textbox', { name: /Foundation pour, Wed 17/ });
    await wed.fill('15');
    await wed.press('Enter');
    await expect(row.getByRole('button', { name: '15 hours' })).toBeVisible();
    await row.getByRole('button', { name: '15 minutes' }).click();
    await expect(page.getByLabel('Week total 9:30')).toBeVisible();

    const monday = grid.getByRole('textbox', { name: /Framing, Mon 15/ });
    await monday.fill('0');
    await monday.press('Enter');
    await expect(page.getByLabel('Week total 5:30')).toBeVisible();

    await page.getByRole('button', { name: 'Log time', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Log time' })).toBeVisible();
  });

  test('the week stepper re-reads a different week', async ({ page }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');

    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid).toBeVisible();

    const stepper = page.locator('span', { hasText: /,\s*20\d\d$/ }).first();
    const before = (await stepper.textContent())?.trim();
    await page.getByRole('button', { name: 'Next week' }).click();
    await expect.poll(async () => (await stepper.textContent())?.trim()).not.toBe(before);
  });

  test('an online validation 400 shows inline on the cell, not the global sync badge (#1945)', async ({
    page,
  }) => {
    await setupTimesheet(page);

    // Force the Monday cell of Foundation pour (entry ts-a-mon) to be rejected with a
    // DRF 400. Registered after setup so it takes precedence for that exact path; GET /
    // DELETE fall through to the stateful store route.
    await page.route('**/api/v1/me/time-entries/ts-a-mon/', async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ entry_date: ['Entry date cannot be in the future.'] }),
        });
        return;
      }
      await route.fallback();
    });

    await page.goto('/me/timesheet');
    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid).toBeVisible();

    // The badge is calm before the write.
    await expect(page.getByRole('button', { name: /Synced/ })).toBeVisible();

    // Edit the Monday (first day) cell of Foundation pour → the PATCH 400s.
    const row = grid.getByRole('row').filter({ hasText: 'Foundation pour' });
    const monCell = row.getByRole('gridcell').nth(0);
    const input = monCell.locator('input');
    await input.click();
    await input.fill('6');
    await input.press('Enter');

    // The reason renders inline on the cell (role="alert")…
    await expect(page.getByRole('alert')).toHaveText('Entry date cannot be in the future.');

    // …and the global sync badge NEVER escalates to "Sync error".
    await expect(page.getByRole('button', { name: /Sync error/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Synced/ })).toBeVisible();
  });

  test('Submit week toggles the submission marker', async ({ page }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');

    await expect(page.getByRole('grid', { name: 'Weekly timesheet' })).toBeVisible();

    const submit = page.getByRole('button', { name: 'Submit week' });
    await expect(submit).toBeEnabled();
    await submit.click();

    // Marker flips: the action becomes Withdraw and a Submitted chip appears.
    await expect(page.getByRole('button', { name: 'Withdraw' })).toBeVisible();
    await expect(page.getByTestId('timesheet-status-chip')).toHaveText(/Submitted/);

    // #2174: a submitted cell that carries time points the contributor to the real
    // remedy (Withdraw, in the banner) — NOT the wrong "edit on My Work" guidance, and
    // never the broken "0 entries / 1 entries" grammar.
    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    const row = grid.getByRole('row').filter({ hasText: 'Foundation pour' });
    const monCell = row.getByRole('gridcell').nth(0);
    await expect(monCell).toHaveAttribute(
      'aria-label',
      /week submitted, withdraw to edit \(Withdraw, in the banner above\)/,
    );
    // The cell is now read-only — no editable input remains on a submitted week.
    await expect(monCell.locator('input')).toHaveCount(0);
    // No cell in this seed holds several entries, so none offers a list.
    await expect(grid.getByRole('button', { name: /open the list/ })).toHaveCount(0);
  });

  test('open tasks scheduled this week with no entries yet are rows of zeros (#4766, #4783)', async ({
    page,
  }) => {
    await setupTimesheet(page, { seedEntries: false, assigned: [...TASKS, TASK_DONE, TASK_LATER] });
    await page.goto('/me/timesheet');

    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid).toBeVisible();
    await expect(page.getByTestId('empty-state')).toHaveCount(0);

    // Every open, unscheduled assignment is a row — nothing logged, nothing hidden.
    for (const name of ['Foundation pour', 'Framing', 'Roofing']) {
      await expect(grid.getByRole('row').filter({ hasText: name })).toBeVisible();
    }
    await expect(page.getByLabel('Week total 0:00')).toBeVisible();
    // Finished work is never read, and work scheduled after this week is not a zero row.
    await expect(grid.getByRole('row').filter({ hasText: 'Site survey' })).toHaveCount(0);
    await expect(grid.getByRole('row').filter({ hasText: 'Landscaping' })).toHaveCount(0);

    // Log the first hours of the week into a zero row: the POST lands and totals move.
    const row = grid.getByRole('row').filter({ hasText: 'Roofing' });
    const input = row.getByRole('gridcell').nth(0).locator('input');
    await input.click();
    await input.fill('2');
    await input.press('Enter');
    await expect(page.getByLabel('Week total 2:00')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Submit week' })).toBeEnabled();

    // …and the later task stays one pick away: the picker offers exactly it.
    await page.getByRole('button', { name: /add project or task/i }).click();
    await expect(page.getByRole('listbox').getByRole('option')).toHaveCount(1);
    await page.getByRole('option', { name: /Landscaping/ }).click();
    await expect(grid.getByRole('row').filter({ hasText: 'Landscaping' })).toBeVisible();
  });

  test('the empty state is reserved for a week with no assignments and nothing logged (#4766)', async ({
    page,
  }) => {
    await setupTimesheet(page, { seedEntries: false, assigned: [] });
    await page.goto('/me/timesheet');

    const empty = page.getByTestId('empty-state');
    await expect(empty).toBeVisible();
    await expect(
      empty.getByRole('heading', { name: 'Nothing assigned to you this week' }),
    ).toBeVisible();
    await expect(page.getByRole('grid', { name: 'Weekly timesheet' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Submit week' })).toBeDisabled();
  });

  test('copy last week\u2019s rows seeds zeroed rows and never writes or submits (#1950)', async ({
    page,
  }) => {
    await setupTimesheet(page, { assigned: [], lastWeek: 'roofing' });
    const writes: string[] = [];
    page.on('request', (r) => {
      if (r.method() !== 'GET' && r.url().includes('/api/v1/'))
        writes.push(`${r.method()} ${r.url()}`);
    });
    await page.goto('/me/timesheet');

    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid.getByText('Foundation pour')).toBeVisible();
    await expect(grid.getByText('Roofing')).toHaveCount(0);

    await page.getByRole('button', { name: /Copy last week.s rows/ }).click();

    await expect(page.getByTestId('timesheet-copy-note')).toHaveText(/Added 1 row from last week/);
    await expect(grid.getByText('Roofing')).toBeVisible();
    // Hours were not copied: the week total is still the seeded 11:00 and nothing was written.
    await expect(page.getByLabel('Week total 11:00')).toBeVisible();
    expect(writes).toEqual([]);
    await expect(page.getByRole('button', { name: 'Submit week' })).toBeEnabled();
  });

  test('fill across copies the first weekday to the empty past weekdays of one row (#1950)', async ({
    page,
  }) => {
    await setupTimesheet(page, { assigned: [] });
    await page.goto('/me/timesheet');
    // Framing has only Mon 4h; Tue/Wed/Thu are past and empty, Fri is today.
    await page.getByRole('button', { name: /Fill across the week for RIV-2 Framing/ }).click();
    // 11h seeded + 4h on each of Tue, Wed, Thu, Fri(today) = 27h.
    await expect(page.getByLabel('Week total 27:00')).toBeVisible();
  });

  test('copy last week with no rows last week says so and adds nothing (#1950)', async ({
    page,
  }) => {
    await setupTimesheet(page, { seedEntries: false, assigned: [], lastWeek: 'none' });
    await page.goto('/me/timesheet');
    await expect(page.getByTestId('empty-state')).toBeVisible();

    await page.getByRole('button', { name: /Copy last week.s rows/ }).click();

    await expect(page.getByTestId('timesheet-copy-note')).toHaveText('No rows last week to copy.');
    await expect(page.getByRole('grid', { name: 'Weekly timesheet' })).toHaveCount(0);
  });
});

test.describe('Timesheet — non-project time (#5243)', () => {
  test('adds a Paid time off row and records hours with no task', async ({ page }) => {
    await setupTimesheet(page);
    const posts: Array<{ url: string; body: unknown }> = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().includes('time-entries'))
        posts.push({ url: r.url(), body: r.postDataJSON() });
    });
    await page.goto('/me/timesheet');
    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(page.getByLabel('Week total 11:00')).toBeVisible();

    await page.getByLabel('Add non-project time').selectOption('pto');
    await page.getByRole('button', { name: 'Add row' }).click();
    await expect(grid.getByRole('rowheader', { name: 'Non-project' })).toBeVisible();

    const row = grid.getByRole('row').filter({ hasText: 'Paid time off' });
    await expect(row).toContainText('No task');
    const input = row.getByRole('gridcell').nth(2).locator('input');
    await input.click();
    await input.fill('8');
    await input.press('Enter');

    // The stateful mock serves the entry back on the refetch: 11:00 + 8:00.
    await expect(page.getByLabel('Week total 19:00')).toBeVisible();
    // The total is optimistic and can render before the POST is sent, so poll for it.
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0].url).toMatch(/\/api\/v1\/me\/time-entries\/$/);
    expect(posts[0].body).toMatchObject({ minutes: 480, category: 'pto' });
    // PTO is now a task-less row, so the control no longer offers it.
    await expect(page.getByLabel('Add non-project time').locator('option')).toHaveText([
      'Admin',
      'Training',
    ]);
  });

  test('a refused non-project entry shows its reason inline on the cell', async ({ page }) => {
    await setupTimesheet(page);
    // Registered after setup, so it wins for the POST; the weekly GET falls through.
    await page.route('**/api/v1/me/time-entries/', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({
            entry_date: ['Entry date cannot be more than 60 days in the past.'],
          }),
        });
        return;
      }
      await route.fallback();
    });
    await page.goto('/me/timesheet');
    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid).toBeVisible();

    await page.getByLabel('Add non-project time').selectOption('training');
    await page.getByRole('button', { name: 'Add row' }).click();
    const input = grid
      .getByRole('row')
      .filter({ hasText: 'Training' })
      .getByRole('gridcell')
      .nth(0)
      .locator('input');
    await input.click();
    await input.fill('2');
    await input.press('Enter');

    await expect(page.getByRole('alert')).toHaveText(
      'Entry date cannot be more than 60 days in the past.',
    );
    await expect(page.getByLabel('Week total 11:00')).toBeVisible();
  });
});

test.describe('Timesheet — phone day list (#1949)', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('collapses to one day, steps between days, and logs hours', async ({ page }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');

    // No seven-column grid on a phone: one day (today, Fri) with a field per task.
    await expect(page.getByRole('grid', { name: 'Weekly timesheet' })).toHaveCount(0);
    const day = page.getByRole('grid', { name: 'Timesheet for Fri 19' });
    await expect(day).toBeVisible();
    await expect(page.getByText('Today · Fri, Jun 19')).toBeVisible();
    await expect(day.getByText('Foundation pour')).toBeVisible();

    // Hours keyed for Friday move the day total.
    await day.getByRole('textbox', { name: /Foundation pour, Fri 19/ }).fill('2');
    await day.getByRole('textbox', { name: /Foundation pour, Fri 19/ }).press('Enter');
    await expect(day.getByLabel('Fri 19 total 2:00')).toBeVisible();

    // Step back four days to Monday: 9h across two tasks, flagged over 8h.
    for (let i = 0; i < 4; i++) await page.getByRole('button', { name: 'Previous day' }).click();
    const mon = page.getByRole('grid', { name: 'Timesheet for Mon 15' });
    await expect(mon.getByLabel(/Mon 15 total 9:00, over 8 hours/)).toBeVisible();

    // The stepper buttons are 44px touch targets.
    const box = await page.getByRole('button', { name: 'Next day' }).boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  });

  test('adds a Paid time off row on the phone and posts it with no task', async ({ page }) => {
    await setupTimesheet(page);
    const posts: Array<{ url: string; body: unknown }> = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().includes('time-entries'))
        posts.push({ url: r.url(), body: r.postDataJSON() });
    });
    await page.goto('/me/timesheet');
    const day = page.getByRole('grid', { name: 'Timesheet for Fri 19' });
    await expect(day).toBeVisible();

    await page.getByLabel('Add non-project time').selectOption('pto');
    await page.getByRole('button', { name: 'Add row' }).click();
    const field = day.getByRole('textbox', { name: /Paid time off, Fri 19/ });
    await field.fill('8');
    await field.press('Enter');

    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0].url).toMatch(/\/api\/v1\/me\/time-entries\/$/);
    expect(posts[0].body).toMatchObject({ minutes: 480, category: 'pto' });
  });

  test('says so when the phone is offline', async ({ page, context }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');
    await expect(page.getByRole('grid', { name: 'Timesheet for Fri 19' })).toBeVisible();
    await context.setOffline(true);
    await expect(page.getByTestId('timesheet-offline-pill')).toHaveText(
      /Offline: hours saved on this device/,
    );
  });
});

/** Every write the page sends, as "METHOD /path". */
function recordWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() !== 'GET') writes.push(`${r.method()} ${new URL(r.url()).pathname}`);
  });
  return writes;
}

test.describe('Timesheet — a number waiting for hours or minutes (#3358)', () => {
  test('Submit week holds, goes to the cell, and submits once it is answered', async ({ page }) => {
    await setupTimesheet(page);
    const writes = recordWrites(page);
    await page.goto('/me/timesheet');

    const cell = page.getByRole('textbox', { name: 'RIV-3 Roofing, Wed 17' });
    await cell.fill('15');
    await page.getByRole('heading', { level: 1 }).click();
    await expect(page.getByText('Not saved')).toBeVisible();

    const submit = page.getByRole('button', { name: 'Submit week' });
    await expect(submit).toHaveAttribute('aria-disabled', 'true');
    // `force`: Playwright treats aria-disabled as disabled, and a person can still press it.
    await submit.click({ force: true });
    await expect(cell).toBeFocused();
    await expect(cell).toHaveValue('15');
    await expect(page.getByTestId('timesheet-submit-hold')).toHaveText(
      'Choose hours or minutes for Roofing, Wed 17 first.',
    );
    expect(writes).toEqual([]);

    await page.getByRole('button', { name: '15 minutes' }).click();
    await expect(page.getByLabel('Week total 11:15')).toBeVisible();
    await submit.click();

    // Focus follows the press to the line that took the button's place, never to Withdraw.
    await expect(page.getByText(/^Submitted, waiting for your manager/)).toBeFocused();
    await expect.poll(() => writes.filter((w) => w.endsWith('/submit/')).length).toBe(1);
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('the value stays on its own day when the day is stepped', async ({ page }) => {
      await setupTimesheet(page);
      const writes = recordWrites(page);
      await page.goto('/me/timesheet');

      await page.getByRole('textbox', { name: 'RIV-3 Roofing, Fri 19' }).fill('15');
      await page.getByRole('button', { name: 'Previous day' }).tap();

      const thursday = page.getByRole('textbox', { name: 'RIV-3 Roofing, Thu 18' });
      await expect(thursday).toHaveValue('');
      await expect(page.getByRole('button', { name: '15 minutes' })).toHaveCount(0);
      await thursday.tap();
      await page.getByRole('button', { name: 'Next day' }).tap();

      await expect(page.getByRole('textbox', { name: 'RIV-3 Roofing, Fri 19' })).toHaveValue('15');
      await expect(page.getByText('Not saved')).toBeVisible();
      expect(writes).toEqual([]);
    });
  });
});
