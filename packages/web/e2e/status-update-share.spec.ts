/**
 * E2E for the public, read-only status-update render (#4805) at
 * `/share/status-update/:token`: the golden path in light and dark, the phone layout
 * that truncates the narrative, and the one "not available" state every unavailable
 * token gets. The page's only request is the anonymous share read; the spec asserts
 * that no authenticated endpoint is called.
 */
import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { expectNoA11yViolationsBothThemes } from './fixtures/a11y';

const SHARE_URL = '**/api/v1/share/status-update/**';

const metric = (value: string | number | null, reason?: string) => ({
  value,
  as_of: '2026-11-20T09:12:00Z',
  definition: 'Server sentence.',
  ...(reason ? { reason } : {}),
});

const SHARE = {
  content_kind: 'status_update',
  project: { name: 'Riverside Renovation', short_id: 'RIV' },
  seq: 4,
  rag: 'amber',
  narrative: 'Vendor slipped the API drop.\n\nWe re-sequenced testing.\n\nNext call Friday.',
  posted_at: '2026-11-20T09:12:00Z',
  author: null,
  computed_health: 'at_risk',
  as_of: '2026-11-20T09:12:00Z',
  slip_unit: 'working_days',
  forecast: {
    p50: metric('2026-12-01'),
    p80: metric('2026-12-07'),
    cpm_finish: metric('2026-11-28'),
    baseline_finish: null,
    baseline_finish_variance_days: metric(null, 'no_baseline'),
  },
  counts: {
    completed_since_previous: metric(3),
    slipped_since_previous: metric(1),
  },
  milestones: [
    { name: 'Beta', cpm_finish: '2026-12-01', baseline_finish: '2026-11-26', variance_days: 3 },
  ],
  risks: null,
  decisions: null,
  cost: null,
  show_assignees: false,
  show_milestone_dates: true,
  show_risks: false,
  show_decisions: false,
  show_phases: false,
  phases: null,
};

test.describe('Public status update share', () => {
  test('golden path: the frozen update, read-only, light and dark', async ({ page }, testInfo) => {
    await setupCatchAll(page);
    // The app root reads `/edition/`, which is anonymous on the server (the role-route
    // matrix pins it `+++++++`); every other API call would be an authenticated one.
    const authed: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (!url.includes('/api/v1/')) return;
      const isPublic =
        url.includes('/api/v1/share/status-update/') || url.endsWith('/api/v1/edition/');
      if (!isPublic || req.headers()['authorization']) authed.push(url);
    });
    await page.route(SHARE_URL, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SHARE) }),
    );
    await page.goto('/share/status-update/tok123');

    await expect(page.getByRole('heading', { name: 'Riverside Renovation' })).toBeVisible();
    await expect(page.getByTestId('status-update-public-page')).toBeVisible();
    await expect(page.getByTestId('share-read-only-chip')).toHaveText('Read-only');
    await expect(page.getByTestId('share-call')).toContainText('At risk');
    await expect(page.getByText('Next call Friday.')).toBeVisible();
    await expect(page.getByTestId('share-milestones')).toContainText('Beta');
    await expect(page.getByTestId('share-frozen-note')).toContainText('frozen when update 4');
    await expect(page.getByTestId('share-cost')).toHaveCount(0);
    await expect(page.getByTestId('share-phases')).toHaveCount(0);
    // No app chrome and no way into the workspace.
    await expect(page.locator('a')).toHaveCount(0);
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await expectNoA11yViolationsBothThemes(page, testInfo);
    expect(authed).toEqual([]);
    await expect(page.getByTestId('share-milestones')).toContainText('+3 working days');
  });

  test('a link that opted in draws each phase with its slip (#5610)', async ({
    page,
  }, testInfo) => {
    await setupCatchAll(page);
    const design = {
      name: 'Design',
      cpm_start: '2027-03-03',
      cpm_finish: '2027-04-18',
      baseline_start: '2027-03-03',
      baseline_finish: '2027-04-11',
      variance_days: 5,
      variance_reason: null,
    };
    const phases = {
      state: 'captured',
      truncated: false,
      items: [
        design,
        {
          ...design,
          name: 'Build',
          cpm_start: '2027-04-21',
          cpm_finish: '2027-07-30',
          baseline_start: null,
          baseline_finish: null,
          variance_days: null,
          variance_reason: 'not_in_baseline',
        },
      ],
    };
    await page.route(SHARE_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...SHARE, show_phases: true, phases }),
      }),
    );
    await page.goto('/share/status-update/tok123');
    const section = page.getByTestId('share-phases');
    await expect(section.getByRole('listitem').first()).toContainText('+5d late');
    await expect(section.getByRole('listitem').last()).toContainText('Not in the commitment');
    await expect(section.getByTestId('share-phase-plan-bar')).toHaveCount(2);
    await expect(section.getByTestId('share-phase-plan-bar').first()).toBeVisible();
    await expect(section.getByTestId('share-phase-commitment-bar')).toHaveCount(1);
    await expectNoA11yViolationsBothThemes(page, testInfo);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(section.getByTestId('share-phase-plan-bar').first()).toBeVisible();
    await expect(section.getByRole('listitem').first()).toContainText('commitment');
  });

  test('a link that shows cost prints rounded project totals (#4810)', async ({
    page,
  }, testInfo) => {
    await setupCatchAll(page);
    const cost = {
      currency: 'USD',
      as_of: '2026-11-25T09:12:00Z',
      budget: '48500.25',
      actual_cost: '29000.00',
      p80_cost: '51000.00',
      p80_as_of: '2026-11-24T02:00:00Z',
    };
    await page.route(SHARE_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...SHARE, cost }),
      }),
    );
    await page.goto('/share/status-update/tok123');
    const section = page.getByTestId('share-cost');
    await expect(section).toContainText('$48,500.25');
    await expect(section).toContainText('About $29,000');
    await expect(section).toContainText('About $51,000');
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });

  test('phone: the narrative truncates and expands', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await setupCatchAll(page);
    await page.route(SHARE_URL, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SHARE) }),
    );
    await page.goto('/share/status-update/tok123');
    await expect(page.getByText('Vendor slipped the API drop.')).toBeVisible();
    // A dark-OS visitor with nothing stored gets the dark theme on the share page too.
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(page.getByText('Next call Friday.')).toHaveCount(0);
    await page.getByRole('button', { name: 'Read all 3 paragraphs' }).click();
    await expect(page.getByText('Next call Friday.')).toBeVisible();
  });

  test('an invalid, revoked or expired token shows the not-available page', async ({ page }) => {
    await setupCatchAll(page);
    await page.route(SHARE_URL, (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'This share link is not available.' }),
      }),
    );
    await page.goto('/share/status-update/nope');
    await expect(page.getByRole('heading', { name: 'This link isn’t available' })).toBeVisible();
    await expect(page.getByTestId('status-update-public-page')).toHaveCount(0);
  });
});
