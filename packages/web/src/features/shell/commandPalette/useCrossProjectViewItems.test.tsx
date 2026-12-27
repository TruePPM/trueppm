import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useCrossProjectViewItems } from './useCrossProjectViewItems';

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
vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/hooks/useProjects', () => ({
  useProjects: () => ({ data: [{ id: 'p1', name: 'Atlas', methodology: 'HYBRID' }] }),
}));

describe('useCrossProjectViewItems with an area off (ADR-1460)', () => {
  it('drops the rows that open an off view', () => {
    areas.off = new Set();
    const on = renderHook(() => useCrossProjectViewItems(true, 'board'));
    expect(on.result.current.length).toBeGreaterThan(0);
    areas.off = new Set(['agile']);
    const off = renderHook(() => useCrossProjectViewItems(true, 'board'));
    expect(off.result.current.map((i) => i.id)).not.toContain('projectview:p1:board');
    expect(off.result.current.length).toBeLessThan(on.result.current.length);
  });
});
