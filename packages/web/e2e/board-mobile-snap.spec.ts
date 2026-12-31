/**
 * Mobile board snap-scroll + dot-strip E2E (issue #853, v3 design case 8).
 *
 * On a phone the phase × status grid can't show four columns, so each status
 * column becomes a full-width snap-scroll page with a dot-strip nav above. This
 * spec runs at a phone viewport (375×812) — the desktop layout (and every other
 * board spec, which run at the default Desktop Chrome viewport) is unaffected
 * because the reflow is gated behind `isMobile` (matchMedia `max-width: 767px`).
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { pinShellV1 } from './fixtures/shell-pin';

// The v1 phone snap scroll. v2's status tabs: board-v2.spec.ts.
test.beforeEach(async ({ page }) => {
  await pinShellV1(page);
});

const FIXTURE_PROJECT_ID = 'e2e-mboard-0000-0000-0000-000000000010';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Mobile Board Project',
    description: '',
    start_date: '2026-01-01',
    calendar: 'default',
  },
];

// One summary phase + leaf cards spread across the status axis so each column
// has a non-zero count for the strip, plus one COMPLETE (Done) card.
const FIXTURE_TASKS = [
  {
    id: 'mb1',
    wbs_path: '1',
    name: 'Build Phase',
    early_start: '2026-01-05',
    early_finish: '2026-02-14',
    duration: 30,
    percent_complete: 40,
    is_critical: false,
    is_milestone: false,
    is_summary: true,
    parent_id: null,
    status: 'IN_PROGRESS',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'mb2',
    wbs_path: '1.1',
    name: 'Spec the API',
    early_start: '2026-01-05',
    early_finish: '2026-01-16',
    planned_start: '2026-01-05',
    duration: 10,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: 'mb1',
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'mb3',
    wbs_path: '1.2',
    name: 'Wire the endpoint',
    early_start: '2026-01-19',
    early_finish: '2026-01-30',
    planned_start: '2026-01-19',
    duration: 10,
    percent_complete: 55,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: 'mb1',
    status: 'IN_PROGRESS',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'mb4',
    wbs_path: '1.3',
    name: 'Review the PR',
    early_start: '2026-02-01',
    early_finish: '2026-02-05',
    planned_start: '2026-02-01',
    duration: 5,
    percent_complete: 90,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: 'mb1',
    status: 'REVIEW',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'mb5',
    wbs_path: '1.4',
    name: 'Ship it',
    early_start: '2026-01-05',
    early_finish: '2026-01-20',
    planned_start: '2026-01-05',
    duration: 12,
    percent_complete: 100,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: 'mb1',
    status: 'COMPLETE',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

async function setup(page: import('@playwright/test').Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: FIXTURE_PROJECTS,
    projectId: FIXTURE_PROJECT_ID,
    tasks: FIXTURE_TASKS,
    statusSummary: { task_count: 4 },
  });
}

test.describe('Board mobile snap-scroll', () => {
  test.beforeEach(async ({ page }) => {
    // Phone viewport — trips the board's `isMobile` matchMedia gate.
    await page.setViewportSize({ width: 375, height: 812 });
    // Since issue 605 a phone with no explicit layout preference auto-defaults
    // to the Queue layout; the snap board only renders under an explicit rail /
    // drawer choice. Seed an explicit rail pref so this spec exercises the snap
    // board (the auto-Queue path is covered by board-mobile-fab.spec.ts).
    await page.addInitScript(() => {
      localStorage.setItem(
        'trueppm.board.toolbarPrefs.v1',
        JSON.stringify({ layout: 'rail', backlogDensity: 'comfortable' }),
      );
    });
    await setup(page);
    await page.goto(`${BASE_URL}/board`);
  });

  test('renders the dot-strip with first-word column names and counts', async ({ page }) => {
    const strip = page.getByTestId('mobile-column-strip');
    await expect(strip).toBeVisible({ timeout: 10_000 });

    // One labelled segment per visible status column (To Do / In Progress /
    // Review / Done — BACKLOG is in the band, not the column set).
    await expect(strip.getByRole('button', { name: 'To Do, 1 task' })).toBeVisible();
    await expect(strip.getByRole('button', { name: 'In Progress, 1 task' })).toBeVisible();
    await expect(strip.getByRole('button', { name: 'Review, 1 task' })).toBeVisible();
    await expect(strip.getByRole('button', { name: 'Done, 1 task' })).toBeVisible();
  });

  test('columns are full-width snap pages', async ({ page }) => {
    const scroller = page.getByTestId('mobile-board-scroller');
    await expect(scroller).toBeVisible({ timeout: 10_000 });

    // Native CSS snap on the scroller; each column page is snap-aligned.
    await expect(scroller).toHaveCSS('scroll-snap-type', 'x mandatory');
    const firstColumn = scroller.locator('[data-mobile-column="true"]').first();
    await expect(firstColumn).toHaveCSS('scroll-snap-align', 'start');

    // Four status columns rendered as pages.
    await expect(scroller.locator('[data-mobile-column="true"]')).toHaveCount(4);
  });

  test('tapping a strip segment jumps to that column', async ({ page }) => {
    const strip = page.getByTestId('mobile-column-strip');
    await expect(strip).toBeVisible({ timeout: 10_000 });

    const doneSegment = strip.getByRole('button', { name: 'Done, 1 task' });
    await doneSegment.click();

    // After the jump, the Done column page is scrolled into view — its
    // COMPLETE card ("Ship it") is the one on screen.
    const doneColumn = page.locator('[data-mobile-column="true"][data-status="COMPLETE"]');
    await expect(doneColumn.getByText('Ship it')).toBeInViewport({ timeout: 5_000 });
    // And the strip marks Done active (aria-current is the non-color signal).
    await expect(doneSegment).toHaveAttribute('aria-current', 'true');
  });

  test('card anatomy carries over — a card opens its popover on tap', async ({ page }) => {
    const inProgColumn = page.locator('[data-mobile-column="true"][data-status="IN_PROGRESS"]');
    await expect(inProgColumn.getByText('Wire the endpoint')).toBeVisible({ timeout: 10_000 });
    await inProgColumn.getByText('Wire the endpoint').click();
    // The card-click popover (issue #304) is reused unchanged on mobile.
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 5_000 });
  });
});

test.describe('Board mobile snap-scroll — last card clears the FAB (#4243)', () => {
  test.beforeEach(async ({ page }) => {
    // Phone viewport — trips the board's `isMobile` matchMedia gate.
    await page.setViewportSize({ width: 375, height: 812 });
    // Explicit rail pref so this renders the snap board, not the auto-Queue default.
    await page.addInitScript(() => {
      localStorage.setItem(
        'trueppm.board.toolbarPrefs.v1',
        JSON.stringify({ layout: 'rail', backlogDensity: 'comfortable' }),
      );
    });
  });

  test('the last card in a column scrolls clear of the Add task button', async ({ page }) => {
    // Enough cards in one column that its list is taller than the phone, so the
    // last card really does end under the FAB unless the column reserves room
    // for it — the same class of overlap QueueLayout's scroller had before #4238
    // (each status column here is its own vertical scroller, same fixed FAB).
    const filler = Array.from({ length: 20 }, (_, i) => ({
      id: `mbf${i}`,
      wbs_path: `2.${i + 1}`,
      name: `Filler card ${i + 1}`,
      early_start: '2026-01-05',
      early_finish: '2026-01-16',
      duration: 10,
      percent_complete: 0,
      is_critical: false,
      is_milestone: false,
      is_summary: false,
      parent_id: null,
      status: 'NOT_STARTED',
      total_float: null,
      predecessor_count: 0,
      is_blocked: false,
      linked_risks_count: 0,
      linked_risks_max_severity: null,
    }));
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: [...FIXTURE_TASKS, ...filler],
      statusSummary: { task_count: 4 + filler.length },
    });
    await page.goto(`${BASE_URL}/board`);

    const fab = page.getByRole('button', { name: 'Add task', exact: true });
    await expect(fab).toBeVisible({ timeout: 10_000 });

    // NOT_STARTED ("To Do") is the first column and snapped into view on load.
    const column = page.locator('[data-mobile-column="true"][data-status="NOT_STARTED"]');
    await expect(column).toBeVisible();
    await column.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));

    // The column's children are the header row followed by one wrapper div per
    // card, so the last direct child (with 21 NOT_STARTED cards here) is always
    // the last card once the column is non-empty.
    const lastCard = column.locator(':scope > div').last();
    const cardBox = await lastCard.boundingBox();
    const fabBox = await fab.boundingBox();
    expect(cardBox && fabBox && cardBox.y + cardBox.height <= fabBox.y).toBe(true);
  });
});

test.describe('Board mobile — hidden backlog is explained (#4305)', () => {
  const BACKLOG_TASK = {
    id: 'mbb1',
    wbs_path: '2',
    name: 'Parked idea',
    early_start: '2026-01-05',
    early_finish: '2026-01-16',
    duration: 10,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'BACKLOG',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  };

  async function open(page: import('@playwright/test').Page, tasks: unknown[]) {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.addInitScript(() => {
      localStorage.setItem(
        'trueppm.board.toolbarPrefs.v1',
        JSON.stringify({ layout: 'rail', backlogDensity: 'comfortable' }),
      );
    });
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: tasks as never,
      statusSummary: { task_count: tasks.length },
    });
    await page.goto(`${BASE_URL}/board`);
  }

  test('an explicit Rail on a phone says the backlog is hidden and one tap reveals it', async ({
    page,
  }) => {
    await open(page, [...FIXTURE_TASKS, BACKLOG_TASK]);
    const notice = page.getByTestId('mobile-backlog-notice');
    await expect(notice).toBeVisible({ timeout: 10_000 });
    await expect(notice).toContainText('Inbox hidden on phone (1 idea)');
    await notice.getByRole('button', { name: 'Switch to Queue' }).click();
    await expect(page.getByText('Parked idea')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId('mobile-backlog-notice')).toHaveCount(0);
    // A per-visit override: the stored Rail (the desktop choice) is untouched.
    const stored = await page.evaluate(() => localStorage.getItem('trueppm.board.toolbarPrefs.v1'));
    expect(JSON.parse(stored ?? '{}')).toMatchObject({ layout: 'rail' });
  });

  test('no notice when there is no backlog to hide', async ({ page }) => {
    await open(page, FIXTURE_TASKS);
    await expect(page.getByTestId('mobile-column-strip')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('mobile-backlog-notice')).toHaveCount(0);
  });
});

test.describe('Board mobile — large column is windowed (#1538, #2340)', () => {
  test('a 120-card status column mounts 50 cards and reveals more in steps', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.addInitScript(() => {
      localStorage.setItem(
        'trueppm.board.toolbarPrefs.v1',
        JSON.stringify({ layout: 'rail', backlogDensity: 'comfortable' }),
      );
    });
    const big = [
      FIXTURE_TASKS[0],
      ...Array.from({ length: 120 }, (_, i) => ({
        ...FIXTURE_TASKS[1],
        id: `mbig${i}`,
        wbs_path: `1.${i + 10}`,
        name: `Mobile Big ${i + 1}`,
      })),
    ];
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: big,
      statusSummary: { task_count: 120 },
    });
    await page.goto(`${BASE_URL}/board`);
    const col = page.locator('[data-mobile-column="true"][data-status="NOT_STARTED"]');
    await expect(col.getByRole('button', { name: /% complete/i })).toHaveCount(50, {
      timeout: 10_000,
    });
    await col.getByTestId('mobile-column-more').click();
    await expect(col.getByRole('button', { name: /% complete/i })).toHaveCount(100);
  });
});
