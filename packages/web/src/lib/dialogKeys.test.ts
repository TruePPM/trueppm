import { afterEach, describe, expect, it } from 'vitest';
import { isDialogKey, isModalOpen } from './dialogKeys';

afterEach(() => {
  document.body.innerHTML = '';
  document.head.querySelectorAll('style').forEach((s) => s.remove());
});

describe('isModalOpen', () => {
  it('is false with no dialog, and with a dialog that is not modal', () => {
    expect(isModalOpen()).toBe(false);
    document.body.innerHTML = '<div role="dialog" aria-modal="false"></div>';
    expect(isModalOpen()).toBe(false);
  });

  it('is true for a shown modal, at any depth', () => {
    document.body.innerHTML = '<main><section><div aria-modal="true"></div></section></main>';
    expect(isModalOpen()).toBe(true);
  });

  it.each([
    ['aria-hidden on itself', '<div aria-modal="true" aria-hidden="true"></div>'],
    ['aria-hidden on an ancestor', '<div aria-hidden="true"><div aria-modal="true"></div></div>'],
    ['display: none on itself', '<div aria-modal="true" style="display: none"></div>'],
    [
      'display: none on an ancestor',
      '<div style="display: none"><p><b aria-modal="true"></b></p></div>',
    ],
    ['visibility: hidden on itself', '<div aria-modal="true" style="visibility: hidden"></div>'],
    [
      'visibility: hidden on an ancestor',
      '<div style="visibility: hidden"><p><b aria-modal="true"></b></p></div>',
    ],
  ])('ignores a modal hidden by %s', (_how, html) => {
    document.body.innerHTML = html;
    expect(document.querySelector('[aria-modal="true"]')).not.toBeNull();
    expect(isModalOpen()).toBe(false);
  });

  it('ignores a modal that a stylesheet hides', () => {
    const style = document.createElement('style');
    style.textContent = '.phone-only { display: none; }';
    document.head.append(style);
    document.body.innerHTML = '<div aria-modal="true" class="phone-only"></div>';
    expect(isModalOpen()).toBe(false);
  });

  it('finds the open modal among closed and hidden ones', () => {
    document.body.innerHTML =
      '<div aria-modal="true" aria-hidden="true"></div>' +
      '<div aria-modal="true" style="display: none"></div>' +
      '<div aria-modal="true"></div>';
    expect(isModalOpen()).toBe(true);
  });
});

describe('isDialogKey', () => {
  it('leaves the page its keys while only the hidden phone twin is modal', () => {
    document.body.innerHTML = '<div aria-modal="true" style="display: none"></div>';
    expect(isDialogKey(new KeyboardEvent('keydown', { key: 'Enter' }))).toBe(false);
  });
});
