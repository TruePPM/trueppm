import { describe, expect, it } from 'vitest';
import { areaForEvent, areaForPath, areaForProjectView } from './capabilities';

describe('areaForPath', () => {
  it.each([
    ['/projects/ATL/board?fl=1', 'agile'],
    ['/projects/ATL/sprints', 'agile'],
    ['/projects/ATL/product-backlog', 'agile'],
    ['/projects/ATL/resources/heatmap', 'resources'],
    ['/programs/PM/resources', 'resources'],
    ['/resources?q=ana', 'resources'],
    ['/people#x', 'resources'],
    ['/me/timesheet', 'time_cost'],
    ['/agents', 'agents'],
    ['/programs/PM/agents', 'agents'],
  ])('%s belongs to %s', (path, area) => {
    expect(areaForPath(path)).toBe(area);
  });

  it.each([
    '/projects/ATL/schedule',
    '/projects/ATL/settings/agents',
    '/programs/PM/backlog',
    '/me/work',
    '/me/settings/api-tokens',
  ])('%s belongs to no area', (path) => {
    expect(areaForPath(path)).toBeNull();
  });

  it('maps project view keys and preference events', () => {
    expect(areaForProjectView('board')).toBe('agile');
    expect(areaForProjectView('grid')).toBeNull();
    expect(areaForEvent('sprint.commitment_at_risk')).toBe('agile');
    expect(areaForEvent('task.moved_sprint')).toBe('agile');
    expect(areaForEvent('resource.overallocation_digest')).toBe('resources');
    expect(areaForEvent('timesheet.returned')).toBe('time_cost');
    expect(areaForEvent('agent.refused')).toBe('agents');
    expect(areaForEvent('task.assigned')).toBeNull();
  });
});
