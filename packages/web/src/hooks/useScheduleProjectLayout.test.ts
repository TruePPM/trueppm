import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useScheduleProjectLayout } from './useScheduleProjectLayout';

let user: { id: string } | undefined = { id: 'u1' };
let isDemoReadOnly = false;
vi.mock('./useCurrentUser', () => ({ useCurrentUser: () => ({ user, isLoading: false }) }));
vi.mock('./useDemoMode', () => ({ useDemoMode: () => ({ isDemoReadOnly }) }));

const KEY = 'trueppm.schedule.layout.u1.p1';
const mount = (projectId: string | undefined = 'p1') =>
  renderHook(({ id }) => useScheduleProjectLayout(id), { initialProps: { id: projectId } });

describe('useScheduleProjectLayout', () => {
  beforeEach(() => {
    localStorage.clear();
    user = { id: 'u1' };
    isDemoReadOnly = false;
  });

  it('starts with nothing remembered', () => {
    const { result } = mount();
    expect(result.current.taskWidth).toBeNull();
    expect(result.current.readPxPerDay()).toBeNull();
  });

  it('brings both back on a later visit, neither overwriting the other', () => {
    const first = mount();
    act(() => {
      first.result.current.setTaskWidth(300);
      first.result.current.writePxPerDay(7);
    });
    expect(first.result.current.taskWidth).toBe(300);
    first.unmount();
    const { result } = mount();
    expect(result.current.taskWidth).toBe(300);
    expect(result.current.readPxPerDay()).toBe(7);
  });

  it('keeps projects and people apart, across a project switch in place', () => {
    const { result, rerender } = mount();
    act(() => {
      result.current.setTaskWidth(300);
      result.current.writePxPerDay(7);
    });
    rerender({ id: 'p2' });
    expect(result.current.taskWidth).toBeNull();
    expect(result.current.readPxPerDay()).toBeNull();
    rerender({ id: 'p1' });
    expect(result.current.taskWidth).toBe(300);
    user = { id: 'u2' };
    expect(mount().result.current.taskWidth).toBeNull();
  });

  it.each(['not json', '[]', 'null', '{"taskWidth":"300","pxPerDay":-1}'])(
    'ignores a stored value it cannot use: %s',
    (raw) => {
      localStorage.setItem(KEY, raw);
      const { result } = mount();
      expect(result.current.taskWidth).toBeNull();
      expect(result.current.readPxPerDay()).toBeNull();
    },
  );

  it('says so when there is nobody to remember the divider for', () => {
    user = undefined;
    const { result } = mount();
    expect(result.current.setTaskWidth(300)).toBe(false);
    expect(localStorage).toHaveLength(0);
  });

  it('on the shared demo login, reads and writes the session only', () => {
    localStorage.setItem(KEY, '{"taskWidth":999,"pxPerDay":9}');
    isDemoReadOnly = true;
    const { result, unmount } = mount();
    expect(result.current.taskWidth).toBeNull();
    act(() => {
      result.current.setTaskWidth(300);
      result.current.writePxPerDay(7);
    });
    unmount();
    expect(mount().result.current.taskWidth).toBe(300);
    expect(mount().result.current.readPxPerDay()).toBe(7);
    expect(localStorage.getItem(KEY)).toBe('{"taskWidth":999,"pxPerDay":9}');
  });
});
