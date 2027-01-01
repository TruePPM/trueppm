import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { act, render, renderHook } from '@testing-library/react';
import {
  createBrowserRouter,
  MemoryRouter,
  useLocation,
  useSearchParams,
  type Location,
} from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { afterEach, describe, expect, it } from 'vitest';
import { useViewConfigUrl, type ViewConfigParams } from './useViewConfigUrl';

// A browser router, as the app has: the hook reads the address bar, which a memory router
// never touches.
const routers: ReturnType<typeof createBrowserRouter>[] = [];
afterEach(() => {
  routers.splice(0).forEach((router) => router.dispose());
  window.history.replaceState(null, '', '/');
});

function run(entry: string, params: ViewConfigParams, sibling: () => void = () => {}) {
  window.history.replaceState(null, '', entry);
  const result = {} as { current: Location; setParams: (next: ViewConfigParams) => void };
  function Probe() {
    const [wanted, setParams] = useState(params);
    useViewConfigUrl(wanted);
    sibling();
    result.current = useLocation();
    result.setParams = setParams;
    return null;
  }
  const router = createBrowserRouter([{ path: '*', element: <Probe /> }]);
  routers.push(router);
  render(<RouterProvider router={router} />);
  return { result, router };
}

describe('useViewConfigUrl', () => {
  it('writes every key at once and keeps other params and the hash', () => {
    const { result } = run('/schedule?owner=me#task-1', { layout: 'timeline', zoom: '20' });
    expect(result.current.search).toBe('?owner=me&layout=timeline&zoom=20');
    expect(result.current.hash).toBe('#task-1');
  });

  it('removes a null key and leaves an undefined one as the link had it', () => {
    const { result } = run('/schedule?layout=grid&zoom=12', { layout: null, zoom: undefined });
    expect(result.current.search).toBe('?zoom=12');
  });

  it('does not navigate when the URL already says it', () => {
    const { result } = run('/schedule?layout=grid', { layout: 'grid' });
    expect(result.current.key).toBe('default');
  });

  it('lands together with a one-shot write a sibling makes in the same commit', () => {
    const { result } = run('/schedule?import=csv', { layout: 'grid' }, function useStrip() {
      const [, setSearchParams] = useSearchParams();
      useEffect(() => {
        setSearchParams({ owner: 'me' }, { replace: true });
        // Once, like the param strips on the Schedule.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
    });
    expect(result.current.search).toBe('?owner=me&layout=grid');
  });

  it('writes once under a memory router, which the address bar does not follow', () => {
    // Other tests render views this way, at the path jsdom is already on.
    window.history.replaceState(null, '', '/');
    const { result } = renderHook(
      () => {
        useViewConfigUrl({ zoom: '20' });
        return useLocation();
      },
      { wrapper: MemoryRouter },
    );
    expect(result.current.search).toBe('?zoom=20');
  });

  it('keeps a write that the router has not rendered yet', async () => {
    const { result, router } = run('/schedule?zoom=10#task-1', { zoom: '10' });
    await act(async () => {
      // Unflushed, so the router renders it in a transition, as a view's param mirror does.
      void router.navigate('/schedule?zoom=10&task=t1#task-1', {
        replace: true,
        state: { from: 'board' },
      });
      // The debounced zoom lands before that transition has rendered.
      flushSync(() => result.setParams({ zoom: '20' }));
      expect(result.current.search).not.toContain('task=t1');
      await Promise.resolve();
    });
    expect(window.location.search).toBe('?zoom=20&task=t1');
    expect(result.current.search).toBe('?zoom=20&task=t1');
    expect(result.current.hash).toBe('#task-1');
    expect(result.current.state).toEqual({ from: 'board' });
  });
});
