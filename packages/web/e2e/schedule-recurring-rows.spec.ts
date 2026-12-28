/**
 * The Schedule's opening state for a plan with a recurring task, and what the page
 * remembers per project (#4503): one row per series with a count that opens it, and the
 * divider and zoom each project was left at.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

const PROJECT_A = 'e2e-v2-00000000-0000-0000-0000-00000000450a';
const PROJECT_B = 'e2e-v2-00000000-0000-0000-0000-00000000450b';
const TEMPLATE_ID = '00000000-0000-4000-8000-0000000045a0';
const OCCURRENCES = 12;

const iso = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

const base = {
  duration: 5,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  status: 'NOT_STARTED',
  total_float: 5,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
  recurrence_template_id: null,
};

const TASKS = [
  ...[1, 2, 3].map((n) => ({
    ...base,
    id: `00000000-0000-4000-8000-00000000450${n}`,
    wbs_path: `${n}`,
    name: `Work item ${n}`,
    early_start: iso(n * 5 - 10),
    early_finish: iso(n * 5 - 5),
    planned_start: iso(n * 5 - 10),
  })),
  {
    ...base,
    id: TEMPLATE_ID,
    wbs_path: '4',
    name: 'Daily standup',
    has_recurrence: true,
    early_start: null,
    early_finish: null,
    planned_start: null,
  },
  ...Array.from({ length: OCCURRENCES }, (_, i) => ({
    ...base,
    id: `00000000-0000-4000-8000-0000000046${String(i).padStart(2, '0')}`,
    wbs_path: '',
    name: 'Daily standup',
    recurrence_template_id: TEMPLATE_ID,
    early_start: null,
    early_finish: null,
    planned_start: null,
  })),
];

const project = (id: string, name: string) => ({
  id,
  name,
  description: '',
  start_date: iso(-60),
  calendar: 'default',
});

async function open(page: Page, projectId: string, v2: boolean) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript((on) => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: on }));
  }, v2);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [project(PROJECT_A, 'Project A'), project(PROJECT_B, 'Project B')],
    projectId,
    tasks: TASKS,
  });
  await setupTaskStore(page, { tasks: TASKS });
  await page.goto(`/projects/${projectId}/schedule`);
  await expect(standups(page).first()).toBeVisible({ timeout: 15_000 });
}

const standups = (page: Page) => page.getByTestId('row-task-name').filter({ hasText: 'Daily' });
const divider = (page: Page) => page.getByRole('separator', { name: 'Resize item list panel' });
const width = async (page: Page) => Number(await divider(page).getAttribute('aria-valuenow'));
/** Chart width in px: the span is fixed, so this moves only with the zoom. */
const chartWidth = (page: Page) =>
  page.getByTestId('schedule-canvas-scroll').evaluate((el) => el.scrollWidth);

for (const v2 of [true, false]) {
  test.describe(`recurring series and remembered layout, shell ${v2 ? 'v2' : 'v1'}`, () => {
    test('a recurring task opens as one row with a count, and lists its repeats on request', async ({
      page,
    }) => {
      await open(page, PROJECT_A, v2);
      await expect(standups(page)).toHaveCount(1);
      const show = page.getByRole('button', { name: 'Show 12 repeats of Daily standup' });
      await expect(show).toHaveText('×12');
      // By keyboard: the row acts on Enter too, and must not take this one.
      await show.focus();
      await page.keyboard.press('Enter');
      await expect(standups(page)).toHaveCount(OCCURRENCES + 1);
      const hide = page.getByRole('button', { name: 'Hide 12 repeats of Daily standup' });
      await expect(hide).toBeFocused();
      await hide.click();
      await expect(standups(page)).toHaveCount(1);
    });

    test('a link to one occurrence lists the series', async ({ page }) => {
      await open(page, PROJECT_A, v2);
      await expect(standups(page)).toHaveCount(1);
      await page.goto(`/projects/${PROJECT_A}/schedule?task=00000000-0000-4000-8000-000000004607`);
      await expect(standups(page)).toHaveCount(OCCURRENCES + 1, { timeout: 15_000 });
    });

    test('the divider and the zoom come back after a reload', async ({ page }) => {
      await open(page, PROJECT_A, v2);
      const openedAt = await width(page);
      const openedChart = await chartWidth(page);

      await divider(page).focus();
      for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowLeft');
      const dragged = openedAt - 48;
      await expect.poll(() => width(page)).toBe(dragged);
      await page.keyboard.press('ControlOrMeta+Equal');
      await page.keyboard.press('ControlOrMeta+Equal');
      await expect.poll(() => chartWidth(page)).toBeGreaterThan(openedChart * 1.2);
      const zoomed = await chartWidth(page);

      await page.reload();
      await expect(standups(page).first()).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => width(page)).toBe(dragged);
      await expect.poll(() => chartWidth(page)).toBe(zoomed);
    });

    test('another project keeps its own default', async ({ page }) => {
      await open(page, PROJECT_B, v2);
      const openedAt = await width(page);
      const openedChart = await chartWidth(page);
      await page.evaluate((id) => {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith('trueppm.schedule.layout.')) localStorage.removeItem(key);
        }
        localStorage.setItem(
          `trueppm.schedule.layout.1.${id}`,
          JSON.stringify({ taskWidth: 400, pxPerDay: 40 }),
        );
      }, PROJECT_A);
      await page.reload();
      await expect(standups(page).first()).toBeVisible({ timeout: 15_000 });
      expect(await width(page)).toBe(openedAt);
      await expect.poll(() => chartWidth(page)).toBe(openedChart);
    });
  });
}
