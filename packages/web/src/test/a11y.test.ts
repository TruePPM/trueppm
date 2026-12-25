import { afterEach, describe, expect, it } from 'vitest';
import { expectNoAxeViolations } from './a11y';

// The controls for the component-axe matcher: without these, a matcher that
// silently scanned nothing would turn every caller green.
describe('expectNoAxeViolations (#2211)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('passes a named dialog with a named button', async () => {
    document.body.innerHTML =
      '<div role="dialog" aria-label="Rename"><button type="button">Save</button></div>';
    await expect(expectNoAxeViolations()).resolves.toBeUndefined();
  });

  it('fails an unnamed button', async () => {
    document.body.innerHTML = '<button type="button"></button>';
    await expect(expectNoAxeViolations()).rejects.toThrow(/button-name/);
  });

  it('fails an unnamed dialog (best-practice rule enabled explicitly)', async () => {
    document.body.innerHTML = '<div role="dialog"><button type="button">Save</button></div>';
    await expect(expectNoAxeViolations()).rejects.toThrow(/aria-dialog-name/);
  });
});
