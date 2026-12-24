/**
 * Paste-many — spreadsheet rows into the outline, hierarchy from leading
 * indentation (#2724).
 *
 * The property under test is the full round trip: a multi-row clipboard paste
 * becomes ONE `tasks/bulk/` batch with client-minted ids (ADR-0772), lands as a
 * real parent/child WBS subtree (not a flat dump at root — task_bulk.py's
 * `_apply_create` did not resolve `parent_id` before this issue), the receipt
 * strip reports accurate counts, and Undo removes the whole paste as one step.
 *
 * Every task read here goes through `setupTaskStore` (extended in #2724 to also
 * own `tasks/bulk/`), not the stateless default list mock — the tree-shape
 * assertion below reads the DOM *after* the paste commits, which would
 * otherwise race `useBulkCreateTasks`' `['tasks']` invalidation (#2752).
 *
 * Undo (ADR-0810, #2756): the `tasks/bulk/` mock returns an `operation_id`, so
 * the golden-path test below exercises the real `POST /paste-many-operations/
 * {id}/undo/` server-recorded undo, not the client-side fallback.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll, setupTaskStore } from './fixtures';

type Page = import('@playwright/test').Page;

const PROJECT_ID = 'e2e-paste-00000000-0000-0000-0000-000000002724';
const SCHEDULE_URL = `/projects/${PROJECT_ID}/schedule`;
const ANA_ID = 'res-ana-2724';
const ANA_S_ID = 'res-ana-silva-2905';

const FIXTURE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Paste Many Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const FIXTURE_TASKS = [
  {
    id: 'pm1',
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
    assignments: [],
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

function rosterMember(prId: string, resourceId: string, name: string, email: string) {
  return {
    id: prId,
    project: PROJECT_ID,
    resource: resourceId,
    resource_detail: {
      id: resourceId,
      name,
      email,
      job_role: 'Analyst',
      max_units: '1.00',
      calendar: null,
      skills: [],
    },
    role_title: 'Analyst',
    units_override: null,
    effective_max_units: '1.00',
    notes: '',
  };
}

const ROSTER = [rosterMember('pr-ana', ANA_ID, 'Ana Rivera', 'ana@example.com')];

// A second Ana makes a bare "Ana" ambiguous — the case #2905 has to tell apart
// from a plain typo, and the one a single-member roster cannot produce.
const ROSTER_TWO_ANAS = [
  ...ROSTER,
  rosterMember('pr-ana-s', ANA_S_ID, 'Ana Silva', 'ana.silva@example.com'),
];

// One root task ("Design", duration 5, owned by Ana) and two children ("Wireframes"
// duration 3, "Review" — no duration cell at all, the needs-a-duration case). Leading
// tabs on the child rows are the hierarchy signal.
const PASTE_TEXT = 'Task\tDuration\tOwner\nDesign\t5\tAna Rivera\n\tWireframes\t3\n\tReview';

async function setup(
  page: Page,
  roster: typeof ROSTER = ROSTER,
  // The `can_undo` the `tasks/bulk/` 207 reports (#3353). Defaults to the
  // Admin/Owner case; `false` drives the Member who may paste and may not undo.
  canUndo = true,
  // `pm_only` + a sub-Admin `selfRole` drives the caller the server refuses PERT fields to.
  access: { estimationMode?: string; selfRole?: number } = {},
) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: access.estimationMode
      ? FIXTURE_PROJECTS.map((p) => ({ ...p, estimation_mode: access.estimationMode }))
      : FIXTURE_PROJECTS,
    projectId: PROJECT_ID,
    ...(access.selfRole !== undefined ? { selfRole: access.selfRole } : {}),
  });
  await page.route('**/api/v1/project-resources/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: roster.length, next: null, previous: null, results: roster }),
    }),
  );
  return setupTaskStore(page, { tasks: FIXTURE_TASKS, canUndoBatchOperations: canUndo });
}

/** Focus a row (single click → RowFocused, not CellEdit) then dispatch a synthetic
 *  multi-row clipboard paste, exactly as `ScheduleView`'s `window` paste listener
 *  reads it — real OS clipboard access isn't needed for a same-origin synthetic
 *  `ClipboardEvent`. */
async function pasteOntoRow(page: Page, rowText: string, text: string) {
  await page.getByText(rowText, { exact: true }).click();
  await page.evaluate((pasted) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', pasted);
    const event = new ClipboardEvent('paste', {
      clipboardData: dt,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(event);
  }, text);
}

test.describe('paste-many — spreadsheet rows into the outline (#2724)', () => {
  test('pastes a hierarchy, reports the receipt, and undo removes the whole paste', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(page, 'Foundation', PASTE_TEXT);

    // Tree shape: Design lands as a ROOT sibling of Foundation; Wireframes and
    // Review land as its children, one level deeper — not three flat root rows,
    // which is what task_bulk.py produced before #2724 wired parent_id through.
    const designRow = page.getByRole('row').filter({ hasText: 'Design' }).first();
    await expect(designRow).toBeVisible();
    await expect(designRow).toHaveAttribute('aria-level', '1');
    const wireframesRow = page.getByRole('row').filter({ hasText: 'Wireframes' });
    const reviewRow = page.getByRole('row').filter({ hasText: 'Review' });
    await expect(wireframesRow).toHaveAttribute('aria-level', '2');
    await expect(reviewRow).toHaveAttribute('aria-level', '2');

    // Receipt strip: 3 rows, 2 levels, all three columns matched, one row needing
    // a duration (Review — no duration cell in the pasted block).
    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText('3 rows pasted');
    await expect(receipt).toContainText('2 levels');
    await expect(receipt).toContainText('name · duration · owner matched');
    await expect(receipt).toContainText('1 row needs a duration');

    // Undo removes the whole paste as one step — the outline returns to exactly
    // its pre-paste state, not a partial rollback.
    await receipt.getByRole('button', { name: /Undo/ }).click();
    await expect(receipt).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: 'Design' })).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: 'Wireframes' })).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: 'Review' })).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: 'Foundation' })).toHaveCount(1);
  });

  // #3102 — the allocation column. Before this, `buildPasteOperations` wrote a
  // hard-coded `units: 1`, so a pasted plan committed everyone at full capacity
  // however the spreadsheet's allocation column read. Asserted on the wire rather
  // than in the DOM: `units` is what creates demand on a resource manager's people,
  // and it is not rendered on the outline row that carries it.
  test('an allocation column commits partial units, and the receipt names it', async ({ page }) => {
    await setup(page);

    // Observed with a request listener rather than a `page.route` interception: the
    // batch endpoint is `projects/{pk}/tasks/bulk/`, and `setupTaskStore` already owns
    // that route to keep the outline stateful. Listening leaves its handler intact.
    const batches: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/tasks/bulk/')) {
        batches.push(request.postDataJSON());
      }
    });

    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(
      page,
      'Foundation',
      'Task\tDuration\tOwner\tAllocation\nDesign\t5\tAna Rivera\t50%',
    );

    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText('name · duration · owner · allocation matched');

    // 50% reaches the API as the 0.5 fraction `TaskResource.units` stores — not 1,
    // and not the raw 50.
    expect(batches.length).toBeGreaterThan(0);
    const payload = JSON.stringify(batches);
    expect(payload).toContain('"units":0.5');
    expect(payload).not.toContain('"units":1');
  });

  // #2918 — an O/M/P column triple lands complete, so a spreadsheet that already
  // carries estimates does not need a second pass over every task. Asserted on the
  // wire: the triple has no column on the outline row.
  test('an optimistic / most likely / pessimistic column triple is sent on the create (#2918)', async ({
    page,
  }) => {
    await setup(page);
    const batches: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/tasks/bulk/')) {
        batches.push(request.postDataJSON());
      }
    });
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(
      page,
      'Foundation',
      'Task\tOptimistic\tMost Likely\tPessimistic\nDesign\t2\t4\t8',
    );

    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText('optimistic · most likely · pessimistic matched');
    expect(batches.length).toBeGreaterThan(0);
    const payload = JSON.stringify(batches);
    expect(payload).toContain('"optimistic_duration":2');
    expect(payload).toContain('"most_likely_duration":4');
    expect(payload).toContain('"pessimistic_duration":8');
  });

  test('an out-of-order estimate triple is dropped whole and the receipt says so (#2918)', async ({
    page,
  }) => {
    await setup(page);
    const batches: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/tasks/bulk/')) {
        batches.push(request.postDataJSON());
      }
    });
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(
      page,
      'Foundation',
      'Task\tOptimistic\tMost Likely\tPessimistic\nDesign\t9\t4\t8',
    );

    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText(
      '1 row had an incomplete or out-of-order three-point estimate',
    );
    expect(batches.length).toBeGreaterThan(0);
    expect(JSON.stringify(batches)).not.toContain('optimistic_duration');
    await expect(page.getByRole('row').filter({ hasText: 'Design' })).toHaveCount(1);
  });

  test("under PM_ONLY a Member's estimate columns are dropped, the rows land, and the receipt says why (#2918)", async ({
    page,
  }) => {
    await setup(page, ROSTER, true, { estimationMode: 'pm_only', selfRole: 100 });
    const batches: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/tasks/bulk/')) {
        batches.push(request.postDataJSON());
      }
    });
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(
      page,
      'Foundation',
      'Task\tOptimistic\tMost Likely\tPessimistic\nDesign\t2\t4\t8',
    );

    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText('restricts estimates to the Project Manager');
    expect(batches.length).toBeGreaterThan(0);
    expect(JSON.stringify(batches)).not.toContain('optimistic_duration');
    await expect(page.getByRole('row').filter({ hasText: 'Design' })).toHaveCount(1);
  });

  test('F8 walks to the row a paste flagged as needing a duration', async ({ page }) => {
    await setup(page);
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(page, 'Foundation', PASTE_TEXT);
    await expect(page.getByTestId('paste-receipt-strip')).toBeVisible();

    await page.keyboard.press('F8');
    // Review is the only row the paste flagged — F8 lands focus there. The build
    // mode hint strip reflects the newly focused row.
    await expect(page.getByTestId('build-mode-hint-strip')).toHaveAttribute(
      'data-mode',
      'RowFocused',
    );
  });

  test('F8 still finds the row with no duration after the receipt is gone and the page reloads (#2760)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    // Flat, so both rows are visible after the reload without expanding a phase.
    await pasteOntoRow(page, 'Foundation', 'Task\tDuration\nSurvey\t5\nDesign\t');
    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toContainText('1 row needs a duration');
    await receipt.getByRole('button', { name: 'Keep' }).click();
    await expect(receipt).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole('row').filter({ hasText: 'Design' })).toHaveCount(1);
    // Focus a row so the build-mode chord has an owner, then walk.
    await page.getByText('Foundation', { exact: true }).click();
    await page.keyboard.press('F8');
    await expect(page.locator('[data-row-id]:focus')).toContainText('Design');
  });

  test('F8 walks to a row whose pasted Owner was dropped, and the receipt links to the roster', async ({
    page,
  }) => {
    // #3033: a dropped owner used to be reported but unreachable. Plan resolves its
    // owner and has a duration, so only Survey (unknown owner, duration present) is
    // flagged — and only by the owner warning, which is what F8 must now walk to.
    await setup(page);
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(
      page,
      'Foundation',
      'Task\tOwner\tDuration\nPlan\tAna Rivera\t3\nSurvey\tAna Riveraa\t5',
    );

    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toContainText('1 owner was not on the roster');
    await expect(receipt.getByRole('link', { name: 'add them to the team' })).toHaveAttribute(
      'href',
      /\/projects\/[^/]+\/team\/roster$/,
    );

    // Gate on the pasted row being rendered: F8 walks visible rows, so pressing it
    // before the optimistic row mounts is a silent no-op.
    await expect(page.getByRole('row').filter({ hasText: 'Survey' })).toHaveCount(1);

    await page.keyboard.press('F8');
    await expect(page.locator('[data-row-id]:focus')).toContainText('Survey');
  });

  test('Keep dismisses the receipt without touching the pasted rows', async ({ page }) => {
    await setup(page);
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(page, 'Foundation', PASTE_TEXT);
    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();

    await receipt.getByRole('button', { name: 'Keep' }).click();
    await expect(receipt).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: 'Design' })).toHaveCount(1);
    await expect(page.getByRole('row').filter({ hasText: 'Wireframes' })).toHaveCount(1);
  });

  test('an Owner the roster does not know is reported, not silently dropped', async ({ page }) => {
    // Before #2905 the client filtered the owner out before the request and the
    // receipt reported only needsDurationCount — so a typo in a pasted Owner
    // column produced an unassigned task and no signal anywhere.
    await setup(page);
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(page, 'Foundation', 'Task\tOwner\nSurvey\tAna Riveraa');

    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText('1 row pasted');
    await expect(receipt).toContainText('1 owner was not on the roster');
    await expect(receipt).toContainText('check the spelling');
    // The row still commits — an unresolvable owner is a warning, never a rejection.
    await expect(page.getByRole('row').filter({ hasText: 'Survey' })).toHaveCount(1);
  });

  // #3353 — the receipt, not the endpoint. `POST /paste-many-operations/{id}/undo/`
  // always refused a Member correctly; what shipped broken was the strip offering
  // the control anyway, on a surface that persists until the author acts, with ⌘Z
  // bound and advertised in its own label.
  test('a Member who may paste and may not undo is offered no Undo (#3353)', async ({ page }) => {
    await setup(page, ROSTER, false);
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(page, 'Foundation', PASTE_TEXT);

    // The paste really landed — same receipt the golden path asserts, differing
    // only in the server's authority verdict.
    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText('3 rows pasted');
    await expect(page.getByRole('row').filter({ hasText: 'Design' })).toHaveCount(1);

    // Omitted, not disabled (rule 302) …
    await expect(receipt.getByRole('button', { name: /Undo/ })).toHaveCount(0);
    // … and said out loud, on a strip that stays up rather than an 8s toast (rule 373(d)).
    await expect(receipt).toContainText('someone with Project Manager rights can');
    // Keep and the remap are NOT undos and stay available.
    await expect(receipt.getByRole('button', { name: 'Keep', exact: true })).toBeVisible();
    await expect(receipt.getByRole('button', { name: 'Map columns…' })).toBeVisible();

    // ⌘Z is unbound rather than firing an undo that would 403 — and, just as
    // importantly, does not fall through to the structural undo and reverse some
    // earlier act instead. The pasted rows are all still there.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(receipt).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: 'Design' })).toHaveCount(1);
    await expect(page.getByRole('row').filter({ hasText: 'Wireframes' })).toHaveCount(1);
    await expect(page.getByRole('row').filter({ hasText: 'Foundation' })).toHaveCount(1);
  });

  test('an ambiguous Owner reads differently from an unknown one', async ({ page }) => {
    await setup(page, ROSTER_TWO_ANAS);
    await page.goto(SCHEDULE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();

    await pasteOntoRow(page, 'Foundation', 'Task\tOwner\nSurvey\tAna');

    const receipt = page.getByTestId('paste-receipt-strip');
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText('1 owner matched more than one person');
    await expect(receipt).toContainText('use a fuller name');
    await expect(receipt).not.toContainText('check the spelling');
  });
});
