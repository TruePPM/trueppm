/**
 * A closed drawer or sheet can stay mounted with its `aria-modal`: slid out of view
 * under `aria-hidden`, or as the phone twin of an open desktop drawer.
 */
function isShown(el: Element): boolean {
  if (el.closest('[aria-hidden="true"]')) return false;
  // Computed style rather than `checkVisibility` (absent in jsdom and older Safari) or a
  // measured box (always empty in a DOM without layout). `visibility` is inherited, so
  // the element answers for its ancestors; `display` is not, so each one is asked.
  if (getComputedStyle(el).visibility === 'hidden') return false;
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (getComputedStyle(node).display === 'none') return false;
  }
  return true;
}

/**
 * Reports whether a modal dialog is on screen, so a page-level shortcut must stay quiet.
 *
 * Always ask this instead of querying `[aria-modal="true"]`: the attribute alone also
 * matches the closed drawers and the hidden phone twin that most project views keep
 * mounted, which turns the shortcut off for good.
 *
 * @returns `true` while at least one `aria-modal="true"` element is shown.
 */
export function isModalOpen(): boolean {
  return [...document.querySelectorAll('[aria-modal="true"]')].some(isShown);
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
  if (isModalOpen()) return true;
  if (!(e.target instanceof Element)) return false;
  if (e.target.closest('[aria-modal="true"]')) return true;
  return e.key !== 'Escape' && e.target.closest('[role="dialog"], [role="menu"]') !== null;
}
