import { useCallback, useEffect } from 'react';
import { toast } from '@/components/Toast';
import { DRAWN_BASELINE_PARAM, useDrawnBaseline } from '@/hooks/useBaselines';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { setSearchParam } from '@/hooks/useUrlSelectedId';
import { DrawnBaselineChip } from './DrawnBaselineChip';

const ARRIVALS_KEY = 'trueppm.schedule.baselineArrivals.v1';

/**
 * True the first time this tab sees `key`, and records it. sessionStorage survives
 * reload and Back but starts empty for a link opened afresh.
 */
function isFirstArrival(key: string): boolean {
  try {
    const seen = JSON.parse(sessionStorage.getItem(ARRIVALS_KEY) ?? '[]') as string[];
    if (seen.includes(key)) return false;
    sessionStorage.setItem(ARRIVALS_KEY, JSON.stringify([...seen, key]));
  } catch {
    // storage unavailable: nothing to remember, so treat it as an arrival
  }
  return true;
}

/**
 * The Schedule host's view of the drawn baseline (ADR-1756 U2): what to draw, how
 * to name it, and the fallback when `?baseline=` names one that no longer exists.
 */
export function useDrawnBaselineOverlay(
  projectId: string | null | undefined,
  barsVisible: boolean,
  setBarsVisible: (v: boolean) => void,
) {
  const drawn = useDrawnBaseline(projectId);
  const [searchParams, setSearchParams] = usePageSearchParams();
  // Arriving with a shared `?baseline=` URL asks to see that baseline, so it beats
  // a saved "bars off" — once per tab. A reload or Back keeps the parameter, and
  // must not override a user who switched the bars off since. Explicit choices
  // (the manager, the comparison page's link) turn the bars on themselves.
  const requestedId = searchParams.get(DRAWN_BASELINE_PARAM);
  useEffect(() => {
    if (!projectId || !requestedId) return;
    if (isFirstArrival(`${projectId}:${requestedId}`)) setBarsVisible(true);
  }, [projectId, requestedId, setBarsVisible]);
  const showActive = useCallback(
    () => setSearchParam(setSearchParams, DRAWN_BASELINE_PARAM, null),
    [setSearchParams],
  );
  const { unknownId } = drawn;
  useEffect(() => {
    if (!unknownId) return;
    toast.info('That baseline no longer exists. Showing the active baseline.');
    showActive();
  }, [unknownId, showActive]);

  const hasBaseline = drawn.baseline !== null;
  const drawnBaselineName = drawn.isNonActive ? drawn.baseline?.name : undefined;
  return {
    hasBaseline,
    activeBaselineDates: drawn.dates,
    /** The baseline whose marks are on, once its dates are loaded. */
    drawnBaselineId: barsVisible && drawn.dates !== null ? (drawn.baseline?.id ?? null) : null,
    drawnBaselineName,
    baselineLabel: drawnBaselineName ? `${drawnBaselineName} (not active)` : undefined,
    // Only a non-active baseline needs naming; turning the bars off hides the
    // name with them (rule 460) and keeps the parameter.
    drawnBaselineChip: (
      <DrawnBaselineChip
        drawn={barsVisible && drawn.isNonActive ? drawn : null}
        onShowActive={showActive}
      />
    ),
  };
}
