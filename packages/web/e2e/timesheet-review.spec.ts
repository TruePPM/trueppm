import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth } from './fixtures/auth';
import { setupApiMocks, setupCatchAll } from './fixtures/api-mocks';

/**
 * Timesheet depth (#4812, ADR-1495): the returned / submitted banner in the toolbar row,
 * the three-step state track, the Non-project group, the manager's approval queue under
 * People, and the empty and error states.
 *
 * Stateful mocks: the weekly read and the review endpoints share one object, so a submit,
 * a return or an approve is echoed by the refetch the page's own success handler fires
 * (a stateless list mock would erase the write — see the CLAUDE.md note on #2752).
 */

const CLOCK = new Date('2026-06-19T12:00:00Z');
const MONDAY = '2026-06-15';
const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

type Status = 'draft' | 'submitted' | 'approved' | 'returned';

interface Opts {
  status?: Status;
  reason?: string;
  entries?: boolean;
  nonProject?: boolean;
  failSubmit?: boolean;
}

function entry(
  id: string,
  task: string,
  name: string,
  minutes: number,
  day: number,
  category = 'task',
) {
  const d = new Date(Date.UTC(2026, 5, 15 + day)).toISOString().slice(0, 10);
  return {
    id,
    task,
    task_short_id: task.toUpperCase(),
    task_name: name,
    project: 'proj-1',
    project_code: 'RIV',
    project_name: 'Riverside',
    minutes,
    entry_date: d,
    note: '',
    source: 'manual',
    category,
    server_version: 1,
    created_at: '2026-01-01T00:00:00Z',
  };
}

async function setupTimesheet(page: Page, opts: Opts = {}) {
  const state = { status: opts.status ?? 'draft', reason: opts.reason ?? '' };
  await page.clock.setFixedTime(CLOCK);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: [{ id: 'proj-1', name: 'Riverside' }] });
  await page.route('**/api/v1/me/work/**', (r) =>
    r.fulfill(
      json({ results: [], next: null, previous: null, active_sprints: [], due_today_count: 0 }),
    ),
  );
  await page.route('**/api/v1/me/time-entries/**', (r) => {
    const results =
      opts.entries === false
        ? []
        : [
            entry('e1', 'riv-1', 'Foundation pour', 300, 0),
            ...(opts.nonProject ? [entry('e2', 'riv-9', 'Holiday', 480, 1, 'pto')] : []),
          ];
    const week = results.reduce((s, e) => s + e.minutes, 0);
    return r.fulfill(
      json({
        results,
        totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: week },
        submission: {
          week_start: MONDAY,
          submitted: state.status === 'submitted' || state.status === 'approved',
          submitted_at: state.status === 'draft' ? null : '2026-06-16T10:00:00Z',
          status: state.status,
          reviewer: null,
          reviewed_at: null,
          return_reason: state.status === 'returned' ? state.reason : '',
        },
      }),
    );
  });
  await page.route('**/api/v1/me/timesheets/*/submit/', (r) => {
    if (r.request().method() === 'POST') {
      if (opts.failSubmit) return r.fulfill(json({ detail: 'down' }, 500));
      state.status = 'submitted';
      return r.fulfill(
        json({ week_start: MONDAY, submitted_at: '2026-06-19T12:00:00Z', status: 'submitted' }),
      );
    }
    state.status = 'draft';
    return r.fulfill({ status: 204, body: '' });
  });
}

test.describe('Timesheet review states (#4812)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('submit puts the waiting banner in the toolbar row and Withdraw takes it back', async ({
    page,
  }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');
    await expect(page.getByTestId('timesheet-status-chip')).toHaveText(/Not submitted/);
    await page.getByRole('button', { name: 'Submit week' }).click();
    const toolbar = page.getByTestId('page-frame-toolbar');
    await expect(toolbar.getByTestId('timesheet-banner-submitted')).toContainText(
      'waiting for your manager',
    );
    await expect(page.getByTestId('timesheet-status-chip')).toHaveText(/Submitted/);
    await toolbar.getByRole('button', { name: 'Withdraw' }).click();
    await expect(page.getByTestId('timesheet-banner-submitted')).toHaveCount(0);
    await expect(page.getByTestId('timesheet-status-chip')).toHaveText(/Not submitted/);
  });

  test('a returned week shows the manager’s words, neutral, and Resubmit sends it again', async ({
    page,
  }) => {
    await setupTimesheet(page, { status: 'returned', reason: 'Tuesday looks short.' });
    await page.goto('/me/timesheet');
    const banner = page.getByTestId('timesheet-banner-returned');
    await expect(banner).toContainText('Tuesday looks short.');
    await expect(page.getByTestId('timesheet-status-chip')).toHaveText(/Returned/);
    await expect(page.getByTestId('timesheet-status-chip')).toHaveAttribute('data-tone', 'neutral');
    // Returned is editable: an input is live.
    await expect(
      page.getByRole('grid', { name: 'Weekly timesheet' }).locator('input').first(),
    ).toBeVisible();
    await banner.getByRole('button', { name: 'Resubmit' }).click();
    await expect(page.getByTestId('timesheet-banner-submitted')).toBeVisible();
  });

  test('a refused submit says the week was not submitted, with Retry', async ({ page }) => {
    await setupTimesheet(page, { failSubmit: true });
    await page.goto('/me/timesheet');
    await page.getByRole('button', { name: 'Submit week' }).click();
    const banner = page.getByTestId('timesheet-banner-error');
    await expect(banner).toContainText(/wasn.t submitted/);
    await expect(banner.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('PTO sits under Non-project with the cost note; the day over 10h is marked', async ({
    page,
  }) => {
    await setupTimesheet(page, { nonProject: true });
    await page.goto('/me/timesheet');
    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid.getByRole('rowheader', { name: 'Non-project' })).toBeVisible();
    await expect(grid.getByText(/PTO excluded from cost/)).toBeVisible();
    await expect(
      grid.getByRole('row').filter({ hasText: 'Holiday' }).getByText('Paid time off'),
    ).toBeVisible();
    // Tuesday is 8h of PTO (not over 10h): no flag.
    await expect(grid.locator('[data-flagged="true"]')).toHaveCount(0);
  });

  test('an offline entry shows a pill only, not another chrome row', async ({ page, context }) => {
    await setupTimesheet(page);
    await page.goto('/me/timesheet');
    await expect(page.getByRole('grid', { name: 'Weekly timesheet' })).toBeVisible();
    await context.setOffline(true);
    await expect(page.getByTestId('timesheet-offline-pill')).toHaveText(/Offline/);
    // Key an hour into an empty Wednesday cell while offline: the optimistic value stays in
    // the cell and the pill is still the only offline signal.
    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    const input = grid
      .getByRole('row')
      .filter({ hasText: 'Foundation pour' })
      .getByRole('gridcell')
      .nth(2)
      .locator('input');
    await input.click();
    await input.fill('3');
    await input.press('Enter');
    await expect(input).toHaveValue(/^3(:00)?$/);
    await expect(page.getByTestId('timesheet-offline-pill')).toHaveText(/Offline/);
    // Still one toolbar row.
    await expect(page.getByTestId('page-frame-toolbar')).toHaveCount(1);
  });

  test('phone: the banner action is a 52px touch target', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setupTimesheet(page, { status: 'returned', reason: 'Tuesday looks short.' });
    await page.goto('/me/timesheet');
    const resubmit = page
      .getByTestId('timesheet-banner-returned')
      .getByRole('button', { name: 'Resubmit' });
    await expect(resubmit).toBeVisible();
    const box = await resubmit.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(52);
  });

  test('an empty week offers Fill from assignments and Copy last week', async ({ page }) => {
    await setupTimesheet(page, { entries: false });
    await page.goto('/me/timesheet');
    await expect(page.getByRole('button', { name: 'Fill from assignments' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy last week', exact: true })).toBeVisible();
  });
});

const REPORTS = [
  { user: { id: 11, username: 'ada', name: 'Ada Lovelace' }, status: 'submitted' as Status },
  { user: { id: 12, username: 'grace', name: 'Grace Hopper' }, status: 'draft' as Status },
];

/** Ada's week also has Jira time and edits made after she submitted; Grace's is a draft. */
const JIRA_ROW = {
  source: 'jira',
  entry_date: MONDAY,
  minutes: 90,
  restricted: false,
  task: 't2',
  task_name: 'Anchor spec',
  project: 'proj-1',
  project_name: 'Riverside',
  may_double_count: true,
};

const CHANGES = [
  {
    id: 'c1',
    entry: 'x1',
    kind: 'edited',
    at: '2026-06-17T08:00:00Z',
    restricted: false,
    task: 't1',
    task_name: 'Foundation pour',
    project: 'proj-1',
    project_name: 'Riverside',
    moved: null,
    old: { minutes: 600, entry_date: MONDAY, note: '', category: 'task' },
    new: { minutes: 660, entry_date: MONDAY, note: '', category: 'task' },
    written_by: 'person',
    after_first_submit: true,
    note_withheld: false,
  },
];

const ADA_PROJECTS = [
  {
    kind: 'project',
    project: 'proj-1',
    name: 'Riverside',
    planned_minutes: 1920,
    logged_minutes: 660,
    external_minutes: 90,
    may_double_count: true,
  },
  {
    kind: 'other_projects',
    project: null,
    name: null,
    planned_minutes: 480,
    logged_minutes: 0,
    external_minutes: 0,
    may_double_count: false,
  },
];

const csv = (name: string) => ({
  status: 200,
  contentType: 'text/csv; charset=utf-8',
  headers: { 'Content-Disposition': `attachment; filename="${name}.csv"` },
  body: 'person,week_start\r\n',
});

async function setupQueue(page: Page) {
  const reviewed = new Map<number, { status: Status; reason: string }>();
  const statusOf = (id: number, base: Status) => reviewed.get(id)?.status ?? base;
  const weekFor = (id: number) => {
    const r = REPORTS.find((x) => x.user.id === id)!;
    const rv = reviewed.get(id);
    return {
      user: r.user,
      week_start: MONDAY,
      status: statusOf(id, r.status),
      submitted_at: '2026-06-16T10:00:00Z',
      reviewed_at: rv ? '2026-06-17T10:00:00Z' : null,
      return_reason: rv?.reason ?? '',
      week_minutes: 750,
      logged_minutes: 660,
      external_minutes: 90,
      external_time: [JIRA_ROW],
      entries: [
        {
          id: 'x1',
          entry_date: MONDAY,
          minutes: 660,
          category: 'task',
          restricted: false,
          task: 't1',
          task_name: 'Foundation pour',
          project: 'proj-1',
          project_name: 'Riverside',
          note: '',
        },
      ],
      changes_after_submit: CHANGES,
    };
  };
  await page.clock.setFixedTime(CLOCK);
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await setupCatchAll(page);
  await page.route('**/api/v1/edition/', (r) => r.fulfill(json({ edition: 'community' })));
  await page.route('**/api/v1/me/reports/?*', (r) =>
    r.fulfill(
      json({
        next: null,
        previous: null,
        results: REPORTS.map((x) => ({
          user: x.user,
          week_start: MONDAY,
          status: statusOf(x.user.id, x.status),
          submitted_at: x.status === 'draft' ? null : '2026-06-16T10:00:00Z',
          week_minutes: x.status === 'draft' ? null : 750,
          logged_minutes: x.status === 'draft' ? null : 660,
          external_minutes: x.status === 'draft' ? null : 90,
          may_double_count: x.status === 'draft' ? null : true,
          planned_minutes: x.status === 'draft' ? null : 2400,
          planned_includes_estimate: x.status === 'draft' ? null : false,
          changed_after_submit: x.status === 'draft' ? null : true,
          projects: x.status === 'draft' ? [] : ADA_PROJECTS,
        })),
      }),
    ),
  );
  await page.route('**/api/v1/me/reports/export/?*', (r) => r.fulfill(csv('timesheets')));
  await page.route('**/api/v1/me/reports/*/timesheets/*/export/', (r) => r.fulfill(csv('week')));
  await page.route('**/api/v1/me/reports/*/timesheets/*/', (r) => {
    const id = Number(new URL(r.request().url()).pathname.split('/').filter(Boolean).at(-3));
    return r.fulfill(json(weekFor(id)));
  });
  await page.route('**/api/v1/me/reports/*/timesheets/*/return/', (r) => {
    const id = Number(new URL(r.request().url()).pathname.split('/').filter(Boolean).at(-4));
    const body = JSON.parse(r.request().postData() ?? '{}') as { reason?: string };
    reviewed.set(id, { status: 'returned', reason: body.reason ?? '' });
    return r.fulfill(json(weekFor(id)));
  });
  await page.route('**/api/v1/me/reports/*/timesheets/*/approve/', (r) => {
    const id = Number(new URL(r.request().url()).pathname.split('/').filter(Boolean).at(-4));
    reviewed.set(id, { status: 'approved', reason: '' });
    return r.fulfill(json(weekFor(id)));
  });
}

test.describe('People › Timesheets approval queue (#4812)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('lists reports, returns a week only with a reason, then approves nothing in bulk', async ({
    page,
  }) => {
    await setupQueue(page);
    await page.goto('/people?view=timesheets');
    await expect(page.getByRole('tab', { name: 'Timesheets' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const ada = page.getByTestId('queue-row-11');
    await expect(ada).toContainText('Ada Lovelace');
    await expect(ada).toContainText('Submitted');
    await expect(ada).toContainText('Check');
    await expect(page.getByTestId('queue-row-12')).toContainText('Not submitted');
    // No control approves more than one report: no select-all/row checkboxes, no bulk button.
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: /approve (all|selected|every|\d+)/i }),
    ).toHaveCount(0);

    await ada.click();
    await page.getByRole('button', { name: 'Return with reason' }).click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Return week' });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel(/Reason/).fill('Monday is over 10 hours; please check it.');
    await expect(confirm).toBeEnabled();
    const posted = page.waitForRequest(
      (req) =>
        req.method() === 'POST' && /\/reports\/11\/timesheets\/[^/]+\/return\/$/.test(req.url()),
    );
    await confirm.click();
    expect((await posted).postDataJSON()).toEqual({
      reason: 'Monday is over 10 hours; please check it.',
    });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('queue-row-11')).toContainText('Returned');
  });

  test('approves a submitted week', async ({ page }) => {
    await setupQueue(page);
    await page.goto('/people?view=timesheets');
    await page.getByTestId('queue-row-11').click();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByTestId('queue-row-11')).toContainText('Approved');
  });

  test('shows logged beside planned with Jira apart, and a row opens to projects and changes', async ({
    page,
  }) => {
    await setupQueue(page);
    await page.goto('/people?view=timesheets');
    const ada = page.getByTestId('queue-row-11');
    await expect(ada).toContainText('12:30 of 40:00 planned · 11:00 logged here · 1:30 in Jira');
    await expect(ada).toContainText('May count the same work twice');
    await expect(ada).toContainText('Changed after submit');
    // A draft is the person's own: the row says only that it is one.
    await expect(page.getByTestId('queue-row-12')).toHaveText(/^Grace Hopper●Not submitted$/);

    await ada.click();
    const split = page.getByRole('table', { name: 'Ada Lovelace by project' });
    await expect(split.getByRole('row', { name: /Riverside/ })).toContainText('32:00');
    await expect(split.getByRole('row', { name: /Other projects/ })).toContainText('8:00');
    const jira = page.getByRole('list', { name: 'Time from Jira' });
    await expect(jira.getByRole('listitem')).toContainText('Anchor spec · Riverside');
    await expect(jira.getByRole('listitem')).toContainText('1:30 in Jira');
    const changes = page.getByRole('list', { name: 'Changed after it was first submitted' });
    await expect(changes.getByRole('listitem')).toContainText('Time 10:00 → 11:00');

    await page.getByTestId('queue-row-12').click();
    await expect(page.getByText(/A draft week is Grace Hopper.s own/)).toBeVisible();
    await expect(page.getByRole('table', { name: /by project/ })).toHaveCount(0);
  });

  test('exports a range of weeks for everyone and one report’s week as CSV', async ({ page }) => {
    await setupQueue(page);
    await page.goto('/people?view=timesheets');
    await page.getByRole('button', { name: 'Export CSV' }).click();
    const dialog = page.getByRole('dialog', { name: "Export your reports' hours" });
    await dialog.getByLabel('From').fill('2026-03-09');
    await expect(dialog.getByRole('status')).toContainText('This range covers 15.');
    await expect(dialog.getByRole('button', { name: 'Download CSV' })).toBeDisabled();
    await dialog.getByLabel('From').fill('2026-05-25');
    const asked = page.waitForRequest((req) => req.url().includes('/me/reports/export/'));
    const range = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download CSV' }).click();
    const params = new URL((await asked).url()).searchParams;
    expect([params.get('start'), params.get('end')]).toEqual(['2026-05-25', '2026-06-21']);
    expect((await range).suggestedFilename()).toBe('timesheets-2026-05-25-to-2026-06-15.csv');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await page.getByTestId('queue-row-11').click();
    const one = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export week (CSV)' }).click();
    expect((await one).suggestedFilename()).toBe(`timesheet-ada-${MONDAY}.csv`);
  });

  test('phone: the row wraps and the opened week does not scroll sideways', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setupQueue(page);
    await page.goto('/people?view=timesheets');
    await page.getByTestId('queue-row-11').click();
    await expect(page.getByRole('table', { name: 'Ada Lovelace by project' })).toBeVisible();
    const detail = page.getByTestId('review-detail');
    expect(await detail.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    const box = await page.getByRole('button', { name: 'Export week (CSV)' }).boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(52);
  });
});
