/**
 * Real-browser measurement of the invisible tap pads (`before:` pseudo-element
 * hit areas) from #3509 / #3790 (#4966).
 *
 * A `::before` box is invisible to `boundingBox()` and to every jsdom assertion
 * (web-rule 330/399), and `getComputedStyle(el, '::before')` reports `auto` for
 * an inset box. The only honest measurement is behavioral: walk outward from the
 * control's edge one pixel at a time with `elementFromPoint` and record where the
 * hit stops resolving to the control. That extent IS the effective target.
 *
 *  - WCAG 2.5.8 (AA): every target is at least 24x24 CSS px.
 *  - web-rule 5: pads that claim the 44px touch floor must measure 44.
 *  - A pad must not poke out of the surface that hosts it, and must not swallow a
 *    sibling control's own box (hit-test the sibling's centre).
 */
import { test, expect, type Browser, type Locator, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { measure, type Extent } from './fixtures/tap-pad';
import { pinShellV1 } from './fixtures/shell-pin';

// The Board tests below measure v1 Board parts (custom-field peek, card chips and `···`
// menu, lane Focus, backlog rail, on-card accept, compose bar), so they pin the v1 shell.
// The shell v2 Board's counterparts are measured in "shell v2 Board targets" at the end.

/** The element at the centre of `other` must still be `other` (no pad swallows it). */
async function centreHitsItself(_page: Page, other: Locator): Promise<string | null> {
  return other.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    // Off-screen controls (scrolled lanes) cannot be hit-tested.
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
    const h = document.elementFromPoint(x, y);
    if (!!h && (h === el || el.contains(h))) return null;
    const d = (n: Element | null) =>
      n
        ? `${n.tagName.toLowerCase()}[${n.getAttribute('aria-label') ?? n.textContent?.slice(0, 20)}]`
        : 'null';
    return `${d(el)} swallowed by ${d(h)} (${(h as HTMLElement | null)?.className?.toString().slice(0, 80)})`;
  });
}

const PROJECT_ID = 'e2e-touch-pads-0000-0000-0000-000000004966';

const FIELDS = [0, 1, 2, 3, 4].map((i) => ({
  id: `f-${i}`,
  name: `Field ${i}`,
  field_type: 'TEXT',
  required: false,
  order: i,
  show_on_card: true,
  server_version: 1,
  options: [],
}));

function task(id: string, name: string, wbs: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: '2026-01-05',
    early_finish: '2026-01-16',
    planned_start: '2026-01-05',
    duration: 10,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    assignments: [],
    labels: [],
    custom_fields: {},
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    ...extra,
  };
}

async function boot(page: Page, tasks: unknown[]) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Touch pads',
        description: '',
        start_date: '2026-01-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: tasks as never,
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/fields/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FIELDS) }),
  );
}

test.describe('Tap-pad measurement (#4966)', () => {
  test('board "+N more" peek trigger meets 44px and does not swallow neighbors', async ({
    page,
  }) => {
    // The v1 card peek; the v2 card has none.
    await pinShellV1(page);
    const rich = Object.fromEntries(FIELDS.map((f, i) => [f.id, `value ${i}`]));
    await boot(page, [
      task('t-1', 'Rich Card', '1', { custom_fields: rich }),
      task('t-2', 'Second Card', '2', { custom_fields: rich }),
    ]);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    await expect(page.getByRole('button', { name: /^Rich Card, \d/ })).toBeVisible({
      timeout: 10_000,
    });

    const trigger = page.getByRole('button', { name: /more custom fields?/ }).first();
    await expect(trigger).toBeVisible();
    const m = await measure(trigger);
    // WCAG 2.5.8 floor, then the project's 44px claim (web-rule 5).
    expect(m.width, JSON.stringify(m)).toBeGreaterThanOrEqual(24);
    expect(m.height, JSON.stringify(m)).toBeGreaterThanOrEqual(24);
    expect(m.width, JSON.stringify(m)).toBeGreaterThanOrEqual(44);
    expect(m.height, JSON.stringify(m)).toBeGreaterThanOrEqual(44);

    // Every other control on the board keeps its own centre.
    const others = page.locator('main button:visible');
    const n = await others.count();
    for (let i = 0; i < n; i++) {
      const o = others.nth(i);
      if ((await o.getAttribute('aria-label')) === (await trigger.getAttribute('aria-label')))
        continue;
      expect(await centreHitsItself(page, o), `control #${i}`).toBeNull();
    }
  });

  test('compact card on a coarse pointer: every control keeps its own centre and a >=24px target', async ({
    browser,
  }) => {
    // Coarse pointer + compact density is where the signal chip, the dependency
    // and risk chips and the `···` menu sit side by side, each with its own
    // ≥44px pad (#4966 item 3). A hit in an overlap goes to the later-painted
    // pad, so the check is: every control's CENTRE resolves to itself.
    const ctx = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 820, height: 900 },
    });
    const page = await ctx.newPage();
    // The v1 Board card. v2 pads: shell-v2-pin-coverage.spec.ts.
    await pinShellV1(page);
    await page.addInitScript(() => localStorage.setItem('trueppm.board.density', 'compact'));
    const busy = Object.fromEntries(FIELDS.map((f, i) => [f.id, `value ${i}`]));
    await boot(page, [
      task('t-1', 'Busy Card', '1', {
        custom_fields: busy,
        predecessor_count: 2,
        is_blocked: true,
        linked_risks_count: 2,
        linked_risks_max_severity: 12,
      }),
    ]);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    await expect(page.getByRole('button', { name: /^Busy Card, \d/ })).toBeVisible({
      timeout: 10_000,
    });

    // At 820px the card's right edge starts past the viewport: scroll the board so
    // every control can be hit-tested (`elementFromPoint` is null off screen).
    await page.getByRole('button', { name: 'Actions for Busy Card' }).scrollIntoViewIfNeeded();

    // Scope: the card's own controls. The toolbar's 22px "Board view" switcher is a
    // different surface and out of this sweep.
    const controls = page
      .getByRole('button', { name: /^Busy Card, \d/ })
      .locator('xpath=ancestor::*[1]')
      .locator('button:visible');
    const n = await controls.count();
    expect(n).toBeGreaterThan(1);
    for (let i = 0; i < n; i++) {
      const c = controls.nth(i);
      const label = (await c.getAttribute('aria-label')) ?? (await c.textContent()) ?? `#${i}`;
      // The card's own open button is an inline title; the whole card also opens it.
      if (/^Busy Card, \d/.test(label)) continue;
      expect(await centreHitsItself(page, c), `control ${label}`).toBeNull();
      const m = await measure(c);
      expect(m.width, `${label} ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(24);
      expect(m.height, `${label} ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(24);
    }

    // Centres alone miss an edge overlap: side-by-side pads must be disjoint, or
    // the later-painted trigger takes the tap (web-rule 481).
    const spans: { label: string; from: number; to: number; y: number }[] = [];
    // The `···` menu is a sibling of the chip row, so it is added by name.
    const menu = page.getByRole('button', { name: 'Actions for Busy Card' });
    const padded = [...(await controls.all()), menu];
    for (const [i, c] of padded.entries()) {
      const label = (await c.getAttribute('aria-label')) ?? `#${i}`;
      if (/^Busy Card, \d/.test(label)) continue;
      const pad = await c.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const b = getComputedStyle(el, '::before');
        if (b.content === 'none') return null;
        const border = Number.parseFloat(getComputedStyle(el).borderLeftWidth) || 0;
        // `left`/`right` resolve against the padding box.
        return {
          from: r.left + border + Number.parseFloat(b.left),
          to: r.right - border - Number.parseFloat(b.right),
          y: r.top,
        };
      });
      if (pad) spans.push({ label, ...pad });
    }
    expect(spans.length, 'the card must render several padded triggers').toBeGreaterThan(1);
    // The menu must be on screen to be hit-tested, and own its whole box: no
    // neighbor's pad may reach into it from the left.
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect(await centreHitsItself(page, menu)).toBeNull();
    expect(spans.map((s) => s.label)).toContain('Actions for Busy Card');
    const owned = await measure(menu);
    expect(owned.width, JSON.stringify(owned)).toBeGreaterThanOrEqual(24);
    expect(owned.height, JSON.stringify(owned)).toBeGreaterThanOrEqual(24);
    const leftEdgeIsMine = await menu.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + 1, r.top + r.height / 2);
      return !!hit && el.contains(hit);
    });
    expect(leftEdgeIsMine).toBe(true);
    spans.sort((x, y) => x.from - y.from);
    for (let i = 1; i < spans.length; i++) {
      expect(
        spans[i].from,
        `${spans[i - 1].label} overlaps ${spans[i].label} ${JSON.stringify(spans)}`,
      ).toBeGreaterThanOrEqual(spans[i - 1].to);
    }
    await ctx.close();
  });

  test('board lane controls: 44px tall pads that do not overlap', async ({ page }) => {
    // The v1 lane header. v2 pads: shell-v2-pin-coverage.spec.ts.
    await pinShellV1(page);
    // The negative-inset pads these replaced measured 36-42px: an inset box is
    // `size - 2*border + 2*inset` (web-rule 330).
    await boot(page, [
      task('p-1', 'Phase One', '1', { is_summary: true }),
      task('t-1', 'Child Card', '1.1', { parent_id: 'p-1' }),
    ]);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    await expect(page.getByRole('button', { name: /^Child Card, \d/ })).toBeVisible({
      timeout: 10_000,
    });

    const check = async (control: Locator, minWidth = 43) => {
      await expect(control).toBeVisible();
      const m = await measure(control);
      const name = (await control.getAttribute('aria-label')) ?? '';
      // 1px tolerance: a pad centred on a half pixel resolves 43 or 44.
      expect(m.width, `${name} ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(minWidth);
      expect(m.height, `${name} ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(43);
    };
    // The chevron sits ~11px inside the lane header cell, which clips the left side
    // of its pad: 36px wide is what the layout allows (>= the 24px AA floor).
    await check(page.getByRole('button', { name: 'Collapse Phase One' }), 36);
    // Add-task and focus are 22px boxes 8px apart: each pad takes half the gap
    // (30x44, web-rule 481). Full-width pads let the later one take the earlier's edge.
    await check(page.getByRole('button', { name: 'Focus on Phase One' }), 29);
    const add = page.getByRole('button', { name: /^Add .* to Phase One/ });
    await check(add, 29);
    await add.click();
    await check(page.getByRole('button', { name: 'Stop adding to Phase One' }));
  });

  test('backlog rail collapse control measures a 44px target', async ({ page }) => {
    // The v1 Backlog rail. v2 pads: shell-v2-pin-coverage.spec.ts.
    await pinShellV1(page);
    await boot(page, [task('b-1', 'Parked Card', '1', { status: 'BACKLOG' })]);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    const collapse = page.getByRole('button', { name: 'Collapse backlog rail' });
    await expect(collapse).toBeVisible({ timeout: 10_000 });
    const m = await measure(collapse);
    // 1px tolerance: a pad centred on a half pixel resolves 43 or 44.
    expect(m.width, JSON.stringify(m)).toBeGreaterThanOrEqual(43);
    expect(m.height, JSON.stringify(m)).toBeGreaterThanOrEqual(43);
  });

  test('schedule task-ceiling banner dismiss: >=24px target, pad stays inside the banner', async ({
    page,
  }) => {
    // Past the 2,000-task ceiling so the banner renders (#3388).
    const many = Array.from({ length: 2005 }, (_, i) => task(`c-${i}`, `Task ${i}`, `${i + 1}`));
    await boot(page, many);
    // The default task mock ignores `page`/`page_size` and re-serves every row for each
    // of the ~11 page reads, so 2,005 tasks becomes ~22k rows to parse. Under the soak
    // job's 8 workers on 4 cores that overran the banner's wait. Serve real slices.
    await page.route('**/api/v1/tasks/**', async (route) => {
      const req = route.request();
      if (req.method() !== 'GET' || req.url().includes('/tasks/search/')) return route.fallback();
      const q = new URL(req.url()).searchParams;
      const size = Number(q.get('page_size') ?? many.length);
      const pageNo = Number(q.get('page') ?? 1);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: many.length,
          next: null,
          previous: null,
          results: many.slice((pageNo - 1) * size, pageNo * size),
        }),
      });
    });
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    const banner = page.getByTestId('schedule-task-ceiling-banner');
    await expect(banner).toBeVisible({ timeout: 20_000 });
    const dismiss = page.getByTestId('schedule-task-ceiling-banner-dismiss');

    const m = await measure(dismiss);
    expect(m.width, JSON.stringify(m)).toBeGreaterThanOrEqual(24);
    expect(m.height, JSON.stringify(m)).toBeGreaterThanOrEqual(24);

    // The pad must not poke above or below the banner it lives in (#4966 item 2).
    const b = await banner.boundingBox();
    expect(b).not.toBeNull();
    if (!b) return;
    const padTop = m.box.y - m.top;
    const padBottom = m.box.y + m.box.h + m.bottom;
    expect(padTop, JSON.stringify({ m, b })).toBeGreaterThanOrEqual(b.y);
    expect(padBottom, JSON.stringify({ m, b })).toBeLessThanOrEqual(b.y + b.height);
  });

  test('pending compact card: the accept control owns its box and no pad overlaps it', async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 820, height: 900 },
    });
    const page = await ctx.newPage();
    // The v1 card accepts in place; v2 accepts from the sprint card.
    await pinShellV1(page);
    await page.addInitScript(() => localStorage.setItem('trueppm.board.density', 'compact'));
    const busy = Object.fromEntries(FIELDS.map((f, i) => [f.id, `value ${i}`]));
    await boot(page, [
      task('t-1', 'Injected Card', '1', {
        custom_fields: busy,
        sprint: 'sprint-1',
        sprint_pending: true,
      }),
    ]);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    const accept = page.getByRole('button', { name: /^Accept Injected Card into the / });
    await expect(accept).toBeVisible({ timeout: 10_000 });
    const menu = page.getByRole('button', { name: 'Actions for Injected Card' });
    await menu.scrollIntoViewIfNeeded();

    const m = await measure(accept);
    expect(m.width, JSON.stringify(m)).toBeGreaterThanOrEqual(24);
    expect(m.height, JSON.stringify(m)).toBeGreaterThanOrEqual(24);
    expect(await centreHitsItself(page, accept)).toBeNull();
    expect(await centreHitsItself(page, menu)).toBeNull();

    // No chip-row control may sit under the accept control, and no pads may overlap.
    const chips = page
      .getByRole('button', { name: /^Injected Card, \d/ })
      .locator('xpath=ancestor::*[1]')
      .locator('> *');
    const acceptBox = (await accept.boundingBox())!;
    for (const chip of await chips.all()) {
      const box = await chip.boundingBox();
      if (!box) continue;
      expect(box.x + box.width, (await chip.textContent()) ?? '').toBeLessThanOrEqual(acceptBox.x);
    }
    const padSpan = (target: Locator) =>
      target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const b = getComputedStyle(el, '::before');
        if (b.content === 'none') return null;
        const border = Number.parseFloat(getComputedStyle(el).borderLeftWidth) || 0;
        return {
          from: r.left + border + Number.parseFloat(b.left),
          to: r.right - border - Number.parseFloat(b.right),
        };
      });
    const spans = [];
    for (const target of await page
      .getByRole('button', { name: /^Injected Card, \d/ })
      .locator('xpath=ancestor::*[1]')
      .locator('button:visible')
      .all()) {
      const label = (await target.getAttribute('aria-label')) ?? (await target.textContent()) ?? '';
      if (/^Injected Card, \d/.test(label)) continue;
      expect(await centreHitsItself(page, target), `control ${label}`).toBeNull();
      const size = await measure(target);
      expect(size.width, `${label} ${JSON.stringify(size)}`).toBeGreaterThanOrEqual(24);
      expect(size.height, `${label} ${JSON.stringify(size)}`).toBeGreaterThanOrEqual(24);
      const span = await padSpan(target);
      if (span) spans.push(span);
    }
    const menuSize = await measure(menu);
    expect(menuSize.width, JSON.stringify(menuSize)).toBeGreaterThanOrEqual(24);
    expect(menuSize.height, JSON.stringify(menuSize)).toBeGreaterThanOrEqual(24);
    expect(spans.length, 'the card must render at least one padded chip').toBeGreaterThan(0);
    for (const target of [accept, menu]) spans.push((await padSpan(target))!);
    spans.sort((a, b) => a.from - b.from);
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i].from, JSON.stringify(spans)).toBeGreaterThanOrEqual(spans[i - 1].to);
    }
    await ctx.close();
  });

  for (const coarse of [true, false]) {
    test(`pending card at default density, ${coarse ? 'coarse' : 'fine'} pointer: neither the title nor the menu pad reaches the accept control`, async ({
      browser,
    }) => {
      const ctx = await browser.newContext({
        hasTouch: coarse,
        isMobile: coarse,
        viewport: { width: coarse ? 820 : 1280, height: 900 },
      });
      const page = await ctx.newPage();
      // The v1 card accepts in place; v2 accepts from the sprint card.
      await pinShellV1(page);
      await boot(page, [
        task('t-1', 'Injected card with a title long enough to wrap onto a second row', '1', {
          sprint: 'sprint-1',
          sprint_pending: true,
        }),
      ]);
      await page.goto(`/projects/${PROJECT_ID}/board`);
      const accept = page.getByRole('button', { name: /^Accept Injected card .* into the / });
      await expect(accept).toBeVisible({ timeout: 10_000 });
      const menu = page.getByRole('button', { name: /^Actions for Injected card/ });
      await menu.scrollIntoViewIfNeeded();
      const title = page.getByRole('button', { name: /^Injected card .*, \d/ });

      const titleBox = (await title.boundingBox())!;
      const acceptBox = (await accept.boundingBox())!;
      expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(acceptBox.x);

      // The accept box is the accept control's from edge to edge: the later-painted
      // `···` pad must not take its right side (web-rule 481).
      const rightEdgeIsAccept = await accept.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.right - 1, r.top + r.height / 2);
        return !!hit && el.contains(hit);
      });
      expect(rightEdgeIsAccept).toBe(true);
      expect(await centreHitsItself(page, menu)).toBeNull();

      const padSpan = (target: Locator) =>
        target.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const b = getComputedStyle(el, '::before');
          const border = Number.parseFloat(getComputedStyle(el).borderLeftWidth) || 0;
          return {
            from: r.left + border + Number.parseFloat(b.left),
            to: r.right - border - Number.parseFloat(b.right),
          };
        });
      const menuSpan = await padSpan(menu);
      // On a fine pointer the accept pad keeps its full inset and sits under the
      // menu's box, so only the menu pad is held to the accept box there.
      const acceptEnd = coarse ? (await padSpan(accept)).to : acceptBox.x + acceptBox.width;
      expect(menuSpan.from).toBeGreaterThanOrEqual(acceptEnd);
      await ctx.close();
    });
  }

  test('backlog rail clear-search and card menu: measured 44px targets', async ({ page }) => {
    // The v1 Backlog rail. v2 pads: shell-v2-pin-coverage.spec.ts.
    await pinShellV1(page);
    // The search row only appears once there is a pile to sift (#1973).
    const pile = Array.from({ length: 15 }, (_, i) =>
      task(`b-${i}`, i === 0 ? 'Parked Card' : `Idea ${i}`, `${i + 1}`, { status: 'BACKLOG' }),
    );
    await boot(page, pile);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    const filter = page.getByRole('textbox', { name: 'Filter backlog ideas' });
    await expect(filter).toBeVisible({ timeout: 10_000 });
    await filter.fill('Park');
    const report: Record<string, unknown> = {};
    const clear = page.getByRole('button', { name: 'Clear backlog search' });
    report.clear = await measure(clear);
    const menu = page.getByRole('button', { name: /actions.*Parked Card/i });
    await menu.hover();
    report.menu = await measure(menu);
    for (const [name, m] of Object.entries(report) as [string, Extent][]) {
      expect(m.width, `${name} ${JSON.stringify(report)}`).toBeGreaterThanOrEqual(43);
      expect(m.height, `${name} ${JSON.stringify(report)}`).toBeGreaterThanOrEqual(43);
    }
  });

  test('mobile compose bar close: measured 44px target', async ({ page }) => {
    // The v1 compose bar. v2 pads: shell-v2-pin-coverage.spec.ts.
    await pinShellV1(page);
    await page.setViewportSize({ width: 390, height: 780 });
    await boot(page, [task('t-1', 'Only Card', '1')]);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    const close = page.getByRole('button', { name: 'Close compose bar' });
    await expect(close).toBeVisible({ timeout: 10_000 });
    const m = await measure(close);
    expect(m.width, JSON.stringify(m)).toBeGreaterThanOrEqual(43);
    expect(m.height, JSON.stringify(m)).toBeGreaterThanOrEqual(43);
  });

  test('schedule row open control on a coarse pointer: 44px wide and 40px tall', async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 1180, height: 820 },
    });
    const page = await ctx.newPage();
    await boot(page, [task('s-1', 'Row One', '1'), task('s-2', 'Row Two', '2')]);
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    const open = page.getByRole('button', { name: 'Open Row One' });
    await expect(open).toBeVisible({ timeout: 20_000 });
    const m = await measure(open);
    expect(m.width, JSON.stringify(m)).toBeGreaterThanOrEqual(43);
    // 40px in a 44px row: the name cell clips a pad, so the box itself is sized.
    expect(m.height, JSON.stringify(m)).toBeGreaterThanOrEqual(39);
    await ctx.close();
  });
});

test.describe('shell v2 Board targets (#4966)', () => {
  /** A tablet with a coarse pointer, above the phone breakpoint. */
  async function openOnTablet(browser: Browser) {
    const ctx = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 820, height: 900 },
    });
    const page = await ctx.newPage();
    await boot(page, [
      task('p-1', 'Phase One', '1', { is_summary: true }),
      task('t-1', 'Child Card', '1.1', { parent_id: 'p-1', can_delete: true }),
      task('b-1', 'Parked Card', '2', { status: 'BACKLOG' }),
    ]);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    await expect(page.locator('[data-board2-card="t-1"]')).toBeVisible({ timeout: 10_000 });
    return { ctx, page };
  }

  /** 43 allows a half-pixel centre. */
  async function expect44px(control: Locator) {
    await expect(control).toBeVisible();
    const m = await measure(control);
    expect(m.width, JSON.stringify(m)).toBeGreaterThanOrEqual(43);
    expect(m.height, JSON.stringify(m)).toBeGreaterThanOrEqual(43);
  }

  test('coarse pointer: lane and backlog controls measure 44px', async ({ browser }) => {
    const { ctx, page } = await openOnTablet(browser);
    await expect44px(page.getByRole('button', { name: 'Add a card to Phase One' }));
    await expect44px(
      page.getByRole('heading', { level: 2 }).getByRole('button', { name: /Phase One/ }),
    );
    await expect44px(page.getByRole('button', { name: /^(Backlog|Not started), \d+ items?$/ }));
    await ctx.close();
  });

  // The previous Board's card menu measures 44px (the backlog card menu test above).
  test('coarse pointer: the card menu measures 44px', async ({ browser }) => {
    const { ctx, page } = await openOnTablet(browser);
    await expect44px(page.getByRole('button', { name: 'Actions for Child Card' }));
    await ctx.close();
  });
});
