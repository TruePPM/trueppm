/**
 * useScheduleLegendCollapsed — Schedule view legend overlay visibility (#474,
 * ADR-0064; toolbar toggle added #3614).
 *
 * Persists whether the floating legend on the Gantt canvas is open or closed.
 * `collapsed` lives in a MODULE-level external store rather than local
 * `useState` because two independent consumers — the toolbar's "Legend"
 * button (`ScheduleLegendToggle`) and the legend panel's own close control
 * (`ScheduleLegend`) — read and write the SAME boolean and must stay in sync
 * within one tab. A `StorageEvent` cannot do that on its own: it never fires
 * in the document that made the write, only in *other* tabs. This follows the
 * subscriber + `useSyncExternalStore` shape `lib/featureFlags.ts` uses for the
 * identical problem. State is per-browser via localStorage and synchronized
 * across tabs via the StorageEvent.
 *
 * Default (#5358): closed. The panel floats over the timeline, so opening it
 * unasked hides the bars the user came for. Only a stored explicit "open"
 * choice shows it.
 */
import { useCallback, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'trueppm.schedule.legend.collapsed.v1';
const subscribers = new Set<() => void>();

function notifySubscribers(): void {
  for (const cb of subscribers) cb();
}

function subscribe(cb: () => void): () => void {
  subscribers.add(cb);
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) cb();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    subscribers.delete(cb);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

function getSnapshot(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function getServerSnapshot(): boolean {
  return true;
}

function write(collapsed: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(collapsed));
  } catch {
    /* localStorage unavailable — degrade silently to in-memory state */
  }
  notifySubscribers();
}

export function useScheduleLegendCollapsed(): {
  collapsed: boolean;
  toggle: () => void;
  setCollapsed: (next: boolean) => void;
} {
  const collapsed = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const toggle = useCallback(() => {
    write(!collapsed);
  }, [collapsed]);

  const setCollapsed = useCallback((next: boolean) => {
    write(next);
  }, []);

  return { collapsed, toggle, setCollapsed };
}
