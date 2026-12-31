import { toast } from '@/components/Toast';
import { OFFLINE_WRITE_REFUSAL } from '@/lib/writeRefusal';

const REFUSAL_MS = 10_000;

/** Says so and returns true when offline; a write checks this before it sends anything. */
export function refusedOffline(): boolean {
  if (navigator.onLine) return false;
  toast.error(OFFLINE_WRITE_REFUSAL.message, REFUSAL_MS);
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
    if (local || !refusedOffline()) {
      undo();
      return;
    }
    window.addEventListener('online', () => offer(press), { once: true });
  };
  return press;
}
