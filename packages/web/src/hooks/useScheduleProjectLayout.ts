import { useCallback, useMemo, useState } from 'react';
import { useCurrentUser } from './useCurrentUser';
import { useDemoMode } from './useDemoMode';

/** What one person left the Schedule at on one project. Absent means never set. */
interface ScheduleLayout {
  taskWidth?: number;
  pxPerDay?: number;
}

export interface UseScheduleProjectLayoutResult {
  /** True once the stored layout can be read; a zoom seeded before that would be a guess. */
  isReady: boolean;
  /** The task-name width the divider was dragged to here, or null. */
  taskWidth: number | null;
  /** Remember the divider. Returns false when there is nobody to remember it for. */
  setTaskWidth: (px: number) => boolean;
  /** Read on demand, not state: the zoom changes many times a second while pinching. */
  readPxPerDay: () => number | null;
  writePxPerDay: (pxPerDay: number) => void;
}

/**
 * The read-only demo's layouts. Its login is shared, so a stored layout would be the
 * last visitor's (web rule 431); this lasts for the page session and goes with it.
 */
const sessionLayouts = new Map<string, ScheduleLayout>();

const storageKey = (key: string) => `trueppm.schedule.layout.${key}`;

const positive = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;

function read(key: string, isSession: boolean): ScheduleLayout {
  if (isSession) return sessionLayouts.get(key) ?? {};
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey(key)) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null) return {};
    // Field by field: a hand-edited value must not become a NaN width or zoom.
    const raw = parsed as Record<string, unknown>;
    return { taskWidth: positive(raw.taskWidth), pxPerDay: positive(raw.pxPerDay) };
  } catch {
    return {};
  }
}

function write(key: string, isSession: boolean, patch: ScheduleLayout): void {
  const next = { ...read(key, isSession), ...patch };
  if (isSession) {
    sessionLayouts.set(key, next);
    return;
  }
  try {
    window.localStorage.setItem(storageKey(key), JSON.stringify(next));
  } catch {
    // Quota or disabled storage: the width still holds in state for this visit.
  }
}

/**
 * The Schedule's divider and zoom, remembered per user and project (#4503).
 *
 * Column widths other than the task name stay shared across projects
 * (`useColumnWidths`): those say how wide a date is, while the divider and the zoom
 * depend on how long this plan's names and span are.
 */
export function useScheduleProjectLayout(
  projectId: string | null | undefined,
): UseScheduleProjectLayoutResult {
  const { user, isLoading } = useCurrentUser();
  const { isDemoReadOnly } = useDemoMode();
  const key = user && projectId ? `${user.id}.${projectId}` : null;
  // Tagged with its key, so switching projects cannot carry a width across.
  const [dragged, setDragged] = useState<{ key: string; px: number } | null>(null);
  const storedWidth = useMemo(
    () => (key ? read(key, isDemoReadOnly).taskWidth : undefined),
    [key, isDemoReadOnly],
  );

  const setTaskWidth = useCallback(
    (px: number) => {
      if (!key) return false;
      setDragged({ key, px });
      write(key, isDemoReadOnly, { taskWidth: px });
      return true;
    },
    [key, isDemoReadOnly],
  );
  const readPxPerDay = useCallback(
    () => (key ? (read(key, isDemoReadOnly).pxPerDay ?? null) : null),
    [key, isDemoReadOnly],
  );
  const writePxPerDay = useCallback(
    (pxPerDay: number) => {
      if (key) write(key, isDemoReadOnly, { pxPerDay });
    },
    [key, isDemoReadOnly],
  );

  return {
    isReady: !isLoading,
    taskWidth: (dragged?.key === key ? dragged?.px : storedWidth) ?? null,
    setTaskWidth,
    readPxPerDay,
    writePxPerDay,
  };
}
