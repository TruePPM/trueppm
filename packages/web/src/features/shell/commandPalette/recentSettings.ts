/**
 * Recently visited settings sections for the cold ⌘K palette (#2325).
 *
 * Client-side only: the store holds palette item ids, never labels, so a recent
 * row is resolved against the sections the user can open right now. A section
 * that was removed or is no longer permitted simply does not resolve. Keyed by
 * user id so a shared browser never shows one person's history to the next.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';

const KEY_PREFIX = 'trueppm:recent-settings:';
/** Ids kept. More than are shown: entries of other projects do not resolve here. */
const STORE_LIMIT = 20;
export const RECENT_SETTINGS_SHOWN = 5;

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The stored JSON, as a string so it is a stable external-store snapshot. */
function readRaw(userId: string | undefined): string {
  if (!userId) return '[]';
  try {
    return window.localStorage.getItem(`${KEY_PREFIX}${userId}`) ?? '[]';
  } catch {
    return '[]';
  }
}

function parseIds(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function readRecentSettings(userId: string | undefined): string[] {
  return parseIds(readRaw(userId));
}

/**
 * The stored ids, re-rendering on every write. A one-off read is not enough: the
 * URL changes before React commits the new location, so ⌘K can open (and read)
 * before the effect below has recorded the section just visited.
 */
export function useRecentSettingIds(userId: string | undefined): string[] {
  const raw = useSyncExternalStore(subscribe, () => readRaw(userId));
  return useMemo(() => parseIds(raw), [raw]);
}

export function recordRecentSettings(userId: string, itemId: string): void {
  try {
    const next = [itemId, ...readRecentSettings(userId).filter((id) => id !== itemId)];
    window.localStorage.setItem(
      `${KEY_PREFIX}${userId}`,
      JSON.stringify(next.slice(0, STORE_LIMIT)),
    );
    listeners.forEach((listener) => listener());
  } catch {
    // Storage unavailable — the palette just shows no recents.
  }
}

/**
 * The palette item id for the settings section a location points at, or null.
 * `projectId` / `programId` are the resolved UUIDs (the URL may carry a key).
 */
export function settingsVisitId(
  pathname: string,
  hash: string,
  projectId: string | undefined,
  programId: string | undefined,
): string | null {
  const section = hash.replace(/^#/, '');
  const path = pathname.replace(/\/$/, '');
  if (path.startsWith('/me/settings/')) return `settings:me:${path}`;
  if (path === '/settings') return section ? `settings:ws:${section}` : null;
  if (path.startsWith('/settings/')) {
    // Tool routes (`/settings/observability`, `/settings/health/retention`) are
    // named after their rail section.
    const segments = path.split('/').slice(2);
    const tool = segments[1] === 'retention' ? 'retention' : segments[0];
    return `settings:ws:${tool}`;
  }
  if (!section || !path.endsWith('/settings')) return null;
  if (path.startsWith('/projects/') && projectId) {
    return `settings:project:${projectId}:${section}`;
  }
  if (path.startsWith('/programs/') && programId) {
    return `settings:program:${programId}:${section}`;
  }
  return null;
}

/**
 * Record each settings section the user lands on, however they got there: the
 * rail and the palette both put the section in the URL. Scroll-spy does not, so
 * scrolling past a section records nothing.
 */
export function useRecordSettingsVisits(
  userId: string | undefined,
  projectId: string | undefined,
  programId: string | undefined,
): void {
  const { pathname, hash } = useLocation();
  useEffect(() => {
    if (!userId) return;
    const id = settingsVisitId(pathname, hash, projectId, programId);
    if (id) recordRecentSettings(userId, id);
  }, [userId, pathname, hash, projectId, programId]);
}
