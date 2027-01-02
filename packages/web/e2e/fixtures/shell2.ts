import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Locators and moves for shell v2, the default shell. A spec that needs a control in the
 * rail, the top bar, the project header or the Schedule toolbar reaches it through these,
 * so the next change to where a control lives is one edit here.
 */

// ---------------------------------------------------------------------------
// Rail and top bar
// ---------------------------------------------------------------------------

/** The rail's Home / Inbox / Work / People / Agents. Absent under 768px. */
export function railNav(page: Page): Locator {
  return page.getByRole('navigation', { name: 'Destinations' });
}

/** The breadcrumb, the only place the shell names the page. A phone shows the leaf only. */
export function breadcrumb(page: Page): Locator {
  return page.getByRole('navigation', { name: 'Location' });
}

/**
 * The top bar's search button, which opens the command palette. Scoped to the header
 * because on a phone the bottom bar has a second button with the same name.
 */
export function searchButton(page: Page): Locator {
  return page
    .getByRole('banner')
    .getByRole('button', { name: 'Search tasks, people, epics, projects and settings' });
}

/**
 * The Work page, where every project and program is listed and where New project, New
 * program and Import live. Click through the rail so the spec proves the route in.
 */
export async function openWork(page: Page): Promise<void> {
  await railNav(page).getByRole('link', { name: 'Work' }).click();
  await expect(page.getByRole('heading', { name: 'Work', level: 1 })).toBeVisible();
}

/** Work page: "+ New project", "+ New program" or "Import a project from a file". */
export async function openWorkDialog(
  page: Page,
  which: 'project' | 'program' | 'import',
): Promise<void> {
  await openWork(page);
  const name = {
    project: '+ New project',
    program: '+ New program',
    import: 'Import a project from a file',
  }[which];
  await page.getByRole('button', { name, exact: true }).click();
}

/**
 * The Inbox page. Shell v2 has no notification slide-out: the rail's Inbox link, whose
 * name starts with the unread count, opens this page.
 */
export function inbox(page: Page): Locator {
  return page.getByRole('main').getByRole('region', { name: 'Notifications' });
}

/** The status pill (connection, sync, session). `data-kind` names the winning condition. */
export function statusSlot(page: Page): Locator {
  return page.getByTestId('shell2-status-slot');
}

// ---------------------------------------------------------------------------
// Project and program header
// ---------------------------------------------------------------------------

/** The header's tab row: Overview, Plan, Deliver, Risks, People and the More button. */
export function viewTabs(page: Page): Locator {
  return page.getByRole('navigation', { name: 'Views' });
}

/** A tab's layout links: Schedule / Grid / Calendar under Plan, Board / Sprints / … under Deliver. */
export function layoutLinks(page: Page, tab: 'Plan' | 'Deliver'): Locator {
  return page.getByRole('navigation', { name: `${tab} layout` });
}

/** Open the header's More menu and return it. */
export async function openMoreViews(page: Page): Promise<Locator> {
  await viewTabs(page).getByRole('button', { name: 'More', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'More views' });
  await expect(menu).toBeVisible();
  return menu;
}

const TAB_OF_VIEW: Record<string, 'Plan' | 'Deliver' | undefined> = {
  Schedule: 'Plan',
  Grid: 'Plan',
  Calendar: 'Plan',
  Board: 'Deliver',
  Sprints: 'Deliver',
  Backlog: 'Deliver',
};
const TABS = new Set(['Overview', 'Risks', 'People']);

/**
 * Open a view the way a person does: its tab, its tab's layout link, or the More menu.
 * `view` is the label on screen ('Schedule', 'Board', 'Reports', 'People', …). Program
 * headers have no layout links, so their Schedule is `viewTabs(page)`'s Plan.
 *
 * Plan and Deliver open on whichever of their views is the project's default, and their
 * layout links exist only once that tab is current, so this waits for the row before
 * choosing from it.
 */
export async function openView(page: Page, view: string): Promise<void> {
  if (TABS.has(view)) {
    await viewTabs(page).getByRole('link', { name: view }).click();
    return;
  }
  const tab = TAB_OF_VIEW[view];
  if (!tab) {
    const menu = await openMoreViews(page);
    await menu.getByRole('menuitem', { name: view }).click();
    return;
  }
  const tabLink = viewTabs(page).getByRole('link', { name: tab });
  await expect(tabLink).toBeVisible();
  if ((await tabLink.getAttribute('aria-current')) !== 'page') await tabLink.click();
  const link = layoutLinks(page, tab).getByRole('link', { name: view });
  await expect(link).toBeVisible();
  if ((await link.getAttribute('aria-current')) !== 'page') await link.click();
  await expect(link).toHaveAttribute('aria-current', 'page');
}

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------

/** A desktop Board column's name in the header row, which is up once the board has loaded. */
export function boardColumn(page: Page, label: string): Locator {
  return page.getByRole('group', { name: 'Columns' }).getByText(label, { exact: true });
}

/** Open the Board's ⋯ menu (card fields, WIP limits, sort, collapse, export, trash). */
export async function openBoardOptions(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: /^More board options/ }).click();
  const menu = page.getByRole('menu', { name: /^More board options/ });
  await expect(menu).toBeVisible();
  return menu;
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

export function scheduleToolbar(page: Page): Locator {
  return page.getByRole('toolbar', { name: 'Schedule toolbar' });
}

/**
 * Open the Schedule toolbar's More menu and return it. It holds every act with no button
 * of its own: Add milestone / phase, Group / Ungroup / Undo last change, Columns, the
 * Grid / Timeline layout, Export, Baselines, imports, Recently deleted and the mode switch.
 */
export async function openScheduleMore(page: Page): Promise<Locator> {
  await page.getByTestId('schedule-v2-overflow').click();
  const menu = page.getByTestId('schedule-v2-overflow-menu');
  await expect(menu).toBeVisible();
  return menu;
}

/** Run one row of the Schedule's More menu. Every row closes the menu. */
export async function runScheduleAction(page: Page, name: string | RegExp): Promise<void> {
  const menu = await openScheduleMore(page);
  // Rows are items, checkboxes (columns, view options) or radios (Grid / Timeline).
  const row =
    typeof name === 'string'
      ? menu
          .getByRole('menuitem', { name, exact: true })
          .or(menu.getByRole('menuitemcheckbox', { name, exact: true }))
          .or(menu.getByRole('menuitemradio', { name, exact: true }))
      : menu
          .getByRole('menuitem', { name })
          .or(menu.getByRole('menuitemcheckbox', { name }))
          .or(menu.getByRole('menuitemradio', { name }));
  await row.click();
  await expect(menu).toHaveCount(0);
}

/** Switch the Schedule between Grid and Timeline from the More menu. */
export async function setScheduleLayout(page: Page, layout: 'Grid' | 'Timeline'): Promise<void> {
  await runScheduleAction(page, layout);
}

/** The columns a Schedule grid can show, by their stored key. */
export type ScheduleColumn =
  | 'wbs'
  | 'mode'
  | 'links'
  | 'dur'
  | 'start'
  | 'finish'
  | 'progress'
  | 'owner'
  | 'totalFloat'
  | 'freeFloat';

/**
 * Turn Schedule columns on (or, with `{ key: false }`, off) as a stored choice, before the
 * first `goto`. Shell v2 opens with ID, Task, Mode, Owner, Finish and Total float, and drops
 * Mode, Total float and then Finish when the pane is narrow, so a spec that reads or edits
 * any other cell has to ask for its column, as a planner does in the More menu.
 *
 * A stored choice is never dropped for width. `schedule-display-menu.spec.ts` owns the menu.
 */
export async function setupScheduleColumns(
  page: Page,
  columns: ScheduleColumn[] | Partial<Record<ScheduleColumn, boolean>>,
): Promise<void> {
  const choice = Array.isArray(columns)
    ? Object.fromEntries(columns.map((c) => [c, true]))
    : columns;
  await page.addInitScript((value) => {
    const key = 'trueppm.schedule.columnVisibility.v1';
    // Only on a fresh browser: a reload keeps what the spec toggled since.
    if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, value);
  }, JSON.stringify(choice));
}

/**
 * Where a bar on the Schedule chart is, once the chart has made its opening scroll. `bar` is
 * the bar's `role="option"` in the chart's listbox.
 *
 * Shell v2 opens the chart on a 12-week window with today in its left fifth, and that scroll
 * lands up to a second after the first paint. A box read before then is off by the whole
 * scroll, so a click or drag aimed at it lands on empty canvas and nothing happens.
 * `toBeInViewport` does not catch it: the early box is often on screen too. The page
 * signals nothing when the scroll is done, so this samples twice, a fixed time apart.
 *
 * The window is placed from the clock, not from the plan, so pin the clock to a date just
 * before the bar (`page.clock.setFixedTime`) or the bar never comes on screen.
 */
export async function settledBarBox(
  page: Page,
  bar: Locator,
): Promise<{ x: number; y: number; width: number; height: number }> {
  let box: Awaited<ReturnType<Locator['boundingBox']>> = null;
  await expect(async () => {
    const before = await bar.boundingBox({ timeout: 1_000 });
    await page.waitForTimeout(1_500);
    box = await bar.boundingBox({ timeout: 1_000 });
    expect(box).toEqual(before);
  }).toPass();
  await expect(bar).toBeInViewport({ ratio: 1 });
  if (!box) throw new Error('the bar has no box');
  return box;
}
