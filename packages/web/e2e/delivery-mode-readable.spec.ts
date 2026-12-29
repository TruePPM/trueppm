/**
 * A task's delivery mode can be read, and changed, where it is looked for (#3300): the
 * outline explains its blanks, the legend keys them, and the drawer has the field.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/coverage';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

const PROJECT_ID = 'e2e-mode-0000-0000-0000-000000003300';

const row = (id: string, wbs: string, name: string, mode: string, extra = {}) => ({
  id,
  wbs_path: wbs,
  name,
  early_start: '2026-04-05',
  early_finish: '2026-04-09',
  planned_start: '2026-04-05',
  duration: 5,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  status: 'NOT_STARTED',
  total_float: 2,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
  delivery_mode: mode,
  governance_class: 'gated',
  ...extra,
});

const TASKS = [
  row('b', '1', 'Build', 'waterfall', { is_summary: true }),
  row('b1', '1.1', 'Tenant portal', 'scrum', { parent_id: 'b' }),
  row('b2', '1.2', 'Elevator install', 'waterfall', { parent_id: 'b' }),
];

async function open(page: Page, { defaultMode = 'waterfall', role = 300, canEdit = true } = {}) {
  await page.addInitScript(() =>
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true })),
  );
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Meridian Tower',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
        default_delivery_mode: defaultMode,
      },
    ],
    projectId: PROJECT_ID,
    tasks: TASKS,
  });
  await page.route(/\/api\/v1\/projects\/[^/]*\/members\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ id: 'mem-1', role, role_label: 'Role' }]),
    }),
  );
  const store = await setupTaskStore(page, {
    tasks: TASKS.map((t) => ({ ...t, server_version: 1, can_edit: canEdit })),
    // The version is what tells the drawer to read the explanation again.
    applyPatch: (body, current) => ({
      ...current,
      ...body,
      server_version: Number(current.server_version) + 1,
    }),
  });
  await page.goto(`/projects/${PROJECT_ID}/schedule`);
  await expect(page.getByText('Elevator install').first()).toBeVisible();
  return store;
}

for (const width of [1440, 1280, 390]) {
  test(`names the default mode in the foot line and the legend at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    // With the rail open, below about 1810px the Mode column is off by default (#4503);
    // this is about the column's words, so the reader has turned it on.
    await page.addInitScript(() =>
      localStorage.setItem('trueppm.schedule.columnVisibility.v1', '{"mode":true}'),
    );
    await open(page, { defaultMode: 'scrum' });
    await expect(page.getByTestId('mode-foot-line')).toHaveText(
      "A blank Mode cell means Scrum, this project's default.",
    );
    const legend = page.getByRole('list', { name: 'Schedule legend' });
    await expect(legend.getByText('Blank = Scrum')).toBeVisible();
    // The silent mode follows the project: here Scrum is blank and Waterfall is not.
    const chips = page.getByTestId('mode-chip');
    await expect(chips.filter({ hasText: 'Waterfall' })).toHaveCount(1);
    await expect(chips.filter({ hasText: 'Scrum' })).toHaveCount(0);
    // Nothing runs off the screen.
    const box = (await legend.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  });
}

async function openTask(page: Page, name: string) {
  const row = page.getByRole('row').filter({ hasText: name });
  await row.hover();
  await row.getByRole('button', { name: /properties/i }).click();
}

test('a Project Manager reads and changes the mode in the drawer', async ({ page }) => {
  const store = await open(page);
  await openTask(page, 'Elevator install');
  const drawer = page.getByRole('dialog', { name: /Elevator install/ });
  const mode = drawer.getByRole('combobox', { name: 'Delivery mode' });
  await expect(mode).toHaveValue('waterfall');
  await expect(drawer.getByText('· project default')).toBeVisible();
  await mode.scrollIntoViewIfNeeded();
  await mode.selectOption({ label: 'Scrum' });
  await expect
    .poll(() => store.patches)
    .toContainEqual(expect.objectContaining({ delivery_mode: 'scrum' }));
  await expect(mode).toHaveValue('scrum');
  await expect(drawer.getByText('Burndown of points')).toBeVisible();
  await expect(drawer.getByText('· project default')).toHaveCount(0);
});

test('the classify popover opens on what is true now, then previews a choice', async ({ page }) => {
  await open(page);
  await page.getByRole('row').filter({ hasText: 'Build' }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Classification/ }).click();
  const popover = page.getByTestId('classification-popover');
  await expect(popover).toContainText('This row: Waterfall · Governance: Gated');
  await expect(popover).toContainText('Its 2 tasks: 1 Waterfall · 1 Scrum');
  await popover.getByRole('radio', { name: 'Set all to Scrum changes 2' }).check();
  await expect(popover.getByTestId('classification-preview')).toContainText(
    'Build would roll up as: Burndown of points.',
  );
  const box = (await popover.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
});

test('a Member finds the mode in a collapsed group, as text', async ({ page }) => {
  await open(page, { role: 100, canEdit: false });
  await openTask(page, 'Elevator install');
  const drawer = page.getByRole('dialog', { name: /Elevator install/ });
  const group = drawer.getByRole('button', { name: /^Planning details/ });
  await expect(group).toHaveText(/Planning details· Waterfall · Gated/);
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await group.click();
  await expect(drawer.getByTestId('planning-details')).toContainText('Waterfall · project default');
  await expect(drawer.getByTestId('planning-details')).toContainText('Gated');
  await expect(drawer.getByRole('combobox', { name: 'Delivery mode' })).toHaveCount(0);
});

test('a Scheduler is offered no mode or governance field to change', async ({ page }) => {
  // The server answers a Scheduler with can_edit false and refuses the write.
  await open(page, { role: 200, canEdit: false });
  await openTask(page, 'Elevator install');
  const drawer = page.getByRole('dialog', { name: /Elevator install/ });
  await expect(drawer.getByRole('button', { name: /^Planning details/ })).toBeVisible();
  await expect(drawer.getByRole('combobox', { name: 'Delivery mode' })).toHaveCount(0);
  await expect(drawer.getByRole('combobox', { name: 'Governance' })).toHaveCount(0);
});
