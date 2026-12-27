/**
 * A closed drawer or sheet can stay mounted with its `aria-modal`: slid out of view
 * under `aria-hidden`, or as the phone twin of an open desktop drawer.
 */
function isShown(el: Element): boolean {
  if (el.closest('[aria-hidden="true"]')) return false;
  // jsdom has no layout, and no `checkVisibility`.
  return (
    typeof el.checkVisibility !== 'function' || el.checkVisibility({ visibilityProperty: true })
  );
}

/**
 * Reports whether a key press belongs to an open dialog rather than to a
 * document-level key handler of the page behind it.
 *
 * Every key belongs to a modal dialog while one is open, wherever focus is. In a
 * dialog that is not modal (the task drawer, a confirm popover) only the keys pressed
 * inside it do, and not Escape: that still has to end a mode running on the page. An
 * open menu counts as such a dialog.
 *
 * The target is checked as well as the document because an earlier listener may have
 * closed the dialog on this same press, and a detached node keeps its ancestors.
 *
 * @param e - The `keydown` event to test.
 * @returns `true` when a page-level handler must leave the key alone.
 */
export function isDialogKey(e: KeyboardEvent): boolean {
  if ([...document.querySelectorAll('[aria-modal="true"]')].some(isShown)) return true;
  if (!(e.target instanceof Element)) return false;
  if (e.target.closest('[aria-modal="true"]')) return true;
  return e.key !== 'Escape' && e.target.closest('[role="dialog"], [role="menu"]') !== null;
}
