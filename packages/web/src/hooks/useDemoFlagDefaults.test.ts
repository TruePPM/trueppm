import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { queryClient } from '@/lib/queryClient';
import { isFeatureFlagEnabled, setDeploymentFlagDefaults, setFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useDemoFlagDefaults } from './useDemoFlagDefaults';

const STORAGE_KEY = 'trueppm.featureFlags';

beforeEach(() => {
  localStorage.clear();
  setDeploymentFlagDefaults({});
});

afterEach(() => {
  localStorage.clear();
  setDeploymentFlagDefaults({});
  queryClient.removeQueries({ queryKey: ['edition'] });
});

describe('useDemoFlagDefaults', () => {
  it('turns shell v2 on by default on the read-only demo', async () => {
    queryClient.setQueryData(['edition'], { edition: 'community', demo_read_only: true });
    renderHook(() => useDemoFlagDefaults());
    await waitFor(() => expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(true));
  });

  it('never persists the demo default', async () => {
    queryClient.setQueryData(['edition'], { edition: 'community', demo_read_only: true });
    renderHook(() => useDemoFlagDefaults());
    await waitFor(() => expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(true));
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('leaves shell v2 off on a normal install', () => {
    queryClient.setQueryData(['edition'], { edition: 'community', demo_read_only: false });
    renderHook(() => useDemoFlagDefaults());
    expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(false);
  });

  it('leaves shell v2 off on a server that does not send demo_read_only', () => {
    queryClient.setQueryData(['edition'], { edition: 'community' });
    renderHook(() => useDemoFlagDefaults());
    expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(false);
  });

  it("lets a demo visitor's explicit opt-out win", async () => {
    queryClient.setQueryData(['edition'], { edition: 'community', demo_read_only: true });
    renderHook(() => useDemoFlagDefaults());
    await waitFor(() => expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(true));
    act(() => setFeatureFlag(SHELL_V2_FLAG, false));
    expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(false);
  });
});
