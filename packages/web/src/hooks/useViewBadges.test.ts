import { describe, expect, it } from 'vitest';
import { viewBadgesFrom } from './useViewBadges';

const quiet = { sprint: null, wip_over: false, critical_overdue_count: 0 };

describe('viewBadgesFrom (#1465)', () => {
  it('badges nothing when there is nothing to report', () => {
    expect(viewBadgesFrom(undefined)).toEqual({});
    expect(viewBadgesFrom(quiet)).toEqual({});
  });

  it('states the sprint day and trend in words as well as an arrow', () => {
    const behind = viewBadgesFrom({ ...quiet, sprint: { day: 6, total: 10, trend_points: -7 } });
    expect(behind.sprints).toEqual({ short: '6/10 ↘', label: 'day 6 of 10, 7 points behind' });
    const ahead = viewBadgesFrom({ ...quiet, sprint: { day: 2, total: 10, trend_points: 1 } });
    expect(ahead.sprints).toEqual({ short: '2/10 ↗', label: 'day 2 of 10, 1 point ahead' });
  });

  it('says only the day when the trend is withheld', () => {
    const badges = viewBadgesFrom({ ...quiet, sprint: { day: 6, total: 10, trend_points: null } });
    expect(badges.sprints).toEqual({ short: '6/10', label: 'day 6 of 10' });
  });

  it('flags a WIP breach and an overdue critical task', () => {
    const badges = viewBadgesFrom({ ...quiet, wip_over: true, critical_overdue_count: 2 });
    expect(badges.board).toEqual({ short: 'WIP', label: 'over WIP limit' });
    expect(badges.schedule).toEqual({ short: 'Slip', label: '2 critical tasks overdue' });
  });
});
