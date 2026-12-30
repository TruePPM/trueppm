import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { showBaselineBarsPref, useScheduleChartPrefs } from '@/hooks/useScheduleChartPrefs';
import { useDrawnBaselineOverlay } from './useDrawnBaselineOverlay';

vi.mock('@/hooks/useBaselines', () => ({
  DRAWN_BASELINE_PARAM: 'baseline',
  useDrawnBaseline: () => ({ baseline: null, dates: null, isNonActive: false, unknownId: null }),
}));

/** Mount the Schedule's prefs and overlay as a fresh page load would. */
function mount(url = '/?baseline=bl-1') {
  return renderHook(
    () => {
      const chart = useScheduleChartPrefs();
      useDrawnBaselineOverlay(
        'proj-1',
        chart.prefs.baselineBarsVisible,
        chart.setBaselineBarsVisible,
      );
      return chart;
    },
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(MemoryRouter, { initialEntries: [url] }, children),
    },
  );
}

describe('useDrawnBaselineOverlay and a saved "bars off"', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  function switchOff(view: ReturnType<typeof mount>) {
    act(() => view.result.current.setBaselineBarsVisible(false));
  }

  it('turns bars on at first arrival, and leaves them off on reload or Back', () => {
    const first = mount();
    switchOff(first);
    first.unmount();

    expect(mount().result.current.prefs.baselineBarsVisible).toBe(false);
  });

  it('turns bars on when a shared URL is opened with them already saved off', () => {
    const before = mount('/');
    switchOff(before);
    before.unmount();

    expect(mount().result.current.prefs.baselineBarsVisible).toBe(true);
  });

  it('turns bars on for an explicit choice of an already-seen baseline', () => {
    const first = mount();
    switchOff(first);
    first.unmount();
    showBaselineBarsPref();

    expect(mount().result.current.prefs.baselineBarsVisible).toBe(true);
  });
});
