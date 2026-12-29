import { useCallback, useEffect } from 'react';
import { toast } from '@/components/Toast';
import { DRAWN_BASELINE_PARAM, useDrawnBaseline } from '@/hooks/useBaselines';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { setSearchParam } from '@/hooks/useUrlSelectedId';
import { DrawnBaselineChip } from './DrawnBaselineChip';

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
  // Arriving with `?baseline=` asks to see that baseline, so it beats a saved
  // "bars off". Keyed on the id: turning the bars off afterwards stays off.
  const requestedId = searchParams.get(DRAWN_BASELINE_PARAM);
  useEffect(() => {
    if (requestedId) setBarsVisible(true);
  }, [requestedId, setBarsVisible]);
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
    baselineDrawable: hasBaseline && drawn.dates !== null,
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
