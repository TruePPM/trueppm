import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  applyFeatureFlagsFromUrl,
  coerceFlagMap,
  isFeatureFlagEnabled,
  setFeatureFlag,
  useFeatureFlag,
} from './featureFlags';

const STORAGE_KEY = 'trueppm.featureFlags';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('useFeatureFlag', () => {
  it('returns false for unknown flag with no override', () => {
    const { result } = renderHook(() => useFeatureFlag('does_not_exist'));
    expect(result.current).toBe(false);
  });

  it('returns true after setFeatureFlag override', () => {
    const { result } = renderHook(() => useFeatureFlag('example_flag'));
    expect(result.current).toBe(false);
    act(() => setFeatureFlag('example_flag', true));
    expect(result.current).toBe(true);
  });

  it('toggles back to false when override is removed', () => {
    const { result } = renderHook(() => useFeatureFlag('example_flag'));
    act(() => setFeatureFlag('example_flag', true));
    expect(result.current).toBe(true);
    act(() => setFeatureFlag('example_flag', false));
    expect(result.current).toBe(false);
  });

  it('reads pre-existing localStorage values on first render', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ example_flag: true }));
    const { result } = renderHook(() => useFeatureFlag('example_flag'));
    expect(result.current).toBe(true);
  });

  it('treats malformed localStorage as empty', () => {
    localStorage.setItem(STORAGE_KEY, 'not json');
    const { result } = renderHook(() => useFeatureFlag('example_flag'));
    expect(result.current).toBe(false);
  });

  it('ignores non-boolean values in localStorage', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ example_flag: 'yes' }));
    const { result } = renderHook(() => useFeatureFlag('example_flag'));
    expect(result.current).toBe(false);
  });

  it('cross-flag isolation — toggling A does not affect B', () => {
    const { result: a } = renderHook(() => useFeatureFlag('flag_a'));
    const { result: b } = renderHook(() => useFeatureFlag('flag_b'));
    act(() => setFeatureFlag('flag_a', true));
    expect(a.current).toBe(true);
    expect(b.current).toBe(false);
  });
});

describe('product defaults (ADR-1774)', () => {
  it('shell_v2 is on with nothing stored, and reading it stores nothing', () => {
    const { result } = renderHook(() => useFeatureFlag('shell_v2'));
    expect(result.current).toBe(true);
    expect(isFeatureFlagEnabled('shell_v2')).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('a stored opt-out wins over the default, and other flags do not disturb it', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ shell_v2: false }));
    setFeatureFlag('example_flag', true);
    expect(isFeatureFlagEnabled('shell_v2')).toBe(false);
  });

  it.each([
    ['{"shell_v2": false}', null, false],
    ['{"shell_v2": false}', '{"shell_v2": true}', true],
    ['{"other": true}', null, true],
    ['not json', null, true],
  ])('build default %s with stored %s resolves to %s', async (env, stored, expected) => {
    vi.stubEnv('VITE_FEATURE_FLAGS', env);
    vi.resetModules();
    if (stored) localStorage.setItem(STORAGE_KEY, stored);
    const fresh = await import('./featureFlags');
    expect(fresh.isFeatureFlagEnabled('shell_v2')).toBe(expected);
    vi.unstubAllEnvs();
  });
});

describe("another tab's change", () => {
  it('does not remount this tab: its layout holds until it changes the flag itself', () => {
    const { result, rerender } = renderHook(() => useFeatureFlag('shell_v2'));
    expect(result.current).toBe(true);

    const next = JSON.stringify({ shell_v2: false });
    act(() => {
      localStorage.setItem(STORAGE_KEY, next);
      window.dispatchEvent(
        new StorageEvent('storage', { key: STORAGE_KEY, oldValue: null, newValue: next }),
      );
    });
    rerender();
    expect(result.current).toBe(true);
    expect(isFeatureFlagEnabled('shell_v2')).toBe(true);

    // This tab's own change releases the hold.
    act(() => setFeatureFlag('example_flag', true));
    expect(result.current).toBe(false);
  });
});

describe('isFeatureFlagEnabled', () => {
  it('reads the same store as the hook', () => {
    expect(isFeatureFlagEnabled('example_flag')).toBe(false);
    setFeatureFlag('example_flag', true);
    expect(isFeatureFlagEnabled('example_flag')).toBe(true);
  });
});

describe('coerceFlagMap (validation branches)', () => {
  it('returns empty for null', () => {
    expect(coerceFlagMap(null)).toEqual({});
  });

  it('returns empty for undefined', () => {
    expect(coerceFlagMap(undefined)).toEqual({});
  });

  it('returns empty for a string (not an object)', () => {
    expect(coerceFlagMap('example_flag')).toEqual({});
  });

  it('returns empty for an array (typeof === object but Array.isArray)', () => {
    expect(coerceFlagMap(['example_flag'])).toEqual({});
  });

  it('returns empty for a number', () => {
    expect(coerceFlagMap(42)).toEqual({});
  });

  it('keeps boolean values, drops non-boolean values silently', () => {
    expect(
      coerceFlagMap({
        flag_a: true,
        flag_b: false,
        flag_c: 'yes',
        flag_d: 1,
        flag_e: null,
      }),
    ).toEqual({ flag_a: true, flag_b: false });
  });

  it('returns an empty map for an empty object', () => {
    expect(coerceFlagMap({})).toEqual({});
  });
});

describe('applyFeatureFlagsFromUrl', () => {
  const origUrl = window.location.href;

  afterEach(() => {
    window.history.replaceState(null, '', origUrl);
  });

  it('sets the flag and strips the param from the URL', () => {
    window.history.replaceState(null, '', '/?ff=example_flag');
    applyFeatureFlagsFromUrl();
    expect(isFeatureFlagEnabled('example_flag')).toBe(true);
    expect(window.location.search).not.toContain('ff=');
  });

  it('handles comma-separated multi-flag', () => {
    window.history.replaceState(null, '', '/?ff=flag_a,flag_b');
    applyFeatureFlagsFromUrl();
    expect(isFeatureFlagEnabled('flag_a')).toBe(true);
    expect(isFeatureFlagEnabled('flag_b')).toBe(true);
  });

  it('a leading "-" turns a flag off, over a stored true and over the default', () => {
    setFeatureFlag('flag_a', true);
    window.history.replaceState(null, '', '/?ff=-flag_a,-shell_v2,flag_b,-');
    applyFeatureFlagsFromUrl();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')).toEqual({
      flag_a: false,
      shell_v2: false,
      flag_b: true,
    });
    expect(window.location.search).toBe('');
  });

  it('is a no-op when ff param is absent', () => {
    window.history.replaceState(null, '', '/');
    applyFeatureFlagsFromUrl();
    expect(isFeatureFlagEnabled('example_flag')).toBe(false);
  });
});
