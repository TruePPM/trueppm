import { toast } from '@/components/Toast';
import { OFFLINE_WRITE_REFUSAL } from '@/lib/writeRefusal';

const REFUSAL_MS = 10_000;

/** Added where the refused Undo is shown again, so the user knows it is not lost. */
export const UNDO_RETURNS = 'Undo comes back when you reconnect.';

/**
 * Says so and returns true when offline; a write checks this before it sends anything.
 *
 * @param note - what happens next, when the caller offers the act again.
 */
export function refusedOffline(note?: string): boolean {
  if (navigator.onLine) return false;
  const { message } = OFFLINE_WRITE_REFUSAL;
  toast.error(note ? `${message} ${note}` : message, REFUSAL_MS);
  return true;
}

/**
 * The press handler for a toast's Undo that writes to the server (#5618). Offline, a
 * mutation is paused and sent later, unseen, so the press is refused instead.
 * Pressing closes the toast, so `offer` shows it again when the connection returns:
 * a phone has no other way back to the Undo.
 *
 * @param undo - the write.
 * @param offer - shows the toast again with the handler it is given.
 * @param local - true when this Undo needs no server, such as discarding a queued entry.
 */
export function whenOnline(
  undo: () => void,
  offer: (onClick: () => void) => void,
  local = false,
): () => void {
  const press = () => {
    if (local || !refusedOffline(UNDO_RETURNS)) {
      undo();
      return;
    }
    window.addEventListener('online', () => offer(press), { once: true });
  };
  return press;
}
