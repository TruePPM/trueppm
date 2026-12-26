/**
 * Loads the code for likely next pages in the background (#5543), so their first
 * visit renders without a skeleton (see `src/lib/preloadableLazy.ts`).
 *
 * The rules keep it from costing the page being read: nothing starts until the
 * window has loaded and {@link STARTUP_DELAY_MS} more has passed, chunks load one
 * at a time in browser idle time, and nothing loads on data saver, 2G or offline.
 * Only the signed-in shells call {@link useRoutePreload}, so the login and public
 * share pages never start it.
 */
import { useEffect } from 'react';
import { preloadEntries, type PreloadEntry, type PreloadGroup } from '@/lib/preloadableLazy';

/** Quiet time after window `load`, for the first route's own chunk and queries. */
export const STARTUP_DELAY_MS = 1500;

/** Gap between chunks where `requestIdleCallback` is missing (Safari). */
export const IDLE_FALLBACK_MS = 300;

/** Set on `<html>`: `loading` while the queue runs, `idle` once it has drained. */
export const PRELOAD_STATE_ATTR = 'data-route-preload';

// The pages beside the one being read (a project's or program's tabs, the other
// workspace settings pages) are a likelier next click than the shell's.
const PRIORITY: readonly PreloadGroup[] = [
  'project',
  'program',
  'workspace-settings',
  'shell',
  'workspace-admin',
];

const mounted = new Map<PreloadGroup, number>();
const attempted = new Set<PreloadEntry>();
let started = false;
let queued = false;
// Bumped by the test reset so a callback scheduled before it does nothing.
let generation = 0;

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

/** False on data saver, a 2G connection or offline. */
export function preloadAllowed(): boolean {
  if (navigator.onLine === false) return false;
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (connection?.saveData) return false;
  return !connection?.effectiveType?.endsWith('2g');
}

function nextEntry(): PreloadEntry | undefined {
  for (const group of PRIORITY) {
    if (!mounted.get(group)) continue;
    const found = preloadEntries().find(
      (e) => e.group === group && !attempted.has(e) && !e.isLoaded() && (e.when?.() ?? true),
    );
    if (found) return found;
  }
  return undefined;
}

function whenIdle(run: () => void): void {
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run);
  else window.setTimeout(run, IDLE_FALLBACK_MS);
}

function afterStartup(run: () => void): void {
  const settle = () => window.setTimeout(run, STARTUP_DELAY_MS);
  if (document.readyState === 'complete') settle();
  else window.addEventListener('load', settle, { once: true });
}

function schedule(): void {
  if (queued || !preloadAllowed()) return;
  queued = true;
  const at = generation;
  const step = async () => {
    if (at !== generation) return;
    const entry = preloadAllowed() ? nextEntry() : undefined;
    if (entry) {
      attempted.add(entry);
      document.documentElement.setAttribute(PRELOAD_STATE_ATTR, 'loading');
      // Never rejects; a failure is not cached, so the real visit loads it again.
      await entry.preload();
      if (at !== generation) return;
    }
    queued = false;
    // Loading a page can declare its own panels, so ask again after each one.
    if (nextEntry()) schedule();
    else document.documentElement.setAttribute(PRELOAD_STATE_ATTR, 'idle');
  };
  const runWhenIdle = () => whenIdle(() => void step());
  if (started) runWhenIdle();
  else {
    afterStartup(() => {
      started = true;
      runWhenIdle();
    });
  }
}

// Back online: whatever failed or was skipped gets another turn.
function onOnline(): void {
  attempted.clear();
  schedule();
}

/**
 * Asks for a shell's pages to be loaded in the background while it is mounted.
 *
 * @param group What is open (the app shell, a project, a program or the
 *   workspace settings) or who is signed in (a workspace admin).
 * @param enabled False asks for nothing (e.g. a viewer who cannot use the group).
 */
export function useRoutePreload(group: PreloadGroup, enabled = true): void {
  useEffect(() => {
    if (!enabled) return undefined;
    mounted.set(group, (mounted.get(group) ?? 0) + 1);
    window.addEventListener('online', onOnline);
    schedule();
    return () => {
      mounted.set(group, (mounted.get(group) ?? 1) - 1);
    };
  }, [group, enabled]);
}

/** Test seam: forgets mounted shells and progress. */
export function resetRoutePreloadForTests(): void {
  generation += 1;
  mounted.clear();
  attempted.clear();
  started = false;
  queued = false;
  window.removeEventListener('online', onOnline);
  document.documentElement.removeAttribute(PRELOAD_STATE_ATTR);
}
