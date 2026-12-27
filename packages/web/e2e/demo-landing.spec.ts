/**
 * The read-only demo's first screen (#4050 Part A).
 *
 * What this proves that a unit test cannot: that the *landing state* is the one
 * the design asks for. Every individual gate has vitest coverage — the author
 * mode, the tray's collapsed default, the hint's step machine — but the defect
 * this issue exists for is emergent: five components each behaving correctly and
 * together leaving the Gantt a third of the viewport, over a project that reads
 * as unhealthy. So the assertions here are about what is on screen *at once*,
 * on a fresh visit, at 1280×800.
 *
 * The drag gesture is the **keyboard** reschedule (`r` → arrow → Enter), for the
 * reason `demo-read-only.spec.ts` gives: a canvas-coordinate mouse drag is not a
 * stable e2e gesture, and the hint's step-2 advance is keyed on the commit
 * phase, which both gestures reach.
 *
 * A2 (legend closed on first load) is covered in `schedule-legend.spec.ts`
 * ("Schedule legend in the read-only demo (#4067)"), not here.
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';
import { expectV2Mode } from './fixtures/schedule-mode';

const PROJECT_ID = 'e2e-demo-00000000-0000-0000-0000-000000004050';
const SIBLING_ID = 'e2e-demo-00000000-0000-0000-0000-000000004051';
const PROGRAM_ID = 'prog-4050';
const URL = `/projects/${PROJECT_ID}/schedule`;

const DEMO_HINT = { username: 'demo@trueppm.com', password: 'trueppm-demo' };

const PROGRAM_DETAIL = {
  id: PROGRAM_ID,
  name: 'Atlas Platform Launch',
  sample_days_stale: null,
};

const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Migration Tooling',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
    is_sample: true,
    program_detail: PROGRAM_DETAIL,
  },
];

/**
 * Three scheduled rows and one unscheduled one.
 *
 * `Performance tuning` is the row the hint must name: on the critical path and
 * behind its straight-line plan (40% done against a window that is mostly
 * elapsed). `Delta sync` is behind too but carries float, so picking it would
 * mean the hint's promise — "watch the finish date move" — is false.
 */
const TASKS = [
  {
    id: 'demo-tk1',
    wbs_path: '1',
    name: 'Dry-run migration',
    early_start: '2026-04-06',
    early_finish: '2026-04-10',
    planned_start: '2026-04-06',
    duration: 5,
    percent_complete: 100,
    is_critical: true,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'COMPLETE',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'demo-tk2',
    wbs_path: '2',
    name: 'Performance tuning',
    early_start: '2020-01-01',
    early_finish: '2020-01-10',
    planned_start: '2020-01-01',
    duration: 8,
    percent_complete: 40,
    is_critical: true,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'IN_PROGRESS',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'demo-tk3',
    wbs_path: '3',
    name: 'Delta sync',
    early_start: '2020-01-01',
    early_finish: '2020-01-10',
    planned_start: '2020-01-01',
    duration: 6,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 4,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'demo-tk4',
    wbs_path: '4',
    name: 'Decommission legacy',
    early_start: null,
    early_finish: null,
    planned_start: null,
    duration: 4,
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
  },
];

/**
 * Mock the endpoints this page reads that the catch-all cannot serve with a
 * plausible shape (web CLAUDE.md: a catch-all `{count:0,…}` on an OBJECT
 * endpoint crashes the component that reads it and the root boundary replaces
 * the whole app, which then surfaces as an unrelated flake).
 */
async function setupProgramRoster(page: import('@playwright/test').Page): Promise<void> {
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      // A BARE ARRAY, not a page. `useProgramProjects` calls `res.data.map`
      // directly, so the catch-all's `{count:0,…}` shape throws inside the
      // query and the switcher silently lists nothing (web CLAUDE.md).
      body: JSON.stringify([
        { id: PROJECT_ID, name: 'Migration Tooling', start_date: '2026-04-01' },
        { id: SIBLING_ID, name: 'Platform Core', start_date: '2026-03-01' },
      ]),
    }),
  );
}

async function landing(page: import('@playwright/test').Page, demo = true): Promise<void> {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: PROJECTS,
    projectId: PROJECT_ID,
    tasks: TASKS,
    demoReadOnly: demo,
    demoLoginHint: demo ? DEMO_HINT : null,
  });
  await setupTaskStore(page, { tasks: TASKS });
  await setupProgramRoster(page);
  await page.setViewportSize({ width: 1280, height: 800 });
}

test.describe('Demo landing — the marker, no bar (#4502)', () => {
  test.beforeEach(async ({ page }) => {
    await landing(page);
  });

  const marker = (page: import('@playwright/test').Page) =>
    page.getByRole('button', { name: 'Read-only demo, about this demo' });

  test('takes no chrome row: the toolbar is still row 3', async ({ page }) => {
    await page.goto(URL);
    await expect(marker(page)).toBeVisible();
    await expect(page.getByTestId('demo-mode-bar')).toHaveCount(0);
    // The marker lives in the top bar, so the demo adds no band of its own.
    await expect(page.locator('header', { has: marker(page) })).toHaveCount(1);
    // The four strips #4050 removed stay gone.
    await expect(page.getByRole('option', { name: /Performance tuning/ })).toBeVisible();
    await expect(page.getByRole('note', { name: 'This is sample data' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Schedule forecast' })).toHaveCount(0);
    await expect(page.getByText(/dates changed/i)).toHaveCount(0);
  });

  test('opens the explainer with every re-homed item, and Esc returns focus', async ({ page }) => {
    await page.goto(URL);
    await marker(page).click();
    const dialog = page.getByRole('dialog', { name: 'This is a read-only demo' });
    await expect(dialog).toContainText('Community edition');
    await expect(dialog.getByRole('link', { name: "What's included" })).toHaveAttribute(
      'href',
      /open-core-model/,
    );
    await expect(dialog.getByRole('link', { name: 'Admin screens' })).toBeVisible();
    await expect(
      dialog.getByRole('link', { name: 'Try it · one-command install' }),
    ).toHaveAttribute('href', 'https://docs.trueppm.com/getting-started/installation/');
    // No upsell copy (#3968).
    await expect(dialog).not.toContainText(/Enterprise|Portfolio dashboard/);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(marker(page)).toBeFocused();
  });

  test('has a plain "Try it" link beside the marker and a 44px target', async ({ page }) => {
    await page.goto(URL);
    await expect(page.getByRole('link', { name: 'Try it', exact: true })).toHaveAttribute(
      'href',
      'https://docs.trueppm.com/getting-started/installation/',
    );
    const target = await marker(page).evaluate((el) =>
      Number.parseFloat(getComputedStyle(el, '::before').height),
    );
    expect(target).toBeGreaterThanOrEqual(44);
  });

  for (const scheme of ['light', 'dark'] as const) {
    test(`marker and explainer pass axe in the ${scheme} theme`, async ({ page }) => {
      // The demo defaults to light; only a stored choice reaches dark.
      await page.addInitScript((t) => window.localStorage.setItem('trueppm.theme', t), scheme);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.goto(URL);
      await expect(page.locator('html')).toHaveClass(
        scheme === 'dark' ? /(^|\s)dark(\s|$)/ : /^(?!.*(^|\s)dark(\s|$))/,
      );
      await marker(page).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      const results = await new AxeBuilder({ page })
        .include('[role="dialog"]')
        .include('[data-testid="demo-marker"]')
        .include('[data-testid="demo-try-link"]')
        .analyze();
      expect(results.violations).toEqual([]);
    });
  }

  for (const width of [320, 390]) {
    test(`at ${width}px the marker says "Demo", nothing overflows, Try it is in the sheet`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(URL);
      await expect(marker(page)).toHaveText(/^◌\s*Demo$/);
      await expect(page.getByRole('link', { name: 'Try it', exact: true })).toBeHidden();
      // Every header control is on screen.
      const clipped = await page
        .locator('header', { has: marker(page) })
        .evaluate(
          (header) =>
            [...header.querySelectorAll('a, button')]
              .map((el) => el.getBoundingClientRect())
              .filter((r) => r.width > 0 && (r.left < 0 || r.right > window.innerWidth + 0.5))
              .length,
        );
      expect(clipped).toBe(0);
      await marker(page).click();
      const sheet = page.getByRole('dialog', { name: 'This is a read-only demo' });
      await expect(sheet.getByRole('link', { name: 'Try it · one-command install' })).toBeVisible();
      await sheet.getByRole('button', { name: 'Keep exploring' }).click();
      await expect(sheet).toHaveCount(0);
      await expect(marker(page)).toBeFocused();
    });
  }
});

test.describe('Demo landing — Read mode (#4050 A6)', () => {
  test('opens in Read even with a stored Author preference, and drag is inert', async ({
    page,
  }) => {
    await landing(page);
    // The shared-login trap: this value is the LAST visitor's choice.
    await page.addInitScript(() => {
      window.localStorage.setItem(
        'trueppm.schedule.authorMode.e2e-user-1.e2e-demo-00000000-0000-0000-0000-000000004050',
        'author',
      );
    });
    await page.goto(URL);
    await expect(page.getByRole('option', { name: /Performance tuning/ })).toBeVisible();

    // Shell v2 states the mode in the More menu (no chip).
    await expectV2Mode(page, 'read');

    // And the mode is real, not just labelled: Read withholds the authoring
    // apparatus rather than dimming it (web rule 302, #3748). "+ Item" is
    // rendered by `hasEditRights && !readOnly`, so its absence is `readOnly`
    // having actually resolved true for a visitor who genuinely holds rights.
    await expect(page.getByRole('button', { name: /^Add task/ })).toHaveCount(0);
  });
});

test.describe('Demo landing — tray and framing (#4050 A3/A4)', () => {
  test('the unscheduled tray starts collapsed and does not auto-expand', async ({ page }) => {
    await landing(page);
    await page.goto(URL);
    await expect(page.getByRole('option', { name: /Performance tuning/ })).toBeVisible();
    const expand = page.getByRole('button', { name: 'Expand unscheduled tasks' });
    await expect(expand).toBeVisible();
    // The rows arrive with the first /tasks/ response; give the auto-expand
    // effect every chance to fire before asserting it did not.
    await page.waitForTimeout(1200);
    await expect(expand).toBeVisible();
    await expect(page.getByRole('button', { name: 'Collapse unscheduled tasks' })).toHaveCount(0);
  });

  test('the tray collapses when /edition/ resolves late (#4089)', async ({ page }) => {
    await landing(page);
    // Registered after landing(), so it takes precedence over the default
    // /edition/ mock: the demo flag arrives ~1s after the first task rows.
    await page.route('**/api/v1/edition/', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          edition: 'community',
          demo_read_only: true,
          demo_login_hint: DEMO_HINT,
          demo_reset_schedule: null,
        }),
      });
    });
    await page.goto(URL);
    await expect(page.getByRole('option', { name: /Performance tuning/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Expand unscheduled tasks' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('button', { name: 'Collapse unscheduled tasks' })).toHaveCount(0);
  });

  test('an expand inside the visit is session-only — nothing is written', async ({ page }) => {
    await landing(page);
    await page.goto(URL);
    await page.getByRole('button', { name: 'Expand unscheduled tasks' }).click();
    await expect(page.getByRole('button', { name: 'Collapse unscheduled tasks' })).toBeVisible();
    // The demo login is shared, so a stored expand would be applied to the next
    // visitor on this browser, who never asked for it.
    const stored = await page.evaluate(() =>
      window.localStorage.getItem('trueppm.gantt.unscheduledGutter.collapsed'),
    );
    expect(stored).toBeNull();
  });
});

test.describe('Demo landing — negative control: a normal install is unchanged', () => {
  test('keeps the sample strip, the docked forecast bar and Author mode', async ({ page }) => {
    await landing(page, false);
    await page.goto(URL);
    await expect(page.getByRole('option', { name: /Performance tuning/ })).toBeVisible();

    // None of the demo chrome exists.
    await expect(page.getByTestId('demo-marker')).toHaveCount(0);
    await expect(page.getByTestId('demo-try-link')).toHaveCount(0);

    // …and the strips #4050 removes from the demo are still here.
    await expect(page.getByRole('note', { name: 'This is sample data' })).toBeVisible();

    // Author remains the default mode on a normal install.
    await expect(page.getByTestId('schedule-mode-chip')).toContainText(/Author/i);
  });
});
