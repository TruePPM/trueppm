import type { Task } from '@/types';

/**
 * Whether F8 / Shift+F8 should stop on `task` for a reason that began with a paste:
 * nobody has given it a duration, or its Owner cell matched nobody on the roster
 * (#3033). One predicate, one key: the documented F8 wording is "a row that needs
 * attention", and a binding per paste warning would add a key per warning.
 *
 * The duration half reads the server's `durationIsPlaceholder` (#2760), so it still
 * works after the receipt is dismissed, after a reload, and for a collaborator who
 * did not paste, and it stops as soon as someone sets a duration. `needsDurationIds`
 * (this session's last paste) only covers a row whose server answer has not arrived.
 *
 * The dropped-owner half has no server fact behind it, so it lasts as long as the
 * receipt does.
 */
export function rowNeedsPasteAttention(
  task: Task,
  needsDurationIds: ReadonlySet<string>,
  droppedOwnerIds: ReadonlySet<string>,
): boolean {
  return (
    droppedOwnerIds.has(task.id) || (task.durationIsPlaceholder ?? needsDurationIds.has(task.id))
  );
}
