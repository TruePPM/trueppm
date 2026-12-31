import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useVisibleProjectViews } from './useVisibleProjectViews';

const role = vi.fn();
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { hidden_views: [] } }),
}));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ isPending: false, isError: false }),
}));
vi.mock('@/hooks/useProjectViews', () => ({ useProjectViews: () => ({ isPending: false }) }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => role() as unknown,
}));
vi.mock('./useGroupedProjectViews', () => ({
  useGroupedProjectViews: () => ({
    groups: [{ visibleViews: ['overview', 'board'] }],
    allows: () => true,
  }),
}));

beforeEach(() => role.mockReset());

describe('useVisibleProjectViews role read', () => {
  it('waits while the role is loading', () => {
    role.mockReturnValue({ role: null, isLoading: true, isError: false });
    const { result } = renderHook(() => useVisibleProjectViews('p1'));
    expect(result.current.roleLoading).toBe(true);
  });

  it('stops waiting when the role read failed and keeps the default views plus Schedule', () => {
    role.mockReturnValue({ role: null, isLoading: true, isError: true });
    const { result } = renderHook(() => useVisibleProjectViews('p1'));
    expect(result.current.roleLoading).toBe(false);
    expect([...result.current.visibleViews]).toEqual(['overview', 'board', 'schedule']);
  });
});
