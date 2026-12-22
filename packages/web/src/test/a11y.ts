import axe from 'axe-core';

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
  const results = await axe.run(context, {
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
