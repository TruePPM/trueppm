import { describe, expect, it, vi } from 'vitest';
import {
  buildProjectSettingsMemberNav,
  buildProjectSettingsNav,
} from '@/features/settings/projectSettingsNav';
import { ROLE_ADMIN } from '@/lib/roles';
import { buildSettingsFields } from './settingsItems';

const go = vi.fn((path: string) => () => path);

describe('buildSettingsFields (#2324)', () => {
  it('lists workspace fields only for a workspace admin', () => {
    const personal = buildSettingsFields(false, null, go);
    expect(personal.filter((i) => !i.id.startsWith('settings:me:'))).toEqual([]);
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
    const items = buildSettingsFields(false, entity, go);
    expect(items.filter((i) => !i.id.startsWith('settings:me:'))).toEqual([]);
  });

  it('offers personal controls to everyone, linked to their own page', () => {
    go.mockClear();
    const item = buildSettingsFields(false, null, go).find((i) => i.label === 'Date format');
    expect(item?.detail).toBe('Personal · General');
    expect(go).toHaveBeenCalledWith('/me/settings/general?field=Date%20format');
  });

  it('offers a role-gated control only to a caller whose role renders it', () => {
    const entity = (role: number | null) => ({
      scope: 'project' as const,
      id: 'p1',
      name: 'Atlas',
      path: '/projects/p1/settings',
      navGroups: buildProjectSettingsNav({ showTeamTab: true, iterationSingular: 'Sprint' }),
      role,
    });
    const labels = (role: number | null) =>
      buildSettingsFields(false, entity(role), go).map((i) => i.label);
    expect(labels(ROLE_ADMIN)).toContain('Who sees cost');
    expect(labels(null)).not.toContain('Who sees cost');
    expect(labels(null)).toContain('Timezone');
  });
});
