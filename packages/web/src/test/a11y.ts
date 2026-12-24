/* global process -- vitest drops console output from an afterAll hook, so write stderr. */
import axe from 'axe-core';
import { act } from '@testing-library/react';
import { afterAll, afterEach, expect, vi } from 'vitest';

/**
 * Component-level axe (#2211): the mid-layer under the route scans in
 * `e2e/a11y.spec.ts`, for states a route scan never reaches (dialogs, popovers,
 * error and empty states). Same WCAG 2.1 A/AA tag set as `e2e/fixtures/a11y.ts`;
 * every impact level fails, because a single component has no inherited debt.
 *
 * Call it on an attached element once the state under test has rendered. It
 * defaults to `document.body` so that portaled dialogs and popovers are included.
 */
export async function expectNoAxeViolations(context: Element = document.body): Promise<void> {
  // In `act`: queries fired on open can settle while axe is running.
  await act(() => runAxe(context));
}

async function runAxe(context: Element): Promise<void> {
  const results = await axe.run(context, {
    // Skips building selectors for passing nodes: jsdom's selector engine throws
    // on one derived from an attribute that itself contains quotes.
    resultTypes: ['violations'],
    runOnly: {
      type: 'tag',
      values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
    },
    rules: {
      // Needs real layout and computed colors, which the unit DOM does not have;
      // contrast is enforced in the browser by `e2e/a11y.spec.ts`.
      'color-contrast': { enabled: false },
    },
  });
  // `aria-dialog-name` is tagged best-practice only, so the tag filter above
  // skips it (#3545). It guards the class this layer exists for: run it too.
  const dialogNames = await axe.run(context, {
    resultTypes: ['violations'],
    runOnly: { type: 'rule', values: ['aria-dialog-name'] },
  });
  const summary = [...results.violations, ...dialogNames.violations].map(
    (v) =>
      `[${v.impact}] ${v.id}: ${v.help} -> ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
  );
  if (summary.length > 0) {
    throw new Error(`axe violations:\n${summary.join('\n')}`);
  }
}

const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"]';
/** Bounds the cost on large files; each distinct DOM is only audited once. */
const MAX_AUDITS_PER_FILE = 25;

/**
 * Call once at the top level of a component test file (#2211): after every test
 * that ends with a dialog, menu or popover open, run axe over `document.body`, so the
 * open, error, pending and confirm states the file already drives are all
 * audited. The file fails if no test ever left one open, so the layer cannot
 * pass without having looked at anything.
 *
 * @param selector What counts as "open". Override for a popover that is not a dialog.
 */
export function auditDialogsAfterEach(selector: string = DIALOG_SELECTOR): void {
  const seen = new Set<string>();
  const skipped = new Set<string>();

  afterEach(async () => {
    if (!document.querySelector(selector)) return;
    // `useId` values differ per render and would defeat the de-duplication.
    const snapshot = document.body.innerHTML.replace(/_r_\w+_|:r\w+:/g, '');
    if (seen.has(snapshot)) return;
    if (seen.size >= MAX_AUDITS_PER_FILE) {
      skipped.add(snapshot);
      return;
    }
    seen.add(snapshot);
    // axe waits on real timers; a test that faked them would hang here.
    vi.useRealTimers();
    // Soft, so that the cleanup hooks which run after this one are not skipped.
    let failure = '';
    try {
      await expectNoAxeViolations();
    } catch (error) {
      failure = String(error);
    }
    expect.soft(failure).toBe('');
  }, 30_000);

  afterAll(() => {
    // Said out loud: a file over the cap is only partly audited.
    if (skipped.size > 0) {
      process.stderr.write(
        `auditDialogsAfterEach: ${expect.getState().testPath ?? 'this file'} hit the cap of ` +
          `${MAX_AUDITS_PER_FILE} audits; ${skipped.size} distinct DOMs were NOT audited\n`,
      );
    }
    // A `-t` run may legitimately select no test that opens anything.
    const worker = (globalThis as { __vitest_worker__?: { config?: { testNamePattern?: RegExp } } })
      .__vitest_worker__;
    if (seen.size === 0 && !worker?.config?.testNamePattern) {
      throw new Error(`auditDialogsAfterEach: no test left ${selector} open, nothing was audited`);
    }
  });
}

/**
 * A render container for a lone task row (#2211): `render(<Row />, { container: treegridHost() })`.
 * A `role="row"` outside a grid fails axe for a reason the product does not have.
 */
export function treegridHost(): HTMLElement {
  const host = document.createElement('div');
  host.setAttribute('role', 'treegrid');
  host.setAttribute('aria-label', 'Tasks');
  return document.body.appendChild(host);
}
