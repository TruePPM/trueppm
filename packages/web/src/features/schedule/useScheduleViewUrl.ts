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
  /** Nothing is written before the chart has a scale; until then the zoom is a default. */
  hasScale: boolean;
  /** The reader's own stored zoom for this project. */
  readPxPerDay: () => number | null;
}

/**
 * Carries the Schedule's layout (`?layout=`) and zoom (`?zoom=`) in the URL (#3886). A
 * value from a link applies to the visit and is not saved as the reader's own. A key is
 * written only once it was chosen (by a link or a stored preference), so an untouched
 * visit keeps a clean address.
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
  const [link] = useState(() => ({
    projectId,
    layout: enabled ? searchParams.get('layout') : null,
    zoom: enabled ? parseZoomParam(searchParams.get('zoom')) : null,
  }));
  const linked = link.projectId === projectId;

  // Set without `setViewMode`, which would save the link's choice as the reader's.
  useLayoutEffect(() => {
    if (link.layout === 'grid' || link.layout === 'timeline') {
      useScheduleStore.setState({ viewMode: link.layout });
    }
  }, [link]);

  const viewMode = useScheduleStore((s) => s.viewMode);
  const settled = useDebounced(
    useScheduleStore((s) => s.pxPerDay),
    ZOOM_URL_DEBOUNCE_MS,
  );
  const writeLayout = enabled && ((linked && link.layout !== null) || hasStoredViewMode());
  const writeZoom =
    enabled &&
    hasScale &&
    settled > 0 &&
    ((linked && link.zoom !== null) || readPxPerDay() !== null);
  useViewConfigUrl({
    layout: writeLayout ? viewMode : undefined,
    zoom: writeZoom ? String(Number(settled.toFixed(3))) : undefined,
  });

  return linked ? link.zoom : null;
}
