import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth } from './fixtures/auth';
import { setupApiMocks, setupCatchAll } from './fixtures/api-mocks';
import { paletteSearch } from './fixtures';
import { searchButton } from './fixtures/shell2';

/**
 * E2E for time read from Jira on screen (#5673, ADR-1813): turning it on, the rows marked
 * "in Jira" that cannot be edited, an issue with no task, time in both places and removing
 * ours, a change after approval, turning it off, and a refused token.
 *
 * The mock is stateful: the switch and the delete change what the next read answers.
 */

// A Friday, so Tuesday of that week is in the past.
const CLOCK = new Date('2026-06-19T12:00:00Z');
const MONDAY = '2026-06-15';
const TUESDAY = '2026-06-16';
const TASK = 'task-aaaa';

const ISSUE = (key: string, title: string) => ({
  key,
  title,
  title_withheld: false,
  url: `https://acme.atlassian.net/browse/${key}`,
});

function entry(id: string, minutes: number, over: Record<string, unknown> = {}) {
  return {
    id,
    task: TASK,
    task_short_id: 'RIV-1',
    task_name: 'Structural review',
    project: 'proj-1',
    project_code: 'RIV',
    project_name: 'Riverside',
    minutes,
    entry_date: TUESDAY,
    note: '',
    source: 'manual',
    category: 'task',
    server_version: 1,
    created_at: `${TUESDAY}T09:00:00Z`,
    ...over,
  };
}

const fromJira = (id: string, minutes: number, over: Record<string, unknown> = {}) =>
  entry(id, minutes, {
    source: 'jira',
    server_version: 0,
    read_only: true,
    external: ISSUE('MT-7', 'Load tables'),
    ...over,
  });

interface Opts {
  reading?: boolean;
  week?: 'draft' | 'approved';
  timeStatus?: string;
}

async function setup(page: Page, opts: Opts = {}) {
  const { week = 'draft', timeStatus = 'ok' } = opts;
  const state = { reading: opts.reading ?? true, mine: true, patches: [] as unknown[] };

  await page.clock.setFixedTime(CLOCK);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: [{ id: 'proj-1', name: 'Riverside' }] });

  const json = (body: unknown, status = 200) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

  // The timesheet's rows also come from the assigned tasks; none are needed here.
  await page.route('**/api/v1/me/work/**', async (route) => {
    await route.fulfill(json({ results: [], next: null, previous: null, count: 0 }));
  });

  await page.route('**/api/v1/me/time-entries/**', async (route) => {
    const request = route.request();
    if (request.method() === 'DELETE') {
      state.mine = false;
      await route.fulfill({ status: 204 });
      return;
    }
    const results = [
      ...(state.mine ? [entry('mine', 120)] : []),
      ...(state.reading
        ? [
            fromJira('j-task', 90),
            fromJira('j-free', 45, {
              task: null,
              task_short_id: null,
              task_name: null,
              project: null,
              project_code: null,
              project_name: null,
              external: ISSUE('MT-118', 'Anchor spec'),
            }),
          ]
        : []),
    ];
    const total = results.reduce((sum, e) => sum + e.minutes, 0);
    await route.fulfill(
      json({
        results,
        totals: {
          by_day: { [TUESDAY]: total },
          by_cell: {},
          today_minutes: 0,
          week_minutes: total,
        },
        submission: {
          week_start: MONDAY,
          submitted: week === 'approved',
          submitted_at: week === 'approved' ? `${TUESDAY}T17:00:00Z` : null,
          status: week,
        },
        external: state.reading
          ? {
              source: 'jira',
              enabled: true,
              status: timeStatus,
              as_of: '2026-06-19T11:58:00Z',
              skipped_issues: 0,
              range_minutes: 135,
              changed_since_submit: week === 'approved',
            }
          : null,
        double_counted: null,
      }),
    );
  });

  const connection = () => ({
    name: 'Jira',
    exists: true,
    base_url: 'https://acme.atlassian.net',
    deployment: 'cloud',
    account_email: 'p.patel@acme.com',
    status: 'connected',
    last_synced_at: '2026-06-19T11:58:00Z',
    jql: '',
    project_keys: [],
    poll_enabled: true,
    last_sync: null,
    read_time: state.reading,
    time_status: state.reading ? timeStatus : null,
    config: { deployment: 'cloud', account_email: 'p.patel@acme.com', jql: '', project_keys: [] },
  });
  await page.route('**/api/v1/me/connections/jira/', async (route) => {
    const request = route.request();
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON() as { read_time: boolean };
      state.patches.push(body);
      state.reading = body.read_time;
    }
    await route.fulfill(json(connection()));
  });
  await page.route('**/api/v1/me/connections/jira/sync/', async (route) => {
    await route.fulfill(json({ queued: true }, 202));
  });
  await page.route('**/api/v1/me/credentials/', async (route) => {
    await route.fulfill(json([]));
  });

  return state;
}

test.describe('time from Jira', () => {
  test('is off until turned on, and turning it off says what happens to the weeks', async ({
    page,
  }) => {
    const state = await setup(page, { reading: false });
    await page.goto('/me/settings/connected-accounts');

    const control = page.getByRole('switch', { name: 'Show the time you log in Jira' });
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await control.click();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText(/worklogs show as “in Jira”/)).toBeVisible();

    await control.click();
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText(/Jira time leaves the weeks you haven’t submitted/)).toBeVisible();
    expect(state.patches).toEqual([{ read_time: true }, { read_time: false }]);
  });

  test('marks it "in Jira", keeps it read-only, and removes ours when both have the day', async ({
    page,
  }) => {
    const state = await setup(page);
    await page.goto('/me/timesheet');

    const grid = page.getByRole('grid', { name: 'Weekly timesheet' });
    await expect(grid.getByRole('rowheader', { name: 'Jira', exact: true })).toBeVisible();
    await expect(
      grid.getByRole('button', { name: /MT-118 Anchor spec, Tue 16, 0:45, in Jira/ }),
    ).toBeVisible();
    await expect(page.getByTestId('timesheet-week-jira')).toHaveText('2:15 in Jira');
    await expect(page.getByRole('note', { name: 'Time from Jira' })).toContainText(
      'Jira time read 2m ago.',
    );

    await grid.getByRole('button', { name: /Tue 16: 1:30 also in Jira/ }).click();
    const list = page.getByRole('dialog', { name: 'Structural review' });
    await expect(list).toContainText('2:00 entered here and 1:30 in Jira on this day.');
    await expect(list).toContainText('In Jira');
    // Only ours has a control.
    await expect(list.getByRole('button', { name: /^Delete entry/ })).toHaveCount(1);
    await list.getByRole('button', { name: /^Delete entry/ }).click();

    await expect(list).not.toContainText('entered here');
    await expect(grid.getByRole('button', { name: /also in Jira/ })).toHaveCount(0);
    // The row leaves the screen before the request arrives.
    await expect.poll(() => state.mine).toBe(false);
  });

  test('is found from settings search, which lands on the switch', async ({ page }) => {
    await setup(page, { reading: false });
    await page.goto('/me/timesheet');
    await expect(searchButton(page)).toBeVisible();
    await page.keyboard.press('Control+k');
    await paletteSearch(page).fill('jira');
    await page
      .getByRole('dialog', { name: 'Command palette' })
      .getByRole('option', { name: /^Show the time you log in Jira/ })
      .click();

    await expect(page).toHaveURL(/\/me\/settings\/connected-accounts$/);
    await expect(page.getByRole('switch', { name: 'Show the time you log in Jira' })).toBeFocused();
  });

  test('flags a change after approval', async ({ page }) => {
    await setup(page, { week: 'approved' });
    await page.goto('/me/timesheet');
    await expect(page.getByRole('note', { name: 'Time from Jira' })).toContainText(
      'Jira no longer matches this approved week. The approved hours did not change.',
    );
  });

  test('says the token was refused and where to reconnect', async ({ page }) => {
    await setup(page, { timeStatus: 'auth_failed' });
    await page.goto('/me/timesheet');
    const note = page.getByRole('note', { name: 'Time from Jira' });
    await expect(note).toContainText('Jira refused your token');
    await note.getByRole('link', { name: 'Reconnect Jira' }).click();
    await expect(page).toHaveURL(/connected-accounts#source-jira$/);
    await expect(page.getByRole('switch', { name: 'Show the time you log in Jira' })).toBeVisible();
  });
});
