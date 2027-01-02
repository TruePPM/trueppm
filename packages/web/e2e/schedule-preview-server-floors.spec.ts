/**
 * Drag and resize preview against the server's floors (#5458, #5459).
 *
 * The engine cases live in `src/workers/cpmEngine.serverParity.test.ts`, each
 * pinned to `trueppm_scheduler.schedule()`. This drives the real pointer
 * gestures on the interaction canvas (the synthetic-pointer seam of
 * `schedule-resize-cascade.spec.ts`) and reads what the user is told:
 *
 *  - #5458: a started task dropped before the data date is not "held" at the
 *    data date. The commit popover names the drop itself.
 *  - #5459: lengthening a task whose finish an FF link sets moves its start,
 *    not its finish, so the popover and the live region announce no downstream
 *    move.
 *
 *  - #5460: a sprint task with no date of its own stops at its sprint start.
 *  - #5462: a predecessor in another project of the program holds its successor.
 *
 * Monday-to-Friday calendar; 2027-03-01 is a Monday.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

const PROJECT_ID = 'e2e-prevfloor-0000-0000-0000-000000005458';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

function project(statusDate: string | null) {
  return {
    id: PROJECT_ID,
    name: 'Preview Floors Project',
    description: '',
    start_date: '2027-03-01',
    calendar: 'default',
    status_date: statusDate,
  };
}

function task(
  id: string,
  name: string,
  start: string,
  finish: string,
  duration: number,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    wbs_path: id.slice(-1),
    name,
    early_start: start,
    early_finish: finish,
    planned_start: null,
    duration,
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
    ...extra,
  };
}

/** Read the on-screen rect of a bar from its aria-overlay option (rule 67). */
async function barRect(page: Page, namePrefix: string) {
  const cell = page.locator(
    `[role="listbox"][aria-label="Schedule chart"] [role="option"][aria-label^="${namePrefix},"]`,
  );
  await expect(cell).toBeVisible({ timeout: 10_000 });
  const box = await cell.boundingBox();
  if (!box) throw new Error(`no bounding box for bar "${namePrefix}"`);
  return box;
}

/** Press at (x, y), move by dx in two steps, and release there. */
async function pointerGesture(page: Page, x: number, y: number, dx: number): Promise<void> {
  await page.evaluate(
    ({ x, y, dx }) => {
      const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-layer="interaction"]');
      if (!canvas) throw new Error('no interaction canvas');
      const opts = (clientX: number, buttons: number): PointerEventInit => ({
        pointerId: 1,
        pointerType: 'mouse',
        bubbles: true,
        cancelable: true,
        clientX,
        clientY: y,
        button: 0,
        buttons,
      });
      const orig = canvas.setPointerCapture.bind(canvas);
      canvas.setPointerCapture = (id: number) => {
        try {
          orig(id);
        } catch {
          /* synthetic pointer not active in headless */
        }
      };
      canvas.dispatchEvent(new PointerEvent('pointerdown', opts(x, 1)));
      canvas.dispatchEvent(new PointerEvent('pointermove', opts(x + dx / 2, 1)));
      canvas.dispatchEvent(new PointerEvent('pointermove', opts(x + dx, 1)));
    },
    { x, y, dx },
  );
  // Let the worker answer for the final position before the release, so the
  // popover reads the preview of THIS drop (`heldDropPosition`). The engine posts
  // moves from a frame callback, hence the two frames before comparing.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await page.waitForFunction(() => {
    const { posted, answered } = (window as unknown as PreviewProbe).__preview;
    return posted > 0 && answered >= posted;
  });
  await page.evaluate(
    ({ x, y, dx }) => {
      const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-layer="interaction"]');
      if (!canvas) throw new Error('no interaction canvas');
      canvas.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 1,
          pointerType: 'mouse',
          bubbles: true,
          cancelable: true,
          clientX: x + dx,
          clientY: y,
          button: 0,
          buttons: 0,
        }),
      );
    },
    { x, y, dx },
  );
}

interface PreviewProbe {
  __preview: { posted: number; answered: number };
}

/** Record the sequence numbers of the preview worker's moves and of its replies. */
async function watchPreviewWorker(page: Page) {
  await page.addInitScript(() => {
    const probe = { posted: 0, answered: 0 };
    (window as unknown as PreviewProbe).__preview = probe;
    window.Worker = class extends window.Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', (event: MessageEvent<{ type?: string; seq?: number }>) => {
          if (event.data.type === 'RESULT') probe.answered = event.data.seq ?? 0;
        });
      }
      override postMessage(message: { type?: string; seq?: number }) {
        if (message.type?.endsWith('_MOVE')) probe.posted = message.seq ?? 0;
        super.postMessage(message);
      }
    };
  });
}

async function open(page: Page, statusDate: string | null, tasks: unknown[], links: unknown[]) {
  await watchPreviewWorker(page);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [project(statusDate)],
    projectId: PROJECT_ID,
    tasks,
    dependencies: links,
  });
  await page.goto(BASE_URL);
}

test.describe('Schedule preview follows the server floors (#5458, #5459)', () => {
  test('a started task dropped before the data date is confirmed at the drop, not held at the data date', async ({
    page,
  }) => {
    // A: 10 days, 30% complete, started 03-01 (03-01 .. 03-12). Data date 03-10.
    await open(
      page,
      '2027-03-10',
      [
        task('pf1', 'Frame walls', '2027-03-01', '2027-03-12', 10, {
          percent_complete: 30,
          status: 'IN_PROGRESS',
          actual_start: '2027-03-01',
          remaining_duration: 7,
        }),
      ],
      [],
    );
    const bar = await barRect(page, 'Frame walls');
    // 03-01 .. 03-12 spans 12 calendar days.
    const pxPerDay = bar.width / 12;
    // Drop on Mon 03-08, a week later and before the data date.
    await pointerGesture(page, bar.x + bar.width / 2, bar.y + bar.height / 2, 7 * pxPerDay);

    const dialog = page.getByRole('dialog', { name: /Reschedule task/ });
    await expect(dialog).toBeVisible({ timeout: 5_000 });
    // The change line names the drop. Before #5458 the preview floored the
    // span at the data date and the popover read "Mar 1 → Mar 10".
    await expect(dialog.locator('#schedule-commit-change')).toHaveText(/→ Mar 8$/);
    await expect(dialog.locator('#schedule-commit-change')).not.toContainText('Mar 10');
  });

  test('lengthening a task an FF link finishes moves its start and announces no downstream move', async ({
    page,
  }) => {
    // X (10d, 03-01 .. 03-12) -FF-> Y (2d, 03-11 .. 03-12) -FS-> Z (1d, 03-15).
    await open(
      page,
      null,
      [
        task('pf1', 'Rough-in', '2027-03-01', '2027-03-12', 10),
        task('pf2', 'Inspection', '2027-03-11', '2027-03-12', 2, { predecessor_count: 1 }),
        task('pf3', 'Close walls', '2027-03-15', '2027-03-15', 1, { predecessor_count: 1 }),
      ],
      [
        { id: 'dep1', predecessor: 'pf1', successor: 'pf2', dep_type: 'FF', lag: 0 },
        { id: 'dep2', predecessor: 'pf2', successor: 'pf3', dep_type: 'FS', lag: 0 },
      ],
    );
    const anchor = await barRect(page, 'Rough-in');
    const pxPerDay = anchor.width / 12;
    const y = await barRect(page, 'Inspection');
    const live = page.getByTestId('schedule-act-live');
    await expect(live).toHaveText('');

    // Grab Y's right edge and move it from Fri 03-12 to Wed 03-17: 2d -> 5d.
    await pointerGesture(page, y.x + y.width - 4, y.y + y.height / 2, 5 * pxPerDay);

    const dialog = page.getByRole('dialog', { name: /Resize task/ });
    await expect(dialog).toBeVisible({ timeout: 5_000 });
    await expect(dialog.locator('#schedule-commit-change')).toHaveText(/^2d → 5d$/);
    // The server keeps Y's finish on X's and moves its start, so Z stays put.
    await expect(page.getByTestId('commit-popover-cascade')).toHaveText(
      /^No downstream tasks move; finish unchanged/,
    );
    await expect(live).not.toHaveText(/slips/);
  });
});

test.describe('Schedule preview holds a task at its sprint and at other projects (#5460, #5462)', () => {
  /** An accepted link from a task in another project, with the card the API sends. */
  function incomingLink(successor: string) {
    const card = (id: string, title: string, projectId: string, start: string, finish: string) => ({
      id,
      title,
      hex_id: 'T-1',
      project_id: projectId,
      project_name: projectId === PROJECT_ID ? 'Preview Floors Project' : 'Site Works',
      is_milestone: false,
      early_start: start,
      early_finish: finish,
      is_critical: false,
      milestone_at_day_end: false,
    });
    return {
      id: 'dep-ext',
      predecessor: 'ext1',
      successor,
      dep_type: 'FS',
      lag: 0,
      pending_acceptance: false,
      predecessor_card: card('ext1', 'Permit', 'other-project', '2027-03-01', '2027-03-12'),
      successor_card: card(successor, 'Pour slab', PROJECT_ID, '2027-03-15', '2027-03-17'),
    };
  }
  const local = { id: 'dep1', predecessor: 'pf1', successor: 'pf2', dep_type: 'FS', lag: 0 };
  // A (10d, 03-01 .. 03-12) -FS-> B (3d, 03-15 .. 03-17).
  const excavate = task('pf1', 'Excavate', '2027-03-01', '2027-03-12', 10);
  const pour = (extra: Record<string, unknown> = {}) =>
    task('pf2', 'Pour slab', '2027-03-15', '2027-03-17', 3, { predecessor_count: 1, ...extra });

  /** Shorten "Excavate" by `days` calendar days and return the popover's cascade line. */
  async function shorten(page: Page, days: number) {
    const a = await barRect(page, 'Excavate');
    await pointerGesture(page, a.x + a.width - 4, a.y + a.height / 2, (-days * a.width) / 12);
    await expect(page.getByRole('dialog', { name: /Resize task/ })).toBeVisible({ timeout: 5_000 });
    return page.getByTestId('commit-popover-cascade');
  }

  test('a sprint task is pulled in only as far as its sprint start', async ({ page }) => {
    await open(page, null, [excavate, pour({ effective_start_floor: '2027-03-08' })], [local]);
    // 10d -> 3d. The server puts B at 03-08 .. 03-10, a week earlier, not at 03-04.
    await expect(await shorten(page, 9)).toHaveText(/^1 downstream task moves; finish 7d earlier/);
  });

  test('a task also waiting on another project does not move', async ({ page }) => {
    await open(page, null, [excavate, pour()], [local, incomingLink('pf2')]);
    // 10d -> 2d. The server holds B behind Permit.
    await expect(await shorten(page, 10)).toHaveText(/^No downstream tasks move; finish unchanged/);
  });

  /** Drop "Pour slab" a week early, on Mon 03-08. */
  async function dropPourEarly(page: Page) {
    const scale = await barRect(page, 'Excavate');
    const bar = await barRect(page, 'Pour slab');
    await pointerGesture(
      page,
      bar.x + bar.width / 2,
      bar.y + bar.height / 2,
      (-7 * scale.width) / 12,
    );
    return bar;
  }

  for (const draft of [false, true]) {
    test(`a drop only another project holds is saved, and the server ${draft ? 'moves' : 'holds'} the task`, async ({
      page,
    }) => {
      // Excavate is there to set the scale; only Permit holds the dropped task.
      const tasks = [excavate, pour()];
      await open(page, null, tasks, [incomingLink('pf2')]);
      const store = await setupTaskStore(page, {
        tasks,
        // The recalculation: a draft project's task holds nothing on the server.
        applyPatch: (body, row) => ({
          ...row,
          ...body,
          ...(draft ? { early_start: '2027-03-08', early_finish: '2027-03-10' } : {}),
        }),
      });
      const before = await dropPourEarly(page);

      const dialog = page.getByRole('dialog', { name: /Reschedule task/ });
      await expect(dialog.locator('#schedule-commit-change')).toHaveText(
        'Saves: start no earlier than Mar 8',
      );
      await expect(page.getByTestId('commit-popover-held')).toContainText(
        'A task in another project holds this one at Mar 15.',
      );
      const reread = page.waitForResponse(
        (r) => r.request().method() === 'GET' && /\/api\/v1\/tasks\/\?/.test(r.url()),
      );
      await dialog.getByRole('button', { name: 'Reschedule' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByText('Saved: start no earlier than Mar 8.')).toBeVisible();
      expect(store.patches).toEqual([{ planned_start: '2027-03-08' }]);
      // The bar ends at the dates the server returned.
      await reread;
      const shift = async () => Math.round((await barRect(page, 'Pour slab')).x - before.x);
      if (draft) await expect.poll(shift).toBeLessThan(-10);
      else expect(await shift()).toBe(0);
    });
  }

  test('a drop a task in this project also holds is refused, and nothing is saved', async ({
    page,
  }) => {
    const tasks = [excavate, pour()];
    await open(page, null, tasks, [local, incomingLink('pf2')]);
    const store = await setupTaskStore(page, { tasks });
    await dropPourEarly(page);
    expect(store.patches).toEqual([]);
    await expect(page.getByText(/can't start before .*15/)).toBeVisible({ timeout: 5_000 });
    await expect(page.getByRole('dialog', { name: /Reschedule task/ })).toHaveCount(0);
  });
});
