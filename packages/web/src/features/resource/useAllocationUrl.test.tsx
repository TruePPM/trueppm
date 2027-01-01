import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { defaultWindow } from './resourceUtils';
import { useAllocationUrl } from './useAllocationUrl';

function setup(search = '') {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[`/allocation${search}`]}>{children}</MemoryRouter>
  );
  return renderHook(() => ({ ...useAllocationUrl(), search: useLocation().search }), { wrapper })
    .result;
}

describe('useAllocationUrl', () => {
  it('uses the defaults and a clean address when the link says nothing', () => {
    const result = setup();
    expect(result.current.window).toEqual(defaultWindow());
    expect(result.current.statusFilters).toEqual(['NOT_STARTED', 'IN_PROGRESS']);
    expect(result.current.myAllocationActive).toBe(false);
    expect(result.current.search).toBe('');
  });

  it('round-trips the window, statuses and mine-only switch', () => {
    const result = setup();
    act(() => result.current.setWindow({ start: '2026-03-02', end: '2026-04-12' }));
    act(() => result.current.setStatusFilters(['REVIEW']));
    act(() => result.current.setMyAllocationActive(true));
    const copied = setup(result.current.search);
    expect(copied.current.window).toEqual({ start: '2026-03-02', end: '2026-04-12' });
    expect(copied.current.statusFilters).toEqual(['REVIEW']);
    expect(copied.current.myAllocationActive).toBe(true);
  });

  it('tells "no status filter" from the default pair', () => {
    const result = setup('?status=REVIEW');
    act(() => result.current.setStatusFilters([]));
    expect(result.current.search).toBe('?status=all');
    expect(result.current.statusFilters).toEqual([]);
    act(() => result.current.setStatusFilters(['IN_PROGRESS', 'NOT_STARTED']));
    expect(result.current.search).toBe('');
  });

  it.each([
    ['a date that does not exist', '?from=2026-02-31&to=2026-04-01'],
    ['an end before the start', '?from=2026-04-01&to=2026-03-01'],
    ['half a window', '?from=2026-04-01'],
    ['a window of decades', '?from=1990-01-01&to=2040-01-01'],
  ])('ignores %s', (_name, search) => {
    expect(setup(search).current.window).toEqual(defaultWindow());
  });
});
