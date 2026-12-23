import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  readRecentSettings,
  recordRecentSettings,
  settingsVisitId,
  useRecentSettingIds,
} from './recentSettings';

afterEach(() => window.localStorage.clear());

describe('recent settings store (#2325)', () => {
  it('keeps the newest first, without repeats, and bounded', () => {
    for (let i = 0; i < 25; i++) recordRecentSettings('u1', `s${i}`);
    recordRecentSettings('u1', 's10');
    const ids = readRecentSettings('u1');
    expect(ids).toHaveLength(20);
    expect(ids.slice(0, 2)).toEqual(['s10', 's24']);
    expect(ids.filter((i) => i === 's10')).toHaveLength(1);
  });

  it('is private to the user who made the visits', () => {
    recordRecentSettings('u1', 'settings:ws:sso');
    expect(readRecentSettings('u2')).toEqual([]);
    expect(readRecentSettings(undefined)).toEqual([]);
  });

  it('ignores a corrupt or foreign-shaped value', () => {
    window.localStorage.setItem('trueppm:recent-settings:u1', '{nope');
    expect(readRecentSettings('u1')).toEqual([]);
    window.localStorage.setItem('trueppm:recent-settings:u1', '{"a":1}');
    expect(readRecentSettings('u1')).toEqual([]);
  });

  it('shows a visit recorded after the reader already rendered', () => {
    const { result } = renderHook(() => useRecentSettingIds('u1'));
    expect(result.current).toEqual([]);
    act(() => recordRecentSettings('u1', 'settings:ws:sso'));
    expect(result.current).toEqual(['settings:ws:sso']);
  });

  it.each([
    ['/settings', '#sso', 'settings:ws:sso'],
    ['/settings', '', null],
    ['/settings/observability', '', 'settings:ws:observability'],
    ['/settings/health/retention', '', 'settings:ws:retention'],
    ['/me/settings/api-tokens', '', 'settings:me:/me/settings/api-tokens'],
    ['/projects/PLAT/settings', '#sharing', 'settings:project:p1:sharing'],
    ['/programs/atlas/settings/', '#risk', 'settings:program:g1:risk'],
    ['/projects/PLAT/board', '#x', null],
  ])('maps %s%s to %s', (pathname, hash, expected) => {
    expect(settingsVisitId(pathname, hash, 'p1', 'g1')).toBe(expected);
  });
});
