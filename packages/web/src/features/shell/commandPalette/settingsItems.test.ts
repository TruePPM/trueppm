import { describe, expect, it, vi } from 'vitest';
import { buildProjectSettingsMemberNav } from '@/features/settings/projectSettingsNav';
import { buildSettingsFields } from './settingsItems';

const go = vi.fn((path: string) => () => path);

describe('buildSettingsFields (#2324)', () => {
  it('lists workspace fields only for a workspace admin', () => {
    expect(buildSettingsFields(false, null, go)).toEqual([]);
    go.mockClear();
    const items = buildSettingsFields(true, null, go);
    const purge = items.find((i) => i.label === 'Purge schedule');
    expect(purge?.id).toBe('settings:ws:retention:field:Purge schedule');
    expect(purge?.detail).toBe('Workspace · Retention & purge');
    expect(go).toHaveBeenCalledWith('/settings?field=Purge%20schedule#retention');
  });

  it('offers a project member none of the admin-only fields', () => {
    const entity = {
      scope: 'project' as const,
      id: 'p1',
      name: 'Atlas',
      path: '/projects/p1/settings',
      navGroups: buildProjectSettingsMemberNav({ canExportSchedule: true }),
    };
    expect(buildSettingsFields(false, entity, go)).toEqual([]);
  });
});
