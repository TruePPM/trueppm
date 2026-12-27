import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { BrowserRouter, MemoryRouter, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { usePageSearchParams } from './usePageSearchParams';

const BOARD = '/projects/p1/board';

function renderPage() {
  return renderHook(() => usePageSearchParams(), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(MemoryRouter, { initialEntries: [`${BOARD}?task=t1`] }, children),
  });
}

describe('usePageSearchParams', () => {
  beforeEach(() => window.history.replaceState(null, '', BOARD));
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('writes while its page is the one in the address bar', () => {
    const { result } = renderPage();
    act(() => result.current[1]({ task: 't2' }));
    expect(result.current[0].toString()).toBe('task=t2');
  });

  it('does not write once the address bar names another page', () => {
    const { result } = renderPage();
    // The next route is still loading, so this view is mounted and can still write.
    window.history.replaceState(null, '', '/projects/p1/schedule#task-t1');
    act(() => result.current[1]({}));
    expect(result.current[0].toString()).toBe('task=t1');
  });

  it('keeps writing when it stays mounted across a page change', () => {
    const { result } = renderHook(
      () => ({ page: usePageSearchParams(), navigate: useNavigate() }),
      { wrapper: BrowserRouter },
    );
    act(() => void result.current.navigate('/projects/p2/board'));
    act(() => result.current.page[1]({ task: 't2' }));
    expect(window.location.pathname + window.location.search).toBe(
      '/projects/p2/board?task=t2',
    );
  });
});
