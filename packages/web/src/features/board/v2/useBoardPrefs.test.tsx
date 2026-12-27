import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useBoardPrefs } from './useBoardPrefs';

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

const setup = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(({ id }) => useBoardPrefs(id), { wrapper, initialProps: { id: 'p1' } });
};

describe('useBoardPrefs', () => {
  beforeEach(() => {
    api.get.mockReset().mockImplementation((url: string) =>
      Promise.resolve({
        data: { views: [], board_prefs: url.includes('p1') ? { group: 'person' } : {} },
      }),
    );
    api.patch.mockReset().mockRejectedValue(new Error('403'));
  });

  it('reads what the server stored and sends only what changed', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.prefs).toEqual({ group: 'person' }));
    act(() => result.current.setPrefs({ density: 'compact' }));
    expect(result.current.prefs).toEqual({ group: 'person', density: 'compact' });
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(
        '/projects/p1/views/',
        { board_prefs: { density: 'compact' } },
        { demoRefusalHandled: true },
      ),
    );
  });

  it('keeps a change that could not be saved, for this project only', async () => {
    const { result, rerender } = setup();
    act(() => result.current.setPrefs({ density: 'compact' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    expect(result.current.prefs.density).toBe('compact');
    rerender({ id: 'p2' });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/projects/p2/views/'));
    expect(result.current.prefs).toEqual({});
  });
});
