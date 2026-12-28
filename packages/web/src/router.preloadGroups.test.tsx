/**
 * Which pages each shell loads in the background (#5543): read off the real
 * declarations, so a page added without the right group or condition shows here.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PreloadOptions } from '@/lib/preloadableLazy';
import { setFeatureFlag } from '@/lib/featureFlags';

const declared = vi.hoisted(() => [] as Array<{ name: string; options: PreloadOptions }>);

vi.mock('@/lib/preloadableLazy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/preloadableLazy')>();
  return {
    ...actual,
    lazyWithPreload: ((load, options = {}) => {
      const name = /default:\s*\w+\.(\w+)/.exec(load.toString())?.[1] ?? load.toString();
      declared.push({ name, options });
      return actual.lazyWithPreload(load, options);
    }) as typeof actual.lazyWithPreload,
  };
});

/** Every grouped declaration whose condition holds right now. */
const wanted = () =>
  new Set(
    declared
      .filter(({ options }) => options.preload && (options.when?.() ?? true))
      .map(({ name }) => name),
  );

const V2_ONLY = [
  'HomeRoute',
  'WorkPage',
  'PeoplePage',
  'WhatIfPage',
  'ForecastPage',
  'TimesheetApprovalQueue',
  'RatesPanel',
  'GrantsPanel',
  'ContributorHome',
  'PmHome',
  'ExecHome',
  'RmHome',
  'Board2Page',
];
const V1_ONLY = ['BoardView'];
const WORKSPACE_SETTINGS = [
  'WorkspaceSystemHealthShell',
  'SystemHealthOverviewPage',
  'DeadLetterInspectorPage',
  'RetentionPurgePage',
  'WorkspaceTrashPage',
  'DemoDataPage',
  'WorkspaceObservabilityPage',
];

describe('route preload declarations (#5543)', () => {
  beforeAll(async () => {
    await Promise.all([
      import('@/router'),
      import('@/features/people/PeoplePage'),
      import('@/features/shell2/HomeRoute'),
      import('@/features/board/v2/BoardRoute'),
    ]);
  }, 60_000);

  afterEach(() => localStorage.clear());

  it.each([
    ['off', false, V1_ONLY, V2_ONLY],
    ['on', true, V2_ONLY, V1_ONLY],
  ])('with shell_v2 %s, loads only that shell version', (_, flag, loaded, skipped) => {
    setFeatureFlag('shell_v2', flag);
    const names = wanted();
    expect(loaded.filter((n) => !names.has(n))).toEqual([]);
    expect(skipped.filter((n) => names.has(n))).toEqual([]);
  });

  it('keeps the workspace settings sub-pages in their own group', () => {
    const grouped = declared
      .filter(({ options }) => options.preload === 'workspace-settings')
      .map(({ name }) => name);
    expect(grouped.sort()).toEqual([...WORKSPACE_SETTINGS].sort());
  });

  // The v2 command palette, Work page and PM home link to `/programs` too.
  it.each([false, true])('loads the Programs page with shell_v2 %s', (flag) => {
    setFeatureFlag('shell_v2', flag);
    expect(wanted().has('ProgramListPage')).toBe(true);
  });

  it('keeps the guarded workspace settings page in the admin-only group', () => {
    const grouped = declared
      .filter(({ options }) => options.preload === 'workspace-admin')
      .map(({ name }) => name);
    expect(grouped).toEqual(['WorkspaceSettingsPage']);
  });

  it('loads the task page with the project tabs', () => {
    expect(declared.find((d) => d.name === 'TaskDetailPage')?.options.preload).toBe('project');
  });
});
