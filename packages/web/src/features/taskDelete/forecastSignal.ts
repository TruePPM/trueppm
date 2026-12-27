/**
 * Tells whoever waits on a recalculation that one finished, and where it put the
 * project finish. The delete toast is the listener; it outlives the page that made
 * the delete, so it cannot read this from a component.
 */
type Listener = (finish: string | null, previous: string | null) => void;

const listeners = new Map<string, Set<Listener>>();
const lastFinish = new Map<string, string>();

export function announceForecast(projectId: string, finish: string | null): void {
  const previous = lastFinish.get(projectId) ?? null;
  if (finish) lastFinish.set(projectId, finish);
  for (const listener of [...(listeners.get(projectId) ?? [])]) listener(finish, previous);
}

/** Runs `listener` on the next recalculation only. Returns a cancel function. */
export function onNextForecast(projectId: string, listener: Listener): () => void {
  const set = listeners.get(projectId) ?? new Set<Listener>();
  listeners.set(projectId, set);
  const once: Listener = (...args) => {
    set.delete(once);
    listener(...args);
  };
  set.add(once);
  return () => set.delete(once);
}
