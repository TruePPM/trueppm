import type { ReactNode } from 'react';
import { renderHook } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { useViewConfigUrl, type ViewConfigParams } from './useViewConfigUrl';

function run(entry: string, params: ViewConfigParams) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[entry]}>{children}</MemoryRouter>
  );
  return renderHook(
    () => {
      useViewConfigUrl(params);
      return useLocation();
    },
    { wrapper },
  ).result;
}

describe('useViewConfigUrl', () => {
  it('writes every key at once and keeps other params and the hash', () => {
    const result = run('/grid?owner=me#task-1', { mode: 'grouped', group: 'status' });
    expect(result.current.search).toBe('?owner=me&mode=grouped&group=status');
    expect(result.current.hash).toBe('#task-1');
  });

  it('removes a null key and leaves an undefined one as the link had it', () => {
    const result = run('/grid?group=owner&zoom=12', { group: null, zoom: undefined });
    expect(result.current.search).toBe('?zoom=12');
  });

  it('does not navigate when the URL already says it', () => {
    const result = run('/grid?mode=flat', { mode: 'flat' });
    expect(result.current.key).toBe('default');
  });
});
