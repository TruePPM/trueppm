import { useEffect, type ReactNode } from 'react';
import { renderHook } from '@testing-library/react';
import { MemoryRouter, useLocation, useSearchParams } from 'react-router';
import { describe, expect, it } from 'vitest';
import { useViewConfigUrl, type ViewConfigParams } from './useViewConfigUrl';

function run(entry: string, params: ViewConfigParams, sibling: () => void = () => {}) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[entry]}>{children}</MemoryRouter>
  );
  return renderHook(
    () => {
      useViewConfigUrl(params);
      sibling();
      return useLocation();
    },
    { wrapper },
  ).result;
}

describe('useViewConfigUrl', () => {
  it('writes every key at once and keeps other params and the hash', () => {
    const result = run('/schedule?owner=me#task-1', { layout: 'timeline', zoom: '20' });
    expect(result.current.search).toBe('?owner=me&layout=timeline&zoom=20');
    expect(result.current.hash).toBe('#task-1');
  });

  it('removes a null key and leaves an undefined one as the link had it', () => {
    const result = run('/schedule?layout=grid&zoom=12', { layout: null, zoom: undefined });
    expect(result.current.search).toBe('?zoom=12');
  });

  it('does not navigate when the URL already says it', () => {
    const result = run('/schedule?layout=grid', { layout: 'grid' });
    expect(result.current.key).toBe('default');
  });

  it('lands together with a one-shot write a sibling makes in the same commit', () => {
    const result = run('/schedule?import=csv', { layout: 'grid' }, function useStrip() {
      const [, setSearchParams] = useSearchParams();
      useEffect(() => {
        setSearchParams({ owner: 'me' }, { replace: true });
        // Once, like the param strips on the Schedule.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
    });
    expect(result.current.search).toBe('?owner=me&layout=grid');
  });
});
