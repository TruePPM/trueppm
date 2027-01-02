import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { flushPage } from './fixtures/settle';

/**
 * Program Settings → Rollup KPIs E2E (#527, ADR-0169).
 *
 * Verifies the settings surface is wired to ``/api/v1/programs/:id/rollup-config/``:
 * - The KPI list and aggregation policy radio render from the GET response.
 * - Toggling a KPI fires a PATCH (after the 250ms debounce).
 * - Changing the policy shows the Unsaved-changes bar; Save fires a PATCH.
 * - Non-admin role sees disabled controls and the Read-only pill.
 */

const ME_ID = 'user-alice';
const PROGRAM_ID = 'e2e-program-00000000-0000-0000-0000-000000000527';

const FIXTURE_ME = {
  id: ME_ID,
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
  // Admin+ in at least one project (ADR-0122). `RequireAdminSettings` no longer
  // admits on a verdict-less /auth/me (#3350), and `can_access_admin_settings` is a
  // declared MeSerializer field, so a payload omitting it was never representable.
  can_access_admin_settings: true,
};

const FIXTURE_PROGRAM = {
  id: PROGRAM_ID,
  server_version: 1,
  name: 'Phase 2 Modernization',
  description: '',
  code: '',
  methodology: 'HYBRID',
  health: 'AUTO',
  visibility: 'WORKSPACE',
  lead: null,
  lead_detail: null,
  created_by: ME_ID,
  created_at: '2026-05-18T00:00:00Z',
  updated_at: '2026-05-18T00:00:00Z',
  my_role: 400,
  my_role_label: 'Program Admin',
  project_count: 0,
  member_count: 1,
};

const FIXTURE_CONFIG = {
  enabled_kpis: ['schedule_health', 'milestone_health', 'p80_completion'],
  aggregation_policy: 'worst',
  // Exercises the server's DEFERRED_KPI_REASONS lock path (#2404). The server
  // defers no KPI since #4779 (the cost KPIs left with #754/#3426, p80_completion
  // with #4779), so this fixture keeps one deferred on purpose: p80_completion is
  // both unavailable and already enabled here — the stale-config case the picker
  // has to keep switchable OFF.
  unavailable_kpis: {
    p80_completion: 'no_montecarlo_store',
  },
};

type Page = import('@playwright/test').Page;

interface Captures {
  lastPatchBody?: unknown;
  patchCount: number;
}

async function setup(
  page: Page,
  captures: Captures,
  opts: { myRole?: number; config?: typeof FIXTURE_CONFIG } = {},
) {
  const config = opts.config ?? FIXTURE_CONFIG;
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  const pj = (data: unknown) => JSON.stringify(data);
  const program = { ...FIXTURE_PROGRAM, my_role: opts.myRole ?? 400 };

  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [], count: 0, next: null, previous: null }),
    }),
  );
  await page.route('**/api/v1/programs/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [program], count: 1, next: null, previous: null }),
    }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(program) }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup-config/`, async (route) => {
    if (route.request().method() === 'PATCH') {
      captures.patchCount += 1;
      try {
        captures.lastPatchBody = JSON.parse(route.request().postData() ?? '{}');
      } catch {
        captures.lastPatchBody = null;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj(config),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj(config),
    });
  });
  // The page now hosts a live preview (#673) that calls the rollup consumer.
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        aggregation_policy: 'worst',
        policy_available: true,
        project_count: 2,
        program_health: 'at_risk',
        kpis: {
          schedule_health: { available: true, value: 'at_risk' },
          milestone_health: { available: true, value: 'on_track' },
          p80_completion: { available: false, reason: 'no_montecarlo_store' },
        },
      }),
    }),
  );
}

test.describe('Program Settings → Rollup KPIs', () => {
  test('Owner sees KPI groups, current toggles, and the policy radio', async ({ page }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures);
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    await expect(page.getByRole('heading', { name: /^Rollup KPIs/ })).toBeVisible();
    // Subgroup headings render the three categories.
    await expect(page.getByRole('heading', { level: 3, name: /Schedule/ })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: /^Risk$/ })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: /^Cost$/ })).toBeVisible();

    // The three enabled KPIs from the fixture render as aria-checked switches.
    await expect(page.getByRole('switch', { name: 'Schedule health' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByRole('switch', { name: 'Milestone health' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByRole('switch', { name: 'P80 completion date' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // A KPI NOT in the fixture is off.
    await expect(page.getByRole('switch', { name: 'Risk score' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  test('toggling a KPI fires a PATCH containing the updated enabled list', async ({ page }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures);
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    await page.getByRole('switch', { name: 'Risk score' }).click();
    // Optimistic update flips the switch immediately.
    await expect(page.getByRole('switch', { name: 'Risk score' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // PATCH lands after the 250ms debounce + network round-trip.
    await expect.poll(() => captures.patchCount, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
    const body = captures.lastPatchBody as { enabled_kpis?: string[] } | undefined;
    expect(body?.enabled_kpis).toContain('risk_score');
    expect(body?.enabled_kpis).toContain('schedule_health');
  });

  test('a KPI the server reports unavailable cannot be switched on (#2404)', async ({ page }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures, {
      config: { ...FIXTURE_CONFIG, enabled_kpis: ['schedule_health', 'milestone_health'] },
    });
    await page.clock.install();
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    const costVariance = page.getByRole('switch', { name: 'P80 completion date' });
    await expect(costVariance).toHaveAttribute('aria-checked', 'false');
    await expect(costVariance).toHaveAttribute('aria-disabled', 'true');
    await expect(
      page.getByText('Not yet available — needs stored Monte Carlo runs to roll up.').first(),
    ).toBeVisible();

    // `force` bypasses Playwright's actionability check, which already refuses
    // to click an aria-disabled control. Forcing it proves the handler itself
    // no-ops rather than relying on the attribute alone to stop the user.
    await costVariance.click({ force: true });

    // Still off, and no PATCH — the defect was that this saved fine and then
    // rendered nothing on the overview forever.
    await expect(costVariance).toHaveAttribute('aria-checked', 'false');
    await page.clock.runFor(600); // past the 250ms toggle debounce
    await flushPage(page);
    expect(captures.patchCount).toBe(0);
  });

  test('the cost KPIs are live switches, not dead controls (#3426)', async ({ page }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures);
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    const costVariance = page.getByRole('switch', { name: 'Cost variance (CV)' });
    await expect(costVariance).toHaveAttribute('aria-checked', 'false');
    await expect(costVariance).not.toHaveAttribute('aria-disabled', 'true');
    await costVariance.click();

    await expect.poll(() => captures.patchCount, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
    const body = captures.lastPatchBody as { enabled_kpis?: string[] } | undefined;
    expect(body?.enabled_kpis).toContain('cost_variance');
  });

  test('an already-enabled unavailable KPI can still be switched off (#2404)', async ({ page }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures);
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    // p80_completion is in the fixture's enabled_kpis but is unavailable — a
    // config saved before the picker was locked. It must remain removable.
    const p80 = page.getByRole('switch', { name: 'P80 completion date' });
    await expect(p80).toHaveAttribute('aria-checked', 'true');
    await expect(p80).not.toHaveAttribute('aria-disabled', 'true');

    await p80.click();

    await expect.poll(() => captures.patchCount, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
    const body = captures.lastPatchBody as { enabled_kpis?: string[] } | undefined;
    expect(body?.enabled_kpis).not.toContain('p80_completion');
    expect(body?.enabled_kpis).toContain('schedule_health');
  });

  test('changing the aggregation policy shows Unsaved changes and Save sends a PATCH', async ({
    page,
  }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures);
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    // Before any selection, no Unsaved-changes bar.
    await expect(page.getByText(/Unsaved changes/)).toHaveCount(0);

    // The radio input is sr-only; click the visible label text instead.
    await page.getByText('Average', { exact: true }).click();
    await expect(page.getByText(/Unsaved changes/)).toBeVisible();

    await page.getByRole('button', { name: /^Save$/ }).click();
    await expect.poll(() => captures.patchCount, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
    const body = captures.lastPatchBody as { aggregation_policy?: string } | undefined;
    expect(body?.aggregation_policy).toBe('average');
  });

  test('Team Member caller sees the Read-only pill and read-only KPI values', async ({ page }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures, { myRole: 100 });
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    // All sections mount on one page (ADR-0146); the "Read-only" pill also appears
    // in the risk-policy section for a non-admin, so scope to the rollup section.
    const rollup = page.locator('[data-settings-section="rollup"]');
    await expect(rollup.getByRole('heading', { name: /^Rollup KPIs/ })).toBeVisible();
    await expect(rollup.getByText(/Read-only/)).toBeVisible();
    // Below-role users no longer see disabled switches (dead furniture); each KPI
    // renders its effective value + provenance (ReadOnlyIndicator, ADR-0133).
    await expect(rollup.getByRole('switch', { name: 'Schedule health' })).toHaveCount(0);
    await expect(
      rollup.getByLabel('Schedule health: On, managed by the program manager or above. View only.'),
    ).toBeVisible();
  });

  test('the live preview renders the program health and a deferred KPI (#673)', async ({ page }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures);
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    const preview = page.getByRole('region', { name: 'Preview' });
    await expect(preview.getByLabel('Program health: At risk')).toBeVisible();
    await expect(preview.getByText('Worst-case across 2 projects')).toBeVisible();
    // Deferred KPI shows its label with an em-dash value rather than being hidden.
    await expect(preview.getByText('P80 completion')).toBeVisible();
  });

  test('a section-header field-help ⓘ opens a docs deep-link popover (#2266)', async ({ page }) => {
    const captures: Captures = { patchCount: 0 };
    await setup(page, captures);
    await page.goto(`/programs/${PROGRAM_ID}/settings/rollup`);

    const rollup = page.locator('[data-settings-section="rollup"]');
    await expect(rollup.getByRole('heading', { name: /^Rollup KPIs/ })).toBeVisible();

    // The Enabled KPIs section header carries a contextual-help ⓘ (FieldHelp).
    await rollup.getByRole('button', { name: /About the Enabled KPIs options/i }).click();

    // The popover is portaled to <body> (useAnchoredPopover), so query it at
    // page scope, not inside the section locator.
    const dialog = page.getByRole('dialog', { name: /Enabled KPIs/i });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('link', { name: /Learn more/i })).toHaveAttribute(
      'href',
      /docs\.trueppm\.com\/administration\/program-settings/,
    );

    // Escape closes the popover (capture-phase, peels one layer) but keeps the
    // section heading — it never tears down the settings page.
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(rollup.getByRole('heading', { name: /^Rollup KPIs/ })).toBeVisible();
  });
});
