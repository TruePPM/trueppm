import { useLayoutEffect, useState } from 'react';
import { useDebounced } from '@/hooks/useKeyCheck';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { useViewConfigUrl } from '@/hooks/useViewConfigUrl';
import { hasStoredViewMode, useScheduleStore } from '@/stores/scheduleStore';
import { parseZoomParam, ZOOM_URL_DEBOUNCE_MS } from './zoomParam';

interface UseScheduleViewUrlOptions {
  projectId: string | null;
  /** The classic Schedule neither reads nor writes these keys. */
  enabled: boolean;
  /**
   * Nothing is written before the chart has a scale. That commit is always later than the
   * mount pass, whose one-shot writers (the display-filter mirror, the `?import=` and
   * `?author=` strips) a write from here would otherwise overwrite.
   */
  hasScale: boolean;
  /** The reader's own stored zoom for this project. */
  readPxPerDay: () => number | null;
}

/**
 * Carries the Schedule's layout (`?layout=`) and zoom (`?zoom=`) in the URL (#3886). A
 * value from a link applies to the visit and is not saved as the reader's own. A key is
 * written only once it was chosen (by a link or a stored preference), so an untouched
 * visit keeps a clean address. Both live in the schedule store, which the canvas engine
 * writes to, so the URL mirrors them here instead of being their store.
 *
 * Returns the zoom the link asked for, which the opening framing uses over the stored one.
 */
export function useScheduleViewUrl({
  projectId,
  enabled,
  hasScale,
  readPxPerDay,
}: UseScheduleViewUrlOptions): number | null {
  const [searchParams] = usePageSearchParams();
  const [link, setLink] = useState(() => ({
    projectId,
    layout: enabled ? searchParams.get('layout') : null,
    zoom: enabled ? parseZoomParam(searchParams.get('zoom')) : null,
  }));
  const linked = link.projectId === projectId;
  // Leaving the linked project ends the visit for good: coming back is a new one.
  if (!linked && (link.layout !== null || link.zoom !== null)) {
    setLink({ ...link, layout: null, zoom: null });
  }

  // The store outlives this page, so the link's layout is taken back on the way out.
  const linkedLayout = linked ? link.layout : null;
  useLayoutEffect(() => {
    if (linkedLayout !== 'grid' && linkedLayout !== 'timeline') return;
    useScheduleStore.getState().visitViewMode(linkedLayout);
    return () => useScheduleStore.getState().endViewVisit();
  }, [linkedLayout]);

  const viewMode = useScheduleStore((s) => s.viewMode);
  const settled = useDebounced(
    useScheduleStore((s) => s.pxPerDay),
    ZOOM_URL_DEBOUNCE_MS,
  );
  const active = enabled && hasScale;
  const writeLayout = active && ((linked && link.layout !== null) || hasStoredViewMode());
  // The store still holds a default, or the last project's zoom, until the opening framing
  // has applied the linked or remembered one. A zoom the reader makes is remembered at once,
  // so a settled zoom that is neither has not been chosen by anybody.
  const isSettledAt = (px: number | null) => px !== null && Math.abs(px - settled) < 0.001;
  const writeZoom =
    active && (isSettledAt(linked ? link.zoom : null) || isSettledAt(readPxPerDay()));
  useViewConfigUrl({
    layout: writeLayout ? viewMode : undefined,
    zoom: writeZoom ? String(Number(settled.toFixed(3))) : undefined,
  });

  return linked ? link.zoom : null;
}
