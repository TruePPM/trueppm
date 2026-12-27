/**
 * The keyboard reschedule gesture, end to end (#3197): `r` → arrows → Enter →
 * `PATCH /tasks/:id/ {planned_start}`.
 *
 * #3141's defect was a seam, not a layer: the keyboard hook set a store phase,
 * the commit hook listened for an engine event, and nothing connected them, so
 * the gesture announced success without writing. Unit tests on either side pass
 * with the seam open, so this spec asserts on the REQUEST and on the live region
 * only AFTER the request resolves.
 *
 * `setupTaskStore` rather than the stateless list mock: the spec reads DOM state
 * after a write, and the stateless `**\/tasks/**` route would erase it on the
 * success refetch (web CLAUDE.md, #2752).
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

const FIXTURE_PROJECT_ID = 'e2e-kbres-00000000-0000-0000-0000-000000003197';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}/schedule`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Keyboard Reschedule Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function task(id: string, name: string, start: string, finish: string, wbs: string) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: start,
    early_finish: finish,
    planned_start: start,
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  };
}

const FIXTURE_TASKS = [
  task('kb1', 'Foundation', '2026-04-06', '2026-04-10', '1'),
  task('kb2', 'Framing', '2026-04-13', '2026-04-17', '2'),
];

const TASK_URL = /\/api\/v1\/tasks\/kb1\/$/;

test.describe('Keyboard reschedule commits over the wire (#3197)', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
    });
  });

  async function open(page: import('@playwright/test').Page) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();
  }

  test('r, ArrowRight, Enter sends the PATCH, and confirms only after it resolves', async ({
    page,
  }) => {
    const store = await setupTaskStore(page, { tasks: FIXTURE_TASKS });
    // Hold the PATCH so "announced before the write resolved" is observable. Registered
    // after the store, so it runs first and hands the request on via `fallback()`.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Set when the PATCH handler ENTERS the gate: the proof that Enter really
    // fired a request, so "not confirmed yet" below is not vacuously true.
    let patchHeld = false;
    await page.route(TASK_URL, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      patchHeld = true;
      await gate;
      return route.fallback();
    });
    await open(page);

    await page.getByRole('option', { name: /Foundation/ }).focus();
    await page.keyboard.press('r');
    await expect(page.getByTestId('preview-overlay')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');

    // The request is the assertion, not the announcement: announcing without
    // writing is the original bug.
    await expect.poll(() => patchHeld).toBe(true);
    expect(store.patches).toHaveLength(0);
    await expect(page.locator('[aria-live="assertive"]')).not.toHaveText(/Reschedule confirmed/);

    release();
    await expect.poll(() => store.patches.length).toBe(1);
    expect(store.patches[0]).toMatchObject({ planned_start: '2026-04-07' });
    // The data date is long past April 7, so the preview holds the task later and the
    // row draws the held date (#5530). The announcement says which date was saved.
    await expect(page.locator('[aria-live="assertive"]')).toHaveText(
      /Reschedule confirmed\. Saved: start no earlier than Apr 7\. The schedule places this task at /,
    );
  });

  test('a refused PATCH announces the reason, never a confirmation', async ({ page }) => {
    await setupTaskStore(page, { tasks: FIXTURE_TASKS });
    let attempts = 0;
    await page.route(TASK_URL, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      attempts += 1;
      return route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'This task cannot be moved.' }),
      });
    });
    await open(page);

    await page.getByRole('option', { name: /Foundation/ }).focus();
    await page.keyboard.press('r');
    await expect(page.getByTestId('preview-overlay')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');

    await expect.poll(() => attempts).toBeGreaterThan(0);
    const live = page.locator('[aria-live="assertive"]');
    await expect(live).toHaveText(/Reschedule failed\./);
    await expect(live).toHaveText(/This task cannot be moved\./);
    await expect(live).not.toHaveText(/Reschedule confirmed/);
  });

  test.describe('an exact date typed with D (#5530)', () => {
    const TYPED = '2026-04-08';

    /** Nudge once, open the exact-date dialog over the nudge, and type a date. */
    async function typeDate(page: import('@playwright/test').Page) {
      await page.getByRole('option', { name: /Foundation/ }).focus();
      await page.keyboard.press('r');
      await expect(page.getByTestId('preview-overlay')).toBeVisible();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('d');
      const dialog = page.getByRole('dialog', { name: /Reschedule: Foundation/ });
      await dialog.getByLabel('Start date').fill(TYPED);
      return dialog;
    }

    for (const key of ['Enter', 'Space']) {
      test(`${key} on Confirm saves the typed date, not the nudge, and says it is held`, async ({
        page,
      }) => {
        const store = await setupTaskStore(page, { tasks: FIXTURE_TASKS });
        await open(page);
        // Resting on the chart, where Space also arms the pan.
        await page.mouse.move(900, 500);
        const dialog = await typeDate(page);
        await dialog.getByRole('button', { name: 'Confirm' }).focus();
        // Neither arrow may reach the nudge behind the dialog.
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowLeft');
        await expect(dialog).toBeVisible();
        await page.keyboard.press(key);
        await expect(dialog).toBeHidden();

        // The data date is long past April 8, so the schedule holds the task later.
        await expect(page.locator('[aria-live="assertive"]')).toHaveText(
          /Reschedule confirmed\. Saved: start no earlier than Apr 8\. The schedule places this task at /,
        );
        await expect(page.getByText('Saved: start no earlier than Apr 8.').first()).toBeVisible();
        expect(store.patches).toHaveLength(1);
        expect(store.patches[0]).toMatchObject({ planned_start: TYPED });
      });

      test(`${key} on Cancel saves nothing and returns to the nudge`, async ({ page }) => {
        const store = await setupTaskStore(page, { tasks: FIXTURE_TASKS });
        await open(page);
        const dialog = await typeDate(page);
        await dialog.getByRole('button', { name: 'Cancel' }).focus();
        await page.keyboard.press(key);
        await expect(dialog).toBeHidden();
        await expect(page.getByText(/Enter confirm · Esc cancel/)).toBeVisible();
        // The next save is the nudge, and it is the only one.
        await page.keyboard.press('Enter');
        await expect.poll(() => store.patches.length).toBe(1);
        expect(store.patches[0]).toMatchObject({ planned_start: '2026-04-07' });
      });
    }

    test('Escape closes the dialog and keeps the reschedule', async ({ page }) => {
      const store = await setupTaskStore(page, { tasks: FIXTURE_TASKS });
      await open(page);
      const dialog = await typeDate(page);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(page.getByText(/Enter confirm · Esc cancel/)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('[aria-live="assertive"]')).toHaveText('Reschedule cancelled.');
      expect(store.patches).toHaveLength(0);
    });
  });

  test('the arrow keys move between bars again after a reschedule is saved', async ({ page }) => {
    const store = await setupTaskStore(page, { tasks: FIXTURE_TASKS });
    await open(page);
    await page.getByRole('option', { name: /Foundation/ }).focus();
    await page.keyboard.press('r');
    await expect(page.getByTestId('preview-overlay')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect.poll(() => store.patches.length).toBe(1);
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('option', { name: /Framing/ })).toBeFocused();
    await page.keyboard.press('Home');
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeFocused();
  });
});
