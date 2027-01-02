/**
 * Read-only demo: the announcement, the refusal, and the preview that outlives it
 * (ADR-1197 D3/D4, #3926).
 *
 * Three surfaces, one deployment fact (`demo_read_only` on `/edition/`):
 *  - the login screen announces the mode, publishes the shared credential, and
 *    signs the visitor in with one click (#4153);
 *  - the shell carries a persistent indicator;
 *  - a refused write gets the mode's own affordance, and a refused *date* write
 *    leaves the bar where the visitor put it.
 *
 * The commit gesture driven here is the **keyboard** reschedule (`r` → arrow →
 * Enter), for the reason `schedule-preview-overlay.spec.ts` gives: a
 * canvas-coordinate mouse drag is not a stable e2e gesture. The popover's own
 * terminal state is covered branch-by-branch in `ScheduleCommitPopover.test.tsx`
 * and `useScheduleCommit.test.tsx`; what only an e2e can prove is that the dropped
 * date survives the app's own refetch loop, which is what this spec asserts.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/coverage';
import { pinShellV1 } from './fixtures/shell-pin';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';
import { flushPage } from './fixtures/settle';

const FIXTURE_PROJECT_ID = 'e2e-demo-00000000-0000-0000-0000-000000003926';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}/schedule`;

const DEMO_HINT = { username: 'demo@trueppm.com', password: 'trueppm-demo' };

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Read-only Demo Project',
    description: '',
    start_date: '2026-04-01',
    // Without a data date the preview floors at today, and an April task would be drawn
    // held at today instead of at the nudged date.
    status_date: '2026-04-01',
    calendar: 'default',
  },
];

/** The one task the refusal path nudges. Starts Apr 6; `ArrowRight` moves it to Apr 7. */
const FIXTURE_TASKS = [
  {
    id: 'demo-tk1',
    wbs_path: '1',
    name: 'Foundation',
    early_start: '2026-04-06',
    early_finish: '2026-04-10',
    planned_start: '2026-04-06',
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
  },
];

const DEMO_403 = {
  status: 403,
  contentType: 'application/json',
  body: JSON.stringify({
    detail: 'This is a read-only demo. Your change was not saved.',
    code: 'demo_read_only',
  }),
};

const PLAIN_403 = {
  status: 403,
  contentType: 'application/json',
  body: JSON.stringify({ detail: 'You do not have permission to perform this action.' }),
};

/**
 * Refuse every task PATCH with `body`, leaving every other task request to the
 * stateful store registered before this. Playwright matches routes in reverse
 * registration order, so this must be registered LAST.
 */
async function refuseTaskWrites(
  page: import('@playwright/test').Page,
  body: typeof DEMO_403,
): Promise<{ count: () => number }> {
  let count = 0;
  await page.route(/\/api\/v1\/tasks\/[^/]+\/$/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    count += 1;
    return route.fulfill(body);
  });
  return { count: () => count };
}

/** Focus the bar, enter reschedule mode, nudge one day, commit. */
async function keyboardNudge(page: import('@playwright/test').Page): Promise<void> {
  // Focus, don't click: the ARIA overlay is pointer-events-none by design (rule 27).
  await page.getByRole('option', { name: /Foundation/ }).focus();
  await page.keyboard.press('r');
  await expect(page.getByTestId('preview-overlay')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
}

test.describe('Read-only demo — login announcement (ADR-1197 D3)', () => {
  test.beforeEach(async ({ page }) => {
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
      demoReadOnly: true,
      demoLoginHint: DEMO_HINT,
    });
  });

  test('announces the mode and publishes the credential beside a one-click entry', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/login');

    // The marketing-panel note (md and up). The heading pairs the decorative ◆ with
    // the words in one node, so it is matched as that whole line.
    await expect(page.getByText(/^◆\s*Read-only demo$/)).toBeVisible();
    await expect(
      page.getByText(
        'The Schedule is the only interactive part of this demo — drag a task to a new date, or resize its bar to change its duration, and watch the critical path recompute live in your browser. Nothing you do here is saved.',
      ),
    ).toBeVisible();
    // One shared login, so no collaboration to see — and where to go instead (#3998).
    await expect(page.getByText(/Everyone shares this one login/)).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Installation guide (opens in a new tab)' }),
    ).toHaveAttribute('href', 'https://docs.trueppm.com/getting-started/installation/');
    await expect(page.getByText(/Rate limits are lifted for this demo account/)).toBeVisible();
    // A self-hosted install phones nothing home, and links the docs that say so (#4117).
    await expect(page.getByText(/A self-hosted install sends nothing to us/)).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Telemetry and outbound traffic (opens in a new tab)' }),
    ).toHaveAttribute('href', 'https://docs.trueppm.com/administration/networking/#outbound');

    // The credential block inside the form.
    await expect(
      page.getByText(
        'Read-only demo — one click signs you in to the shared account below. Everyone uses the same account, and nothing you change is saved.',
      ),
    ).toBeVisible();
    await expect(page.getByText(DEMO_HINT.username)).toBeVisible();
    await expect(page.getByText(DEMO_HINT.password)).toBeVisible();
    // The disclosure travels with the button, so the click is an informed one.
    await expect(
      page.getByRole('button', { name: 'Explore the demo' }),
    ).toHaveAccessibleDescription(/signs you in to the shared account/);
  });

  test('bare origin → one click → the landing path', async ({ page }) => {
    const landingPath = `/projects/${FIXTURE_PROJECT_ID}/schedule`;
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
      demoReadOnly: true,
      demoLoginHint: DEMO_HINT,
      user: {
        id: 'e2e-demo-visitor',
        username: DEMO_HINT.username,
        display_name: 'Atlas Visitor',
        initials: 'AV',
        email: DEMO_HINT.username,
        // A concrete preference keeps the first-login landing prompt out of the way;
        // what matters here is that the client follows the server's `landing.path`.
        default_landing: 'project_overview',
        landing: { intent: 'project_overview', path: landingPath, resolved_by: 'preference' },
        hidden_views: [],
        role_context: 'unified',
      },
    });
    const tokenBodies: unknown[] = [];
    await page.route('**/api/v1/auth/token/', async (route) => {
      tokenBodies.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ access: 'mock-demo-access-token' }),
      });
    });

    // The interactive demo serves `/` to the SPA; unauthenticated, that is the login
    // screen — so the one-click entry is the bare origin's primary action.
    await page.goto('/');
    await expect(page).toHaveURL(/\/login/);
    await page.getByRole('button', { name: 'Explore the demo' }).click();

    await expect(page).toHaveURL(new RegExp(`${landingPath}$`));
    expect(tokenBodies).toEqual([
      { username: DEMO_HINT.username, password: DEMO_HINT.password, remember_me: false },
    ]);
  });

  test('a refused one-click sign-in shows demo-specific copy, not the credential error (#4156)', async ({
    page,
  }) => {
    // The published credential is only ever refused mid-reset (#4152) — the
    // visitor typed nothing, so the ordinary "Invalid email or password" copy
    // would blame them for a credential they never entered.
    await page.route('**/api/v1/auth/token/', async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'No active account found with the given credentials' }),
      });
    });
    await page.goto('/login');

    const explore = page.getByRole('button', { name: 'Explore the demo' });
    await explore.click();

    await expect(page.getByRole('alert')).toHaveText(
      'The demo is resetting. Wait a minute, then try Explore the demo again.',
    );
    await expect(page.getByText(/Invalid email or password/)).toHaveCount(0);
    // Re-enabled, so the visitor can try again once the reset finishes.
    await expect(explore).toBeEnabled();
    await expect(explore).toHaveText('Explore the demo');
  });

  test('renders no credential block on a normal install', async ({ page }) => {
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
    });
    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText(/^◆\s*Read-only demo$/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Explore the demo' })).toHaveCount(0);
  });
});

test.describe('Read-only demo — the refusal and the preview (ADR-1197 D3/D4)', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
      demoReadOnly: true,
      demoLoginHint: DEMO_HINT,
    });
    // Stateful reads (web CLAUDE.md): the server never accepted the write, so every
    // refetch must keep serving the ORIGINAL dates. A stateless list mock would serve
    // them too — but this one proves it can't be an accident of ordering.
    await setupTaskStore(page, { tasks: FIXTURE_TASKS });
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test('the shell carries the persistent marker', async ({ page }) => {
    await page.goto(BASE_URL);
    const marker = page.getByRole('button', { name: 'Read-only demo, about this demo' });
    await expect(marker).toContainText('Read-only demo');
    await marker.click();
    await expect(page.getByRole('dialog')).toContainText(
      'Changes are refused by the server, not just hidden.',
    );
  });

  test('states the reset cadence when the server publishes a schedule (#4152)', async ({
    page,
  }) => {
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
      demoReadOnly: true,
      demoLoginHint: DEMO_HINT,
      demoResetSchedule: '0 8 * * *',
    });
    await page.goto(BASE_URL);
    await page.getByRole('button', { name: 'Read-only demo, about this demo' }).click();
    await expect(page.getByRole('dialog')).toContainText('Sample data · resets daily at 08:00 UTC');
  });

  test('shows no connection fault — /ws/ is 404 by design (#4048)', async ({ page }) => {
    // The real deployment's nginx 404s the socket; mirror that so a client that still
    // tried to connect would land in the fault states this test forbids.
    let socketAttempts = 0;
    await page.routeWebSocket('**/ws/**', (ws) => {
      socketAttempts += 1;
      void ws.close({ code: 1006 });
    });
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();
    await expect(page.getByTestId('demo-marker')).toBeVisible();
    await expect(page.getByTestId('shell2-status-slot')).toContainText('Synced');
    // A client that connects does so as the project view mounts, which the rows above
    // are past. No attempt at all means no retry can later reach `stale`/`failed`.
    await flushPage(page);
    expect(socketAttempts).toBe(0);
    await expect(page.getByText(/Connection lost|Not live|Disconnected/)).toHaveCount(0);
  });

  test('a refused write gets the mode toast, and the dropped date outlives the refetch', async ({
    page,
  }) => {
    const refusals = await refuseTaskWrites(page, DEMO_403);
    // Installed before the load so the fallback poll's timer is on the test's clock.
    await page.clock.install();
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();

    await keyboardNudge(page);
    await expect.poll(() => refusals.count()).toBeGreaterThan(0);

    // Tier 2 affordance: an info toast, not a red error.
    await expect(page.getByTestId('toast-pill')).toContainText(
      "Read-only demo — that change wasn't saved.",
    );

    // D4 — the load-bearing assertion: the date must outlive the mutation's rollback
    // AND the next refetch, which re-serves the server's date. A single check here
    // would pass on the optimistic frame alone, whether or not the overlay exists.
    const option = page.getByRole('option', { name: /Foundation/ });
    await expect
      .poll(async () => option.getAttribute('aria-label'), { timeout: 8000, intervals: [500] })
      .toContain('starts Apr 7');
    // …and it is still there after the 30 s fallback poll has re-read the task list.
    const refetched = page.waitForResponse(
      (r) => /\/api\/v1\/tasks\/\?/.test(r.url()) && r.request().method() === 'GET',
    );
    await page.clock.runFor(31_000);
    await refetched;
    await flushPage(page);
    await expect(option).toHaveAttribute('aria-label', /starts Apr 7/);

    // A full page reload is the mode's own reset: nothing was persisted, so the
    // server's original date comes back.
    await page.reload();
    await expect(page.getByRole('option', { name: /Foundation/ })).toHaveAttribute(
      'aria-label',
      /starts Apr 6/,
    );
  });

  test('the refusal toast carries a "Try it" link to the installation guide (#4502)', async ({
    page,
  }) => {
    await refuseTaskWrites(page, DEMO_403);
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();
    await keyboardNudge(page);
    await expect(
      page.getByTestId('toast-pill').getByRole('link', { name: 'Try it' }),
    ).toHaveAttribute('href', 'https://docs.trueppm.com/getting-started/installation/');
  });

  test('a second refusal replaces the pill rather than stacking a new one', async ({ page }) => {
    await refuseTaskWrites(page, DEMO_403);
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();

    await keyboardNudge(page);
    await expect(page.getByTestId('toast-pill')).toHaveCount(1);
    await keyboardNudge(page);

    // The transient slot is structural (#3149): a repeat refusal can only ever
    // occupy the one pill, never open a second.
    await expect(page.getByTestId('toast-pill')).toHaveCount(1);
    await expect(page.getByTestId('toast-pill')).toContainText(
      "Read-only demo — that change wasn't saved.",
    );
  });
});

test.describe('Read-only demo — the sample strip is absent entirely (#4049, #4050 A1)', () => {
  // Self-contained: its own fixture project and its own beforeEach, so this block
  // stays a small, isolated addition alongside the other demo-read-only cases.
  const SAMPLE_PROJECT_ID = 'e2e-demo-00000000-0000-0000-0000-000000004049';
  const SAMPLE_PROJECTS = [
    {
      id: SAMPLE_PROJECT_ID,
      name: 'Sample Demo Project',
      description: '',
      start_date: '2026-04-01',
      calendar: 'default',
      is_sample: true,
      program_detail: { id: 'prog-4049', name: 'Atlas Platform Launch', sample_days_stale: null },
    },
  ];

  test('the strip does not render at all, and nothing it said is lost', async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: SAMPLE_PROJECTS,
      projectId: SAMPLE_PROJECT_ID,
      tasks: [],
      demoReadOnly: true,
      demoLoginHint: DEMO_HINT,
    });
    await setupTaskStore(page, { tasks: [] });
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.goto(`/projects/${SAMPLE_PROJECT_ID}/schedule`);
    // #4049 hid only the "Manage demo data" link here. #4050 A1 removes the
    // whole strip on a demo deployment: the top-bar marker states the mode and
    // the shell's own breadcrumb names the project (#4502).
    await expect(page.getByRole('note', { name: 'This is sample data' })).toHaveCount(0);
    await expect(page.getByTestId('demo-marker')).toBeVisible();
    // …and still no route to the teardown page for a visitor who cannot use it.
    await expect(page.getByRole('link', { name: /manage demo data/i })).toHaveCount(0);
  });
});

test.describe('Read-only demo — negative control', () => {
  test('an ordinary 403 on a normal install shows the usual refusal, not the demo one', async ({
    page,
  }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
      // demoReadOnly defaults to false — this is a real install.
    });
    await setupTaskStore(page, { tasks: FIXTURE_TASKS });
    await page.setViewportSize({ width: 1280, height: 800 });

    const refusals = await refuseTaskWrites(page, PLAIN_403);
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();

    // No mode indicator anywhere.
    await expect(page.getByRole('complementary', { name: 'Demo mode' })).toHaveCount(0);

    await keyboardNudge(page);
    await expect.poll(() => refusals.count()).toBeGreaterThan(0);

    // The server's own sentence, through the ordinary refusal path…
    await expect(
      page.getByText('You do not have permission to perform this action.').first(),
    ).toBeVisible();
    // …and never the demo copy.
    await expect(page.getByText("Read-only demo — that change wasn't saved.")).toHaveCount(0);
    // The bar snaps back to the server's date: no overlay is written on a real install.
    await expect(page.getByRole('option', { name: /Foundation/ })).toHaveAttribute(
      'aria-label',
      /starts Apr 6/,
    );
  });
});

test.describe('Read-only demo — shell v2 is the default (#5325)', () => {
  async function mock(page: Page, demoReadOnly: boolean) {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
      demoReadOnly,
      demoLoginHint: demoReadOnly ? DEMO_HINT : undefined,
    });
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  test('the demo opens in shell v2 without the visitor opting in', async ({ page }) => {
    await mock(page, true);
    await page.goto(BASE_URL);
    await expect(page.getByTestId('shell2')).toBeVisible();
    // A default, not a choice: nothing is persisted for the next visitor.
    const stored = await page.evaluate(() => window.localStorage.getItem('trueppm.featureFlags'));
    expect(stored).toBeNull();
  });

  test('a slow /edition/ never paints the v1 shell first (#5326)', async ({ page }) => {
    await mock(page, true);
    // Re-register after `mock` so this handler wins: Playwright runs the most
    // recently added matching route first.
    await page.route('**/api/v1/edition/', async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.fallback();
    });
    // Records whether any app chrome (a <main> landmark) was ever on screen without
    // shell v2's root — i.e. the v1 shell flashing before the remount.
    await page.addInitScript(() => {
      const w = window as unknown as { __v1Painted: boolean };
      w.__v1Painted = false;
      new MutationObserver(() => {
        if (document.querySelector('main') && !document.querySelector('[data-testid="shell2"]')) {
          w.__v1Painted = true;
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(BASE_URL);
    await expect(page.getByTestId('shell2')).toBeVisible();
    const v1Painted = await page.evaluate(
      () => (window as unknown as { __v1Painted: boolean }).__v1Painted,
    );
    expect(v1Painted).toBe(false);
  });

  test('a slow /edition/ on a normal install settles on the default shell (#5326)', async ({ page }) => {
    await mock(page, false);
    await page.route('**/api/v1/edition/', async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.fallback();
    });
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();
    await expect(page.getByTestId('shell2')).toBeVisible();
  });

  test('a failing /edition/ (500) retries once, then opens the normal app (#5326)', async ({
    page,
  }) => {
    await mock(page, false);
    let editionRequests = 0;
    await page.route('**/api/v1/edition/', (route) => {
      editionRequests += 1;
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
    });
    await page.goto(BASE_URL);
    // Retry delay (0.5 s) plus two round trips: far under the 8 s request bound.
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible({ timeout: 4000 });
    await expect(page.getByTestId('shell2')).toBeVisible();
    // The shell no longer waits for the edition read, so the retry can still be pending.
    await expect.poll(() => editionRequests).toBe(2);
  });

  test('a /edition/ that never answers still opens the normal app within the bound (#5326)', async ({
    page,
  }) => {
    // Worst case is two 8 s timeouts plus the 0.5 s retry pause (16.5 s).
    test.setTimeout(45_000);
    await mock(page, false);
    // Held open: the handler neither fulfills nor aborts, so the request hangs.
    await page.route('**/api/v1/edition/', () => new Promise<void>(() => {}));
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId('shell2')).toBeVisible();
  });

  test("a visitor's explicit v1 choice still wins on the demo", async ({ page }) => {
    await mock(page, true);
    await pinShellV1(page);
    await page.goto(BASE_URL);
    await expect(page.getByTestId('demo-marker')).toBeVisible();
    await expect(page.getByTestId('shell2')).toHaveCount(0);
  });

  test("a normal install keeps a visitor's v1 choice", async ({ page }) => {
    await mock(page, false);
    await pinShellV1(page);
    await page.goto(BASE_URL);
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();
    await expect(page.getByTestId('shell2')).toHaveCount(0);
  });
});

test.describe('Read-only demo — opening a project (the visit ping)', () => {
  test('the refused visit ping raises no toast', async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
      demoReadOnly: true,
      demoLoginHint: DEMO_HINT,
    });
    await setupTaskStore(page, { tasks: FIXTURE_TASKS });
    await page.route(/\/api\/v1\/projects\/[^/]+\/visit\/$/, (route) => route.fulfill(DEMO_403));

    // Wait for the refusal itself, so the absence below is read after it arrived.
    const refused = page.waitForResponse(
      (r) => r.url().endsWith(`/projects/${FIXTURE_PROJECT_ID}/visit/`) && r.status() === 403,
    );
    await page.goto(BASE_URL);
    await refused;
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();
    // The interceptor raises the toast as the response reaches the page.
    await flushPage(page);
    await expect(page.getByTestId('toast-pill')).toHaveCount(0);
  });
});

test.describe('Read-only demo — marker in the v1 shell (#4502)', () => {
  for (const width of [320, 390, 1280]) {
    test(`v1 at ${width}px: marker is on screen and the header does not overflow`, async ({
      page,
    }) => {
      await setupAuth(page);
      await setupCatchAll(page);
      await setupApiMocks(page, {
        projects: FIXTURE_PROJECTS,
        projectId: FIXTURE_PROJECT_ID,
        tasks: FIXTURE_TASKS,
        demoReadOnly: true,
        demoLoginHint: DEMO_HINT,
      });
      await setupTaskStore(page, { tasks: FIXTURE_TASKS });
      await pinShellV1(page);
      await page.setViewportSize({ width, height: 800 });
      await page.goto(BASE_URL);
      const marker = page.getByTestId('demo-marker');
      await expect(marker).toBeVisible();
      const clipped = await page.locator('header', { has: marker }).evaluate((header) =>
        [...header.querySelectorAll('a, button')]
          .filter((el) => !el.closest('[data-testid="shell-status-cluster-wrap"]'))
          .map((el) => ({ r: el.getBoundingClientRect(), name: el.getAttribute('aria-label') }))
          .filter(({ r }) => r.width > 0 && (r.left < 0 || r.right > window.innerWidth + 0.5))
          .map(({ r, name }) => `${name} ${Math.round(r.left)}-${Math.round(r.right)}`),
      );
      expect(clipped).toEqual([]);
    });
  }
});
