import { readFileSync } from 'node:fs';
import { test, expect, type Page } from './fixtures/coverage';
import { mockAssignmentCheck, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { paletteDialog, paletteSearch } from './fixtures/command-palette';
import {
  Walk,
  expectNamesReadable,
  expectOverlaysInViewport,
  visibleChars,
  MIN_VISIBLE_CHARS,
} from './fixtures/flow-walk';
import { E2E_ME_RESOURCE } from './fixtures/task-match';
import { setupTaskStore, type TaskStoreHandle } from './fixtures/task-store';

/**
 * Flow walk (#5365): what everyday PM tasks cost on shell v2, plus two layout
 * checks on the views they visit. Task names, statuses and tree come from the
 * Atlas sample seed (Platform Core).
 */

interface SeedTask {
  wbs: string;
  name: string;
  status?: string;
  is_milestone?: boolean;
}
const seed = JSON.parse(
  readFileSync(
    new URL(
      '../../api/src/trueppm_api/apps/projects/fixtures/seeds/atlas-platform-launch.json',
      import.meta.url,
    ),
    'utf-8',
  ),
) as { projects: { tasks: (Omit<SeedTask, 'wbs'> & { wbs_path: string })[] }[] };

const PID = 'e2e-flow-00000000-0000-0000-0000-000000005365';
const BASE = `/projects/${PID}`;
const ME = { resource_id: E2E_ME_RESOURCE, resource_name: 'Alex Rivera', units: '1.00' };
const PRIYA = {
  resource_id: '77777777-7777-4777-8777-777777777777',
  resource_name: 'Priya Nair',
  units: '1.00',
};

// Two phases are enough to fill a screen and keep every asserted row rendered.
const picked = seed.projects[0].tasks.filter((t) => /^[45](\.|$)/.test(t.wbs_path));
const idOf = (wbs: string) => `a-${wbs.replace(/\./g, '-')}`;
const DUNNING = 'Dunning flow'; // in REVIEW
const TAX = 'Tax engine'; // NOT_STARTED
const DIGEST = 'Digest scheduler';
const OWNERS: Record<string, unknown[]> = { [TAX]: [PRIYA], [DUNNING]: [ME], [DIGEST]: [ME] };
const TASKS = picked.map((t) => {
  const summary = picked.some((c) => c.wbs_path.startsWith(`${t.wbs_path}.`));
  return {
    id: idOf(t.wbs_path),
    wbs_path: t.wbs_path,
    name: t.name,
    parent_id: t.wbs_path.includes('.') ? idOf(t.wbs_path.split('.')[0]) : null,
    status: t.status ?? 'NOT_STARTED',
    early_start: '2026-04-06',
    // One overdue row and one blocked row, so "needs attention" has something to say.
    early_finish: t.name === DIGEST ? '2026-04-10' : '2099-04-10',
    planned_start: '2026-04-06',
    duration: 5,
    percent_complete: t.status === 'COMPLETE' ? 100 : 0,
    is_critical: t.name === TAX,
    is_milestone: Boolean(t.is_milestone),
    is_summary: summary,
    total_float: null,
    predecessor_count: 0,
    is_blocked: t.name === TAX,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    sprint: null,
    notes: '',
    assignments: OWNERS[t.name] ?? [],
  };
});
const LEAVES = TASKS.filter((t) => !t.is_summary).map((t) => t.name);
const TAX_ID = TASKS.find((t) => t.name === TAX)!.id;

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const paged = (results: unknown[]) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});

const PEOPLE = [ME, PRIYA].map((p) => ({
  id: p.resource_id,
  name: p.resource_name,
  email: '',
  job_role: '',
  max_units: '1.00',
  calendar: null,
  skills: [],
  skill_fit: 'missing',
  missing_skills: [],
}));

/** Assignment routes that write into the task row, as the server's one table does. */
async function setupAssignments(page: Page, store: TaskStoreHandle) {
  const list = TASKS.flatMap((t) =>
    (t.assignments as (typeof ME)[]).map((a) => ({
      id: `tr-${t.id}-${a.resource_id}`,
      task: t.id,
      resource: a.resource_id,
      resource_name: a.resource_name,
      units: a.units,
    })),
  );
  const sync = (task: string) =>
    store.updateRow(task, (row) => ({
      ...row,
      assignments: list
        .filter((a) => a.task === task)
        .map((a) => ({ resource_id: a.resource, resource_name: a.resource_name, units: a.units })),
    }));
  await page.route('**/api/v1/task-resources/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as { task: string; resource: string };
      const person = PEOPLE.find((p) => p.id === body.resource)!;
      const created = {
        id: `tr-${body.task}-${person.id}`,
        task: body.task,
        resource: person.id,
        resource_name: person.name,
        units: '1.00',
      };
      list.push(created);
      sync(body.task);
      return route.fulfill(json({ ...created, warnings: [] }, 201));
    }
    if (request.method() === 'PATCH') {
      const id = url.pathname.split('/').filter(Boolean).pop();
      const body = request.postDataJSON() as { resource?: string };
      const row = list.find((a) => a.id === id)!;
      const person = PEOPLE.find((p) => p.id === body.resource);
      if (person) Object.assign(row, { resource: person.id, resource_name: person.name });
      sync(row.task);
      return route.fulfill(json(row));
    }
    if (request.method() === 'DELETE') {
      const id = url.pathname.split('/').filter(Boolean).pop();
      const [gone] = list.splice(
        list.findIndex((a) => a.id === id),
        1,
      );
      sync(gone.task);
      return route.fulfill({ status: 204, body: '' });
    }
    const task = url.searchParams.get('task');
    return route.fulfill(json(paged(task ? list.filter((a) => a.task === task) : list)));
  });
}

async function open(page: Page, path: string) {
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PID,
        name: 'Platform Core',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PID,
    tasks: TASKS,
    statusSummary: { task_count: TASKS.length, health_band: 'at_risk', blocked_count: 1 },
    overview: { tasks_late_count: 1 },
  });
  await page.route('**/api/v1/programs/', (route) => route.fulfill(json(paged([]))));
  await page.route('**/api/v1/resources/**', (route) => route.fulfill(json(paged(PEOPLE))));
  await page.route('**/api/v1/projects/*/members/**', (route) => {
    const self = { id: 'mem-self', role: 300, role_label: 'Project Manager' };
    return route.fulfill(
      json(route.request().url().includes('self=true') ? [self] : paged([self])),
    );
  });
  const store = await setupTaskStore(page, { tasks: TASKS });
  await setupAssignments(page, store);
  await mockAssignmentCheck(page);
  await page.goto(`${BASE}${path}`);
  return store;
}

const card = (page: Page, name: string) =>
  page.locator('[data-board2-card]').filter({ hasText: name });
const layout = (page: Page, name: string) =>
  page.getByRole('link', { name, exact: true }).or(page.getByRole('tab', { name, exact: true }));
const rowOf = (page: Page, name: string) =>
  page.getByRole('treegrid').getByRole('row').filter({ hasText: name });

for (const size of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
]) {
  test.describe(`flow walk at ${size.width}x${size.height}`, () => {
    test.use({ viewport: size });

    test('see what needs attention: health, overdue and blocked in 1 navigation', async ({
      page,
    }) => {
      await open(page, '/overview');
      const main = page.getByRole('main');
      await expect(page.getByTestId('overview2')).toBeVisible();
      await expect(page.getByText('At risk').first()).toBeVisible();
      const counts = main.getByRole('list', { name: 'Needs attention' });
      await expect(counts.getByText('1 overdue task')).toBeInViewport();
      await expect(counts.getByText('1 blocked task')).toBeInViewport();
    });

    test('find a task by name with ⌘K and open it: 2 interactions, one result row', async ({
      page,
    }) => {
      await open(page, '/board');
      await expect(card(page, TAX)).toBeVisible();
      const walk = new Walk(page, 'find a task with ⌘K');
      await walk.press('ControlOrMeta+k');
      const dialog = paletteDialog(page);
      const search = paletteSearch(page, dialog);
      await expect(search).toBeVisible();
      await search.fill(TAX);
      const result = dialog.getByRole('option').filter({ hasText: TAX });
      await expect(result).toHaveCount(1);
      await expectOverlaysInViewport(page);
      await walk.click(result);
      await expect(page.getByRole('dialog', { name: new RegExp(TAX) })).toBeVisible();
      await expectOverlaysInViewport(page);
      walk.expectWithin(2);
    });

    test('reassign a task: 2 interactions, same owner in drawer, Schedule and Board', async ({
      page,
    }) => {
      const store = await open(page, '/board');
      await card(page, TAX).click();
      const drawer = page.getByRole('dialog', { name: new RegExp(TAX) });
      const assignees = drawer.getByRole('region', { name: 'Assignees' });
      await expect(assignees.getByText(PRIYA.resource_name)).toBeVisible();

      // Counted from the open drawer.
      const walk = new Walk(page, 'reassign a task');
      await walk.click(assignees.getByRole('button', { name: `Replace ${PRIYA.resource_name}` }));
      await walk.click(drawer.getByRole('option', { name: ME.resource_name }));
      await expect(assignees.getByText(ME.resource_name, { exact: true })).toBeVisible();
      await expect(assignees.getByText(PRIYA.resource_name, { exact: true })).toHaveCount(0);
      await expect.poll(() => store.rows().find((r) => r.id === TAX_ID)?.assignments).toEqual([ME]);

      const owner = drawer
        .getByRole('group', { name: 'Task summary' })
        .getByRole('group', { name: 'Owner' });
      await expect(owner).toContainText(ME.resource_name);
      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();
      await expect(card(page, TAX)).toContainText(ME.resource_name);
      await page.goto(`${BASE}/schedule`);
      await expect(rowOf(page, TAX)).toContainText(/AR|Alex/);
      await expect(rowOf(page, TAX)).not.toContainText(/PN|Priya/);

      walk.expectWithin(2);
    });

    test('filter the Board by Me: at most 2 interactions', async ({ page }) => {
      await open(page, '/board');
      await expect(card(page, TAX)).toBeVisible();
      const walk = new Walk(page, 'filter the Board by Me');
      await walk.press('m');
      await expect(card(page, DUNNING)).toBeVisible();
      await expect(card(page, TAX)).toHaveCount(0);
      walk.expectWithin(2);
    });

    test('filter the Board by a named person: at most 2 interactions', async ({ page }) => {
      await open(page, '/board');
      await expect(card(page, DUNNING)).toBeVisible();
      const walk = new Walk(page, 'filter the Board by a named person');
      await walk.click(page.getByRole('button', { name: 'Filter', exact: true }));
      const panel = page.getByRole('dialog', { name: /^Filters/ });
      await expectOverlaysInViewport(page);
      await walk.click(panel.getByRole('checkbox', { name: new RegExp(PRIYA.resource_name) }));
      await expect(card(page, TAX)).toBeVisible();
      await expect(card(page, DUNNING)).toHaveCount(0);
      walk.expectWithin(2);
    });

    test('the filter survives Board → Schedule → Grid', async ({ page }) => {
      await open(page, '/board?owner=me');
      await expect(card(page, DUNNING)).toBeVisible();
      const filtered = async () => {
        await expect(page).toHaveURL(/[?&]owner=me\b/);
        await expect(page.getByRole('button', { name: 'Filter, 1 active' })).toBeVisible();
      };
      await page.getByRole('link', { name: 'Plan', exact: true }).first().click();
      await layout(page, 'Schedule').first().click();
      await expect(page).toHaveURL(/\/schedule\?/);
      await filtered();
      await expect(rowOf(page, TAX)).toHaveAttribute('aria-description', "doesn't match filter");
      await layout(page, 'Grid').first().click();
      await expect(page).toHaveURL(/\/grid\?/);
      await filtered();
      await expect(page.getByText(DUNNING)).toBeVisible();
      await expect(page.getByText(TAX)).toBeHidden();
    });

    test('move a card to the next column: at most 3 interactions', async ({ page }) => {
      const store = await open(page, '/board');
      await card(page, TAX).focus();
      const walk = new Walk(page, 'move a card');
      await walk.press('Space');
      await walk.press('ArrowRight');
      await walk.press('Space');
      await expect
        .poll(() => store.rows().find((r) => r.id === TAX_ID)?.status)
        .toBe('IN_PROGRESS');
      walk.expectWithin(3);
    });

    for (const view of ['board', 'schedule', 'grid'] as const) {
      test(`the Filter panel on the ${view} stays inside the viewport`, async ({ page }) => {
        await open(page, `/${view}`);
        await page.getByRole('button', { name: 'Filter', exact: true }).click();
        await expectOverlaysInViewport(page);
      });
    }

    test('the Board options menu stays inside the viewport', async ({ page }) => {
      await open(page, '/board');
      await page.getByRole('button', { name: /^More board options/ }).click();
      await expectOverlaysInViewport(page);
    });
  });
}

test.describe('flow walk: names at 1440', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  for (const view of ['schedule', 'grid'] as const) {
    test(`task names on the ${view} show at least ~20 characters`, async ({ page }) => {
      await open(page, `/${view}`);
      await expectNamesReadable(
        page.getByRole('treegrid'),
        LEAVES.slice(0, 10) /* phase 4: rendered without scrolling */,
      );
    });
  }
});

// Negative controls: each check must fail on a page that breaks its budget.
test.describe('flow walk: the checks can fail', () => {
  test('an over-budget walk fails with the task name and the count', async ({ page }) => {
    await page.setContent('<button>Go</button>');
    const walk = new Walk(page, 'demo task');
    await walk.click(page.getByRole('button'));
    await walk.press('Enter');
    await walk.press('Enter');
    expect(() => walk.expectWithin(2)).toThrow(/"demo task" took 3 interactions; the budget is 2/);
  });

  test('an overlay past the edge fails the viewport check', async ({ page }) => {
    await page.setContent(
      '<div role="menu" aria-label="Off" style="position:fixed;left:-220px;top:10px;width:200px;height:50px">x</div>',
    );
    await expect(expectOverlaysInViewport(page)).rejects.toThrow(/outside the viewport/);
  });

  test('a squeezed name fails the truncation check', async ({ page }) => {
    await page.setContent(
      '<div style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Usage-based invoicing version two</div>',
    );
    expect(await visibleChars(page.locator('div'))).toBeLessThan(MIN_VISIBLE_CHARS);
  });
});
