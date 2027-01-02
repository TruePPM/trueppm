import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { BottomBar2 } from './BottomBar2';

const areas = vi.hoisted(() => ({ off: new Set<string>() }));
vi.mock('@/features/capabilities/useCapabilities', async () => {
  const { areaForPath } = await import('@/lib/capabilities');
  return {
    useCapabilities: () => ({
      capabilities: [],
      off: areas.off,
      isPathOff: (path: string) => areas.off.has(areaForPath(path) ?? ''),
      workspaceName: 'Northwind',
      isLoading: false,
    }),
  };
});
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: null, isLoading: false }),
}));
vi.mock('@/hooks/useNotifications', () => ({
  useUnreadNotificationCount: () => ({ count: 0, isLoading: false }),
}));
vi.mock('@/hooks/useIntentPrefetch', () => ({ useIntentPrefetch: () => () => ({}) }));
vi.mock('@/features/timeentry/DayLogSheet', () => ({ DayLogSheet: () => null }));

describe('BottomBar2 with Time & cost off (ADR-1460)', () => {
  it('drops the Log time button, and keeps it while the area is on', () => {
    areas.off = new Set();
    const on = renderWithRouter(<BottomBar2 />);
    expect(screen.getByRole('button', { name: 'Log time' })).toBeInTheDocument();
    on.unmount();
    areas.off = new Set(['time_cost']);
    renderWithRouter(<BottomBar2 />);
    expect(screen.queryByRole('button', { name: 'Log time' })).not.toBeInTheDocument();
  });
});
