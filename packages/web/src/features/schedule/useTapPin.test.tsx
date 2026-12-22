import { act, fireEvent, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { nextPin, useTapPin } from './useTapPin';

function touch(type: 'pointerdown' | 'pointermove', pointerType: string) {
  const e = new Event(type);
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  fireEvent(window, e);
}

describe('nextPin', () => {
  it('pins, re-pins, and unpins on the same task or empty space', () => {
    expect(nextPin(null, 'a')).toBe('a');
    expect(nextPin('a', 'b')).toBe('b');
    expect(nextPin('a', 'a')).toBeNull();
    expect(nextPin('a', null)).toBeNull();
    expect(nextPin(null, null)).toBeNull();
  });
});

describe('useTapPin', () => {
  it('runs the tap state machine and drops any hover', () => {
    const setHovered = vi.fn();
    const { result } = renderHook(() => useTapPin(setHovered));
    act(() => void result.current.tap('a'));
    expect(result.current.pinnedTaskId).toBe('a');
    expect(setHovered).toHaveBeenLastCalledWith(null);
    act(() => void result.current.tap('b'));
    expect(result.current.pinnedTaskId).toBe('b');
    act(() => void result.current.tap('b'));
    expect(result.current.pinnedTaskId).toBeNull();
    act(() => void result.current.tap('a'));
    act(() => result.current.clearPin());
    expect(result.current.pinnedTaskId).toBeNull();
  });

  it('ignores the hover a tap emulates, and restores it for mouse and keyboard', () => {
    const setHovered = vi.fn();
    const { result } = renderHook(() => useTapPin(setHovered));
    act(() => result.current.onHover('a'));
    expect(setHovered).toHaveBeenLastCalledWith('a');
    touch('pointerdown', 'touch');
    act(() => result.current.onHover('a'));
    expect(setHovered).toHaveBeenLastCalledWith(null);
    touch('pointermove', 'mouse');
    act(() => result.current.onHover('b'));
    expect(setHovered).toHaveBeenLastCalledWith('b');
    touch('pointerdown', 'touch');
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    act(() => result.current.onHover('c'));
    expect(setHovered).toHaveBeenLastCalledWith('c');
  });
});
