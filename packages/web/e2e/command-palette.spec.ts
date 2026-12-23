import { test, expect, type Page } from './fixtures/coverage';
import {
  paletteSearch,
  setupAuth,
  setupApiMocks,
  setupCatchAll,
  type ProjectFixture,
} from './fixtures';

/**
 * E2E coverage for the ⌘K command palette (v2, #1166).
 *
 * Golden path: open via the keyboard shortcut and the visible trigger, fuzzy
 * filter to a project, and jump to it. Error/edge: a no-match query shows the
 * empty state, and Escape closes without navigating.
 *
 * All API calls are route-mocked; no server required.
 */

const PROJECTS: ProjectFixture[] = [
  { id: 'cmdk-proj-apollo', name: 'Apollo Redesign' },
  { id: 'cmdk-proj-borealis', name: 'Borealis Platform' },
];

async function setup(page: Page): Promise<void> {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECTS[0].id });
  // Land on a routed page inside the shell, where the palette is mounted.
  await page.goto('/me/work');
}

test.describe('command palette', () => {
  test('opens with the keyboard shortcut, filters, and jumps to a project', async ({ page }) => {
    await setup(page);

    // Wait for the shell to mount (so the global ⌘K listener is attached).
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    await paletteSearch(page).fill('borealis');
    // "borealis" now also matches the v2 Backlog/Board targets (issue 647); the
    // jump-to-overview option is the project row specifically (label + Project chip).
    await expect(
      dialog.getByRole('option', { name: 'Borealis Platform Project', exact: true }),
    ).toBeVisible();
    await expect(dialog.getByRole('option', { name: /Apollo Redesign/ })).toHaveCount(0);

    // The jump-to-project row is the first match → Enter navigates to its overview.
    await paletteSearch(page).press('Enter');
    await expect(page).toHaveURL(/\/projects\/cmdk-proj-borealis\/overview/);
  });

  test('opens from the visible trigger and shows the no-match empty state', async ({ page }) => {
    await setup(page);

    await page.getByRole('button', { name: /command palette/i }).click();
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    await paletteSearch(page).fill('zzzznotathing');
    await expect(dialog.getByText(/No matches/)).toBeVisible();
  });

  test('Escape closes the palette without navigating', async ({ page }) => {
    await setup(page);

    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();

    await paletteSearch(page).press('Escape');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);
    await expect(page).toHaveURL(/\/me\/work/);
  });

  // ---- v2 (issue 647) -----------------------------------------------------

  test('shows the off-project hint when opened away from a project', async ({ page }) => {
    await setup(page); // lands on /me/work — no project in context
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/Open a project for its sprint and labels/)).toBeVisible();
  });

  test('people tier: a typed query surfaces a person that deep-links to the pre-filtered catalog (#1940)', async ({
    page,
  }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECTS[0].id });
    // The palette people tier and the destination catalog both read /resources/?search=.
    await page.route('**/api/v1/resources/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 1,
          next: null,
          previous: null,
          results: [{ id: 'res-ann', name: 'Ann Rivera' }],
        }),
      }),
    );
    await page.goto('/me/work');
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();

    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    await paletteSearch(page).fill('ann');
    // The People group renders the server-searched resource.
    await expect(dialog.getByText('People')).toBeVisible();
    const person = dialog.getByRole('option', { name: /Ann Rivera/ });
    await expect(person).toBeVisible();

    // Selecting it deep-links to the org catalog pre-filtered to the name.
    await person.click();
    await expect(page).toHaveURL(/\/resources\?q=Ann/);
  });

  test('recent group: cold, surfaces recently-visited projects that jump to overview (#1557)', async ({
    page,
  }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECTS[0].id });
    // Seed the Recent strip — a plain array, newest-first, with program breadcrumb.
    await page.route('**/api/v1/me/recent-projects/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'cmdk-proj-borealis',
            name: 'Borealis Platform',
            program_id: 'prog-1',
            program_name: 'Platform',
            visited_at: '2026-05-03T12:00:00Z',
          },
        ]),
      }),
    );
    await page.goto('/me/work'); // off-project, so the palette opens cold
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();

    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    // Cold, the Recent group renders with its row (bare name + recency detail).
    await expect(dialog.getByText('Recent', { exact: true })).toBeVisible();
    const recentRow = dialog.getByRole('option', { name: /Borealis Platform.*Platform.*Project/ });
    await expect(recentRow).toBeVisible();

    // Selecting it navigates to the project overview.
    await recentRow.click();
    await expect(page).toHaveURL(/\/projects\/cmdk-proj-borealis\/overview/);
  });

  test('epic/story tier: a typed query surfaces breadcrumbed Epic ▸ Story results and navigates (#2103)', async ({
    page,
  }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECTS[0].id });
    // The palette epic/story tier reads /me/search/ — a paginated envelope.
    await page.route('**/api/v1/me/search/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 2,
          next: null,
          previous: null,
          results: [
            {
              id: 'epic-login',
              kind: 'task',
              type: 'epic',
              title: 'Login flow',
              program_id: 'prog-1',
              program_name: 'Platform',
              project_id: 'cmdk-proj-apollo',
              project_name: 'Apollo Redesign',
              parent_epic_id: null,
              parent_epic_name: null,
            },
            {
              id: 'story-login',
              kind: 'task',
              type: 'story',
              title: 'Login form validation',
              program_id: 'prog-1',
              program_name: 'Platform',
              project_id: 'cmdk-proj-apollo',
              project_name: 'Apollo Redesign',
              parent_epic_id: 'epic-login',
              parent_epic_name: 'Login flow',
            },
          ],
        }),
      }),
    );
    await page.goto('/me/work');
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();

    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    await paletteSearch(page).fill('login');

    // Both agile groups render with their breadcrumbed rows.
    await expect(dialog.getByText('Epics', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Stories', { exact: true })).toBeVisible();
    const epicRow = dialog.getByRole('option', { name: /Login flow.*Platform.*Apollo.*Epic/ });
    await expect(epicRow).toBeVisible();
    // The story breadcrumb names its parent epic — agile vocabulary, never a WBS code.
    await expect(
      dialog.getByRole('option', { name: /Login form validation.*Login flow.*Story/ }),
    ).toBeVisible();

    // Selecting the epic deep-links to the schedule with the task drawer opened.
    await epicRow.click();
    await expect(page).toHaveURL(/\/projects\/cmdk-proj-apollo\/schedule\?task=epic-login/);
  });

  // A waterfall project has no epics or stories at all, so the old epic,story default
  // returned ZERO results for a real task name — which reads as "the tool doesn't have
  // my data" rather than "you asked for the wrong type" (#2442, ADR-0662).
  test('waterfall tier: a task and a milestone get their own groups and navigate (#2442)', async ({
    page,
  }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECTS[0].id });

    let requestedType: string | null = null;
    await page.route('**/api/v1/me/search/**', (route) => {
      requestedType = new URL(route.request().url()).searchParams.get('type');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 2,
          next: null,
          previous: null,
          results: [
            {
              id: 'ms-q4',
              kind: 'task',
              type: 'milestone',
              title: 'Foundation sign-off',
              program_id: 'prog-1',
              program_name: 'Platform',
              project_id: 'cmdk-proj-apollo',
              project_name: 'Apollo Redesign',
              parent_epic_id: null,
              parent_epic_name: null,
            },
            {
              id: 'task-pour',
              kind: 'task',
              type: 'task',
              title: 'Foundation pour',
              program_id: 'prog-1',
              program_name: 'Platform',
              project_id: 'cmdk-proj-apollo',
              project_name: 'Apollo Redesign',
              parent_epic_id: null,
              parent_epic_name: null,
            },
          ],
        }),
      });
    });

    await page.goto('/me/work');
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();
    await paletteSearch(page).fill('foundation');

    // Both new groups render under scope-explicit headers. "Tasks in all projects" is
    // qualified so it cannot be confused with the project-scoped "Tasks" tier.
    await expect(dialog.getByText('Milestones', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Tasks in all projects', { exact: true })).toBeVisible();
    // Chips read from the type, not the old epic/story catch-all.
    const milestoneRow = dialog.getByRole('option', {
      name: /Foundation sign-off.*Platform.*Apollo.*Milestone/,
    });
    await expect(milestoneRow).toBeVisible();
    await expect(
      dialog.getByRole('option', { name: /Foundation pour.*Platform.*Apollo.*Task/ }),
    ).toBeVisible();

    // The client asked for the widened kind set — the actual #2442 defect.
    expect(requestedType).toBe('epic,story,task,milestone');

    await milestoneRow.click();
    await expect(page).toHaveURL(/\/projects\/cmdk-proj-apollo\/schedule\?task=ms-q4/);
  });

  test('jump-to-task opens the task drawer inline (no navigation)', async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: PROJECTS,
      projectId: PROJECTS[0].id,
      tasks: [
        {
          id: 'cmdk-task-1',
          name: 'Wire OAuth callback',
          status: 'IN_PROGRESS',
          wbs_path: '1',
          percent_complete: 0,
          duration: 1,
          is_milestone: false,
          is_summary: false,
          parent_id: null,
        },
      ],
    });
    // Land on a project route so task search is scoped to it.
    await page.goto(`/projects/${PROJECTS[0].id}/schedule`);
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();

    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    await paletteSearch(page).fill('oauth');
    const taskOption = dialog.getByRole('option', { name: /Open task: Wire OAuth callback/ });
    await expect(taskOption).toBeVisible();

    await paletteSearch(page).press('Enter');

    // The palette closes and the app-wide task drawer opens in place — the URL
    // stays on the schedule route (drawer, not navigation).
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Close task detail' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECTS[0].id}/schedule`));
  });

  test('a task both tiers match is listed once (#5363)', async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: PROJECTS,
      projectId: PROJECTS[0].id,
      tasks: [
        {
          id: 'cmdk-task-dup',
          name: 'Demo script',
          status: 'COMPLETE',
          wbs_path: '1',
          percent_complete: 100,
          duration: 1,
          is_milestone: false,
          is_summary: false,
          parent_id: null,
        },
      ],
    });
    await page.route('**/api/v1/me/search/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 1,
          next: null,
          previous: null,
          results: [
            {
              id: 'cmdk-task-dup',
              kind: 'task',
              type: 'story',
              title: 'Demo script',
              program_id: null,
              program_name: null,
              project_id: PROJECTS[0].id,
              project_name: PROJECTS[0].name,
              parent_epic_id: null,
              parent_epic_name: null,
            },
          ],
        }),
      }),
    );
    await page.goto(`/projects/${PROJECTS[0].id}/schedule`);
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });

    const searched = page.waitForResponse('**/api/v1/me/search/**');
    await paletteSearch(page).fill('demo script');
    await searched;

    await expect(dialog.getByRole('option', { name: /Open task: Demo script/ })).toBeVisible();
    await expect(dialog.getByRole('option', { name: /Demo script/ })).toHaveCount(1);
    await expect(dialog.getByText('Stories', { exact: true })).toHaveCount(0);
  });

  // ---- ranking + no-match fallback (#4504) --------------------------------

  const DEMO_PROJECTS: ProjectFixture[] = [
    { id: 'cmdk-proj-pc', name: 'Platform Core', methodology: 'HYBRID' },
    { id: 'cmdk-proj-wf', name: 'Harbor Waterfall', methodology: 'WATERFALL' },
  ];

  test('a project outranks a task that starts with its name; Enter opens the project (#4504)', async ({
    page,
  }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: DEMO_PROJECTS,
      projectId: DEMO_PROJECTS[0].id,
      tasks: [
        {
          id: 'cmdk-task-ga',
          name: 'Platform Core GA',
          status: 'IN_PROGRESS',
          wbs_path: '1',
          percent_complete: 0,
          duration: 1,
          is_milestone: false,
          is_summary: false,
          parent_id: null,
        },
      ],
    });
    await page.goto(`/projects/${DEMO_PROJECTS[0].id}/schedule`);
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    await paletteSearch(page).fill('Platform Core');
    const options = dialog.getByRole('option');
    // The task is still offered, but below the project.
    await expect(dialog.getByRole('option', { name: /Open task: Platform Core GA/ })).toBeVisible();
    await expect(options.first()).toHaveAccessibleName('Platform Core Project');

    await paletteSearch(page).press('Enter');
    await expect(page).toHaveURL(/\/projects\/cmdk-proj-pc\/overview/);
  });

  test('a view no match here lists the views other projects have (#4504)', async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, { projects: DEMO_PROJECTS, projectId: DEMO_PROJECTS[1].id });
    await page.goto(`/projects/${DEMO_PROJECTS[1].id}/schedule`);
    await expect(page.getByRole('button', { name: /command palette/i })).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    await paletteSearch(page).fill('Sprints');
    await expect(dialog.getByText(/No matches for “Sprints” here/)).toBeVisible();
    // Only the project whose methodology has Sprints is offered — not the waterfall one.
    const row = dialog.getByRole('option', { name: /Sprints — Platform Core/ });
    await expect(row).toBeVisible();
    await expect(dialog.getByRole('option', { name: /Harbor Waterfall/ })).toHaveCount(0);

    await paletteSearch(page).press('Enter');
    await expect(page).toHaveURL(/\/projects\/cmdk-proj-pc\/sprints/);
  });
});

test.describe('command palette — phone quick-find (#1592)', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  // The phone top-bar search icon lives in the v2 shell (the v1 phone bar has no spare width).
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    });
  });

  test('the top-bar search icon opens the palette by tap and jumps to a project', async ({
    page,
  }) => {
    await setup(page);

    const trigger = page
      .locator('header')
      .getByRole('button', { name: 'Search tasks, people, epics, projects and settings' });
    await expect(trigger).toBeVisible();
    const box = await trigger.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);

    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();
    await paletteSearch(page).fill('borealis');
    await dialog.getByRole('option', { name: 'Borealis Platform Project', exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/cmdk-proj-borealis\/overview/);
  });

  test('offline, the palette says it searches what is already on the device', async ({
    page,
    context,
  }) => {
    await setup(page);
    await context.setOffline(true);
    await page
      .locator('header')
      .getByRole('button', { name: 'Search tasks, people, epics, projects and settings' })
      .click();
    await expect(
      page
        .getByRole('dialog', { name: 'Command palette' })
        .getByText(/Offline — searching projects and tasks already loaded/),
    ).toBeVisible();
  });
});
