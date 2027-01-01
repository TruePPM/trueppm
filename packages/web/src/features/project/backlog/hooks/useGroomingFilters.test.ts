import { createElement, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { useGroomingFilters } from './useGroomingFilters';

/** The hook plus the query string it left behind. */
function setup(search = '') {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(MemoryRouter, { initialEntries: [`/product-backlog${search}`] }, children);
  const { result } = renderHook(() => ({ ...useGroomingFilters(), search: useLocation().search }), {
    wrapper,
  });
  return result;
}

const EMPTY = { query: '', dorStates: [], unestimatedOnly: false, labelIds: [] };

describe('useGroomingFilters (issue 1044)', () => {
  it('starts empty and inactive, and leaves the address alone', () => {
    const result = setup();
    expect(result.current.filters).toEqual(EMPTY);
    expect(result.current.active).toBe(false);
    expect(result.current.search).toBe('');
  });

  it('puts every filter in the URL and clears them together', () => {
    const result = setup('?layout=ranked');
    act(() => result.current.setQuery('telemetry'));
    act(() => result.current.toggleDor('ready'));
    act(() => result.current.toggleDor('refine'));
    act(() => result.current.setUnestimatedOnly(true));
    act(() => result.current.setLabelIds(['l1', 'l2']));
    expect(result.current.filters).toEqual({
      query: 'telemetry',
      dorStates: ['ready', 'refine'],
      unestimatedOnly: true,
      labelIds: ['l1', 'l2'],
    });
    expect(result.current.active).toBe(true);
    expect(Object.fromEntries(new URLSearchParams(result.current.search))).toEqual({
      layout: 'ranked',
      q: 'telemetry',
      dor: 'ready,refine',
      unestimated: '1',
      label: 'l1,l2',
    });
    act(() => result.current.reset());
    expect(result.current.filters).toEqual(EMPTY);
    expect(result.current.active).toBe(false);
    expect(result.current.search).toBe('?layout=ranked');
  });

  it('takes a readiness state off again', () => {
    const result = setup('?dor=ready,refine');
    act(() => result.current.toggleDor('ready'));
    expect(result.current.filters.dorStates).toEqual(['refine']);
  });

  it('opens from a link, and ignores a value it does not know', () => {
    const result = setup('?q=login&dor=ready,finished&unestimated=yes');
    expect(result.current.filters).toEqual({ ...EMPTY, query: 'login', dorStates: ['ready'] });
  });
});
