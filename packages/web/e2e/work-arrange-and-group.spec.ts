/**
 * E2E for arranging pins and grouping the Work page in shell v2 (#2663, #3893, #558).
 *
 * The pins mock is stateful: it applies each reorder and serves the result, so "the order
 * survives a reload" is read back from the endpoint and not from the optimistic cache.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const id = (n: number) => `e2e0a77a-0000-4000-8000-00000000000${n}`;
const OPEN_PROGRAM = id(1);
const CLOSED_PROGRAM = id(2);
const ATLAS = id(3);
const HARBOR = id(4);
const SOLO = id(5);
const READ_ONLY = id(6);

const project = (over: { id: string; name: string } & Record<string, unknown>) => ({
  description: '',
  start_date: '2026-04-01',
  calendar: 'default',
  is_pinned: false,
  my_role: 100,
  lifecycle: 'active',
  ...over,
});

/** Harbor's program is not in `GET /programs/`: this person is on the project only. */
const PROJECTS = [
  project({
    id: ATLAS,
    name: 'Atlas Migration',
    program: OPEN_PROGRAM,
    program_name: 'Platform Modernization',
    can_open_program: true,
    is_pinned: true,
  }),
  project({
    id: HARBOR,
    name: 'Harbor Point',
    program: CLOSED_PROGRAM,
    program_name: 'Port Expansion',
    can_open_program: false,
  }),
  project({
    id: SOLO,
    name: 'Solo Cleanup',
    program: null,
    program_name: null,
    can_open_program: false,
    is_pinned: true,
  }),
  // Visible to the whole workspace; this person is not on it, so it opens but has no pin.
  project({
    id: READ_ONLY,
    name: 'Quarry Survey',
    program: null,
    program_name: null,
    can_open_program: false,
    my_role: null,
  }),
];

const PROGRAM = {
  id: OPEN_PROGRAM,
  server_version: 1,
  name: 'Platform Modernization',
  description: '',
  code: 'PLAT',
  methodology: 'HYBRID',
  health: 'AUTO',
  visibility: 'PRIVATE',
  lead: null,
  lead_detail: null,
  created_by: 1,
  created_at: '2026-01-01T00:00:00Z',
  my_role: 100,
};

/** One `GET /programs/health-summary/` row, in the shape the server sends. */
const programHealth = (over: Record<string, unknown>) => ({
  id: OPEN_PROGRAM,
  name: 'Platform Modernization',
  health_band: 'critical',
  band_basis: 'p80_vs_commitment',
  health_reason: null,
  health_as_of: '2026-12-27T09:00:00Z',
  derivation: {
    rule: 'worst',
    driver_project: null,
    driver_restricted: true,
    total: 2,
    computable: 1,
    reported: 0,
  },
  ...over,
});

const NOTHING_COMPUTABLE = programHealth({
  health_band: 'not_computable',
  health_reason: 'no_child_computable',
  health_as_of: null,
  derivation: {
    rule: 'worst',
    driver_project: null,
    driver_restricted: false,
    total: 1,
    computable: 0,
    reported: 0,
  },
});

const programHealthPage = (row: unknown) =>
  json({ count: 1, next: null, previous: null, results: [row] });

const pin = (over: Record<string, unknown>) => ({
  code: null,
  program_id: null,
  program_name: null,
  pinned_at: '2026-01-01T00:00:00Z',
  position: null as number | null,
  ...over,
});

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

interface ReorderBody {
  id: string;
  before_id?: string;
  after_id?: string;
}

async function setup(page: Page, { failReorder = false } = {}) {
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECTS, projectId: ATLAS });
  await page.route('**/api/v1/programs/', (route) =>
    route.fulfill(json({ count: 1, next: null, previous: null, results: [PROGRAM] })),
  );
  await page.route('**/api/v1/projects/health-summary/', (route) =>
    route.fulfill(
      json([
        {
          id: ATLAS,
          name: 'Atlas Migration',
          health_band: 'critical',
          health_band_source: 'derived',
          at_risk_count: 0,
          critical_count: 2,
        },
        {
          id: HARBOR,
          name: 'Harbor Point',
          health_band: 'on_track',
          health_band_source: 'derived',
          at_risk_count: 0,
          critical_count: 0,
        },
      ]),
    ),
  );

  await page.route('**/api/v1/programs/health-summary/', (route) =>
    route.fulfill(programHealthPage(programHealth({}))),
  );

  let pins = [
    pin({ kind: 'program', id: OPEN_PROGRAM, name: 'Platform Modernization', code: 'PLAT' }),
    pin({ kind: 'project', id: ATLAS, name: 'Atlas Migration' }),
    pin({ kind: 'project', id: SOLO, name: 'Solo Cleanup' }),
  ] as (ReturnType<typeof pin> & { id: string })[];
  await page.route('**/api/v1/me/pinned/', (route) => route.fulfill(json(pins)));
  await page.route('**/api/v1/me/pinned/reorder/', (route) => {
    if (failReorder) return route.fulfill(json({ detail: 'boom' }, 500));
    const body = route.request().postDataJSON() as ReorderBody;
    const moved = pins.find((p) => p.id === body.id)!;
    const rest = pins.filter((p) => p.id !== body.id);
    const at = body.before_id
      ? rest.findIndex((p) => p.id === body.before_id)
      : rest.findIndex((p) => p.id === body.after_id) + 1;
    pins = [...rest.slice(0, at), moved, ...rest.slice(at)].map((p, i) => ({
      ...p,
      position: i + 1,
    }));
    return route.fulfill(json(pins));
  });
}

const railPins = (page: Page) =>
  page
    .getByRole('navigation', { name: 'Pinned' })
    .getByRole('link')
    .filter({ hasNotText: 'Arrange' });
const pinnedSection = (page: Page) => page.getByRole('region', { name: 'Pinned' });

test.describe('arranging pins (#2663)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('by keyboard from the rail, announced, and still there after a reload', async ({
    page,
  }, testInfo) => {
    await setup(page);
    await page.goto('/me/work');
    await expect(railPins(page)).toHaveText([/Platform/, /Atlas/, /Solo/], { timeout: 10_000 });

    await page.getByRole('link', { name: 'Arrange pins' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/work\?arrange=pins$/);

    const up = pinnedSection(page).getByRole('button', { name: 'Move Solo Cleanup up' });
    await up.focus();
    await page.keyboard.press('Enter');
    await expect(pinnedSection(page).getByRole('status')).toHaveText(
      'Solo Cleanup moved to position 2 of 3.',
    );
    await expect(up).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(pinnedSection(page).getByRole('status')).toHaveText(
      'Solo Cleanup moved to position 1 of 3.',
    );
    await expect(up).toBeFocused();
    // The rail beside it follows, with the project now above the program.
    await expect(railPins(page)).toHaveText([/Solo/, /Platform/, /Atlas/]);
    await expectNoA11yViolations(page, testInfo);

    // Down is its own case: here the browser re-inserts the pressed button's own row,
    // where moving up re-inserts its neighbor's. Down to the last place and back.
    const down = pinnedSection(page).getByRole('button', { name: 'Move Solo Cleanup down' });
    await down.focus();
    for (const position of [2, 3]) {
      await page.keyboard.press('Enter');
      await expect(pinnedSection(page).getByRole('status')).toHaveText(
        `Solo Cleanup moved to position ${position} of 3.`,
      );
      await expect(railPins(page).nth(position - 1)).toHaveText(/Solo/);
      await expect(down).toBeFocused();
    }
    await expect(down).toHaveAttribute('aria-disabled', 'true');
    await up.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(railPins(page)).toHaveText([/Solo/, /Platform/, /Atlas/]);
    await expect(up).toBeFocused();

    await page.reload();
    await expect(railPins(page)).toHaveText([/Solo/, /Platform/, /Atlas/], { timeout: 10_000 });
    await expect(pinnedSection(page).getByRole('listitem')).toHaveText([
      /Solo/,
      /Platform/,
      /Atlas/,
    ]);
  });

  test('a refused move puts the order back and says so', async ({ page }) => {
    await setup(page, { failReorder: true });
    await page.goto('/work?arrange=pins');
    await pinnedSection(page).getByRole('button', { name: 'Move Atlas Migration up' }).click();
    await expect(page.getByText("Couldn't move Atlas Migration — try again.")).toBeVisible();
    await expect(pinnedSection(page).getByRole('listitem')).toHaveText([
      /Platform/,
      /Atlas/,
      /Solo/,
    ]);
  });
});

test.describe('arranging on a phone (#2663)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('works by touch, with 44px targets and no sideways scroll', async ({ page }) => {
    await setup(page);
    await page.goto('/work');
    await pinnedSection(page).getByRole('button', { name: 'Arrange pins' }).tap();
    const down = pinnedSection(page).getByRole('button', {
      name: 'Move Platform Modernization down',
    });
    const box = await down.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await down.tap();
    await expect(pinnedSection(page).getByRole('listitem')).toHaveText([
      /Atlas/,
      /Platform/,
      /Solo/,
    ]);
    await page.getByRole('combobox', { name: 'Group by' }).selectOption('status');
    await expect(page.getByRole('heading', { name: 'Critical', exact: true })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

test.describe('grouping the Work page (#3893)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('by status and by pinned, remembered across a reload', async ({ page }, testInfo) => {
    await setup(page);
    await page.goto('/work');
    const groupBy = page.getByRole('combobox', { name: 'Group by' });
    await expect(groupBy).toHaveValue('program', { timeout: 10_000 });

    await groupBy.selectOption('status');
    await expect(
      page.getByRole('region', { name: 'Critical', exact: true }).getByRole('link', {
        name: 'Atlas Migration',
      }),
    ).toBeVisible();
    await expect(page.getByRole('region', { name: 'On track', exact: true })).toContainText(
      'Harbor Point',
    );
    await expect(page.getByRole('region', { name: 'No status', exact: true })).toContainText(
      'Solo Cleanup',
    );
    await expect(page.getByRole('link', { name: 'Quarry Survey' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pin Quarry Survey' })).toHaveCount(0);
    await expectNoA11yViolations(page, testInfo);

    await groupBy.selectOption('pinned');
    const rest = page.getByRole('region', { name: 'Everything else · 2' });
    await expect(rest.getByRole('listitem')).toHaveText([/Harbor Point/, /Quarry Survey/]);
    await expect(rest.getByRole('button', { name: 'Pin Harbor Point' })).toBeAttached();

    await page.reload();
    await expect(groupBy).toHaveValue('pinned');
    await expect(rest).toBeVisible();
  });

  test('a failed status read is retryable, never "No status"', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/projects/health-summary/', (route) =>
      route.fulfill(json({ detail: 'boom' }, 500)),
    );
    await page.goto('/work');
    await page.getByRole('combobox', { name: 'Group by' }).selectOption('status');
    await expect(page.getByText("Couldn't load project status.")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: /No status/ })).toHaveCount(0);
  });
});

test.describe('a program the person cannot open (#558)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('is plain text in every grouping, and its project is still listed', async ({ page }) => {
    await setup(page);
    await page.goto('/work');
    const tree = page.getByRole('tree', { name: 'Programs' });
    await expect(tree.getByRole('treeitem', { name: 'Harbor Point' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(tree.getByRole('treeitem', { name: 'Port Expansion' })).not.toHaveAttribute(
      'href',
    );
    await expect(tree.getByRole('treeitem', { name: 'Platform Modernization' })).toHaveAttribute(
      'href',
      /\/programs\//,
    );

    await page.getByRole('combobox', { name: 'Group by' }).selectOption('status');
    await expect(page.getByText('Port Expansion')).toBeVisible();
    await expect(page.locator(`a[href*="${CLOSED_PROGRAM}"]`)).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: 'Program Platform Modernization' }),
    ).toHaveAttribute('href', `/programs/${OPEN_PROGRAM}/overview`);
  });
});

test.describe('health on the Work page (#5583)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const rows = (page: Page) => page.getByRole('tree', { name: 'Programs' }).getByRole('treeitem');

  test('each program and project shows its own band, and nothing is totaled', async ({
    page,
  }, testInfo) => {
    await setup(page);
    await page.goto('/work');
    await expect(rows(page).filter({ hasText: 'Platform Modernization' })).toContainText(
      'Critical',
      { timeout: 10_000 },
    );
    await expect(rows(page).filter({ hasText: 'Harbor Point' })).toContainText('On track');
    // No row came back for a program this person is not in, so it states no band.
    await expect(rows(page).filter({ hasText: 'Port Expansion' })).toHaveText('Port Expansion');
    await expectNoA11yViolations(page, testInfo);
  });

  test('a failed read is said and retried, and no program reads as healthy', async ({ page }) => {
    await setup(page);
    let fail = true;
    await page.route('**/api/v1/programs/health-summary/', (route) =>
      route.fulfill(fail ? json({ detail: 'boom' }, 500) : programHealthPage(programHealth({}))),
    );
    await page.goto('/work');
    await expect(page.getByText("Couldn't load the health badges.")).toBeVisible({
      timeout: 15_000,
    });
    const program = rows(page).filter({ hasText: 'Platform Modernization' });
    await expect(program).toHaveText('Platform Modernization');
    fail = false;
    await page.getByRole('button', { name: /retry|try again/i }).click();
    await expect(program).toContainText('Critical');
    await expect(page.getByText("Couldn't load the health badges.")).toHaveCount(0);
  });

  for (const width of [320, 390]) {
    test(`a program with no band says why, and fits ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await setup(page);
      await page.route('**/api/v1/programs/health-summary/', (route) =>
        route.fulfill(programHealthPage(NOTHING_COMPUTABLE)),
      );
      await page.goto('/work');
      const program = rows(page).filter({ hasText: 'Platform Modernization' });
      await expect(program).toContainText('Not computable', { timeout: 10_000 });
      const reason = program.getByText('No project has both a commitment and a forecast.');
      await expect(reason).toBeVisible();
      const [row, text] = [await program.boundingBox(), await reason.boundingBox()];
      expect(row!.height).toBeGreaterThanOrEqual(44);
      expect(text!.y + text!.height).toBeLessThanOrEqual(row!.y + row!.height);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        ),
      ).toBeLessThanOrEqual(0);
    });
  }
});
