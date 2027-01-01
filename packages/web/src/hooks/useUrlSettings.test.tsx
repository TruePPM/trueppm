import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStoredUrlSetting } from './useUrlSettings';

type Mode = 'flat' | 'outline';
const parse = (raw: string | null): Mode | undefined =>
  raw === 'flat' || raw === 'outline' ? raw : undefined;

const stored = new Map<string, Mode>();
const save = vi.fn();
beforeEach(() => {
  stored.clear();
  save.mockClear();
});

function setup(search: string, initial: { scope?: string; paused?: boolean } = {}) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[`/grid${search}`]}>{children}</MemoryRouter>
  );
  return renderHook(
    ({ scope = 'p1', paused }: { scope?: string; paused?: boolean }) => ({
      setting: useStoredUrlSetting<Mode>({
        key: 'mode',
        parse,
        scope,
        load: () => stored.get(scope),
        save: (next) => {
          save(next);
          stored.set(scope, next);
        },
        paused,
      }),
      search: useLocation().search,
      navigate: useNavigate(),
    }),
    { wrapper, initialProps: initial },
  );
}

describe('useStoredUrlSetting', () => {
  it('leaves an address alone when nobody has chosen', () => {
    const { result } = setup('?task=t1');
    expect(result.current.setting.value).toBeUndefined();
    expect(result.current.search).toBe('?task=t1');
  });

  it('puts the remembered choice in the address, so a copy says what its sender sees', () => {
    stored.set('p1', 'flat');
    const { result } = setup('?task=t1');
    expect(result.current.setting).toMatchObject({ value: 'flat', inUrl: true });
    expect(result.current.search).toBe('?task=t1&mode=flat');
  });

  it('lets a link outrank the remembered choice without saving over it', () => {
    stored.set('p1', 'flat');
    const { result } = setup('?mode=outline');
    expect(result.current.setting.value).toBe('outline');
    expect(result.current.search).toBe('?mode=outline');
    expect(save).not.toHaveBeenCalled();
    act(() => void result.current.navigate('/grid'));
    expect(result.current.setting.value).toBe('flat');
  });

  it('ignores a value the view does not know', () => {
    stored.set('p1', 'flat');
    expect(setup('?mode=sideways').result.current.setting.value).toBe('flat');
  });

  it('saves a choice and writes it with the other keys it changes, in one go', () => {
    const { result } = setup('?group=owner&q=x');
    act(() => result.current.setting.set('outline', { group: null }));
    expect(save).toHaveBeenCalledExactlyOnceWith('outline');
    expect(result.current.search).toBe('?q=x&mode=outline');
  });

  it('does not write while paused, and re-reads storage for another scope', () => {
    stored.set('p1', 'flat');
    stored.set('p2', 'outline');
    const { result, rerender } = setup('', { paused: true });
    expect(result.current.search).toBe('');
    rerender({ scope: 'p2', paused: true });
    expect(result.current.setting.value).toBe('outline');
    rerender({ scope: 'p2', paused: false });
    expect(result.current.search).toBe('?mode=outline');
  });
});
