/**
 * A cold `/schedule?task=<id>` deep link over the slim Schedule bootstrap (#3382).
 *
 * The bootstrap paints the Schedule before the full task list answers, and the
 * deep-link consume selects the task as soon as the tree is non-empty — which the
 * slim paint satisfies. The drawer must NOT open on that row: it seeds its
 * Description draft once per task identity and a slim row carries no `notes`, so a
 * slim seed showed an empty Description for the session and let a save write ''
 * over the stored notes. The slim route answers at once here and the full list is
 * held back ~1.5 s; every PATCH is recorded, so an untouched blur that writes
 * anything fails the spec. No write is expected, so the stateless list mock is the
 * correct oracle (a stateful store would only matter if a PATCH were legitimate).
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-slimdl-0000-0000-0000-000000003382';
const TASK_ID = 'slim1';
const NOTES = 'Pour footings before the frost';

const FIXTURE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Slim Deep Link Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const FULL_TASK = {
  id: TASK_ID,
  wbs_path: '1',
  name: 'Foundation',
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
  total_float: null,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
  notes: NOTES,
  can_edit: true,
};

function slimRow() {
  return {
    id: TASK_ID,
    short_id: '00000001',
    short_id_display: 'T-1',
    name: 'Foundation',
    wbs_path: '1',
    status: 'NOT_STARTED',
    status_source: 'committed',
    board_lane: '',
    structure_role: 'work',
    own_status: null,
    own_estimate: null,
    auto_container: false,
    is_milestone: false,
    milestone_at_day_end: false,
    is_subtask: false,
    is_summary: false,
    is_phase: false,
    parent_id: null,
    duration: 5,
    remaining_duration: 5,
    percent_complete: 0,
    planned_start: '2026-04-05',
    deadline: null,
    early_start: '2026-04-05',
    early_finish: '2026-04-09',
    scheduled_start: '2026-04-05',
    late_finish: '2026-04-09',
    total_float: 0,
    free_float: 0,
    is_critical: false,
    actual_start: null,
    actual_finish: null,
    optimistic_duration: null,
    most_likely_duration: null,
    pessimistic_duration: null,
    estimate_status: null,
    sprint: null,
    story_points: null,
    remaining_points: null,
    type: 'task',
    governance_class: 'gated',
    delivery_mode: 'waterfall',
    executor_kind: 'human',
    server_version: 1,
    assignments: [],
    labels: [],
  };
}

test.describe('Schedule ?task deep link over the slim bootstrap (#3382)', () => {
  let patches: unknown[];
  let bootstrapReads: number;
  let listReads: number;

  test.beforeEach(async ({ page }) => {
    patches = [];
    bootstrapReads = 0;
    listReads = 0;
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: PROJECT_ID,
      tasks: [FULL_TASK],
    });
    await page.route('**/api/v1/schedule-tasks/**', async (route) => {
      bootstrapReads += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 1, next: null, previous: null, results: [slimRow()] }),
      });
    });
    // Hold the full list back so the Schedule really paints from the slim rows first.
    await page.route('**/api/v1/tasks/**', async (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() === 'GET' && url.pathname.endsWith('/api/v1/tasks/')) {
        listReads += 1;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
      await route.fallback();
    });
    await page.route(`**/api/v1/tasks/${TASK_ID}/`, async (route) => {
      if (route.request().method() === 'PATCH') {
        patches.push(route.request().postDataJSON());
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(FULL_TASK),
        });
      }
      return route.fallback();
    });
  });

  test('the drawer waits for the full row, then shows the stored notes; an untouched blur writes nothing', async ({
    page,
  }) => {
    await page.goto(`/projects/${PROJECT_ID}/schedule?task=${TASK_ID}`);

    // The slim paint selected the task, but the drawer's slot shows the loading
    // status and no dialog carries the task's name yet.
    const pending = page.getByRole('complementary', { name: 'Task detail' });
    await expect(pending).toContainText('Loading task…', { timeout: 5_000 });
    expect(bootstrapReads).toBe(1);
    expect(listReads).toBeGreaterThanOrEqual(1);
    await expect(page.getByRole('dialog', { name: /Foundation/ })).toHaveCount(0);

    // The full rows land: the drawer opens on the full row, seeded with the notes.
    const drawer = page.getByRole('dialog', { name: /Foundation/ }).first();
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    await expect(pending).toHaveCount(0);
    await drawer.getByRole('button', { name: 'Description' }).click();
    const textarea = drawer.getByRole('textbox', { name: 'Description' });
    await expect(textarea).toHaveValue(NOTES);
    await textarea.blur();
    await expect(drawer.getByRole('button', { name: 'Description' })).toContainText(NOTES);
    // The selection survived the wait: the URL still names the task.
    await expect(page).toHaveURL(new RegExp(`task=${TASK_ID}`));
    expect(patches).toEqual([]);
    await expect(page.getByRole('alert').filter({ hasText: /changed elsewhere/ })).toHaveCount(0);
  });
});
