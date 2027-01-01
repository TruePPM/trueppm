import { describe, expect, it } from 'vitest';
import type { ApiViewConfig } from '@/hooks/useBoardSavedViews';
import {
  currentFilterParams,
  describeSavedView,
  openSavedView,
  toSavedConfig,
  withSavedView,
} from './savedView';

const config = (over: Partial<ApiViewConfig>): ApiViewConfig => ({
  ...toSavedConfig('grid', {}),
  ...over,
});
const LABEL = '11111111-1111-4111-8111-111111111111';

describe('saving and opening', () => {
  it('gives back every filter it saved', () => {
    const url = new URLSearchParams(
      `q=pump&owner=me&status=REVIEW,IN_PROGRESS&label=${LABEL}&due=overdue&sprint=none&epic=${LABEL}&critical=1&blocked=1&leaf=1`,
    );
    const filters = currentFilterParams('grid', url);
    expect(Object.keys(filters)).toHaveLength(10);
    expect(openSavedView(toSavedConfig('grid', filters), 'schedule')).toEqual({
      applied: filters,
      skipped: [],
    });
  });

  it('counts only the backlog values the backlog itself applies', () => {
    const url = new URLSearchParams('q=login&dor=ready,finished&unestimated=yes');
    expect(currentFilterParams('backlog', url)).toEqual({ q: 'login', dor: 'ready' });
    const junk = new URLSearchParams('dor=finished&unestimated=yes');
    expect(currentFilterParams('backlog', junk)).toEqual({});
    const long = new URLSearchParams({ q: 'x'.repeat(250) });
    expect(currentFilterParams('backlog', long).q).toHaveLength(200);
  });

  it('gives back the backlog filters on the backlog', () => {
    const filters = { q: 'pump', label: LABEL, dor: 'ready', unestimated: '1' };
    expect(openSavedView(toSavedConfig('backlog', filters), 'backlog').applied).toEqual(filters);
  });
});

describe('openSavedView', () => {
  it('names what this view cannot filter by, and applies the rest', () => {
    const saved = config({
      filter_assignees: [LABEL, '__unassigned__'],
      filter_priority: ['high'],
      filter_due: ['overdue', 'this_week'],
      risk_linked_only: true,
    });
    expect(openSavedView(saved, 'grid')).toEqual({
      applied: { owner: LABEL, due: 'overdue' },
      skipped: ['Unassigned only', 'Priority', 'Due this week', 'Risk-linked only'],
    });
    expect(openSavedView(saved, 'backlog').applied).toEqual({});
  });

  it('reads a view saved before the cross-view keys existed', () => {
    const old = { sort: 'priority', filter_labels: [LABEL] } as unknown as ApiViewConfig;
    expect(openSavedView(old, 'grid')).toEqual({ applied: { label: LABEL }, skipped: [] });
  });
});

describe('withSavedView', () => {
  it('replaces the filters and keeps every other setting', () => {
    const prev = new URLSearchParams('mode=outline&owner=r1&q=old');
    const next = withSavedView(
      prev,
      { id: 'v1', saved: config({ filter_critical: true }) },
      'grid',
    );
    expect(Object.fromEntries(next)).toEqual({ mode: 'outline', critical: '1', view: 'v1' });
  });
});

it('describes a view in one line', () => {
  const saved = config({ filter_q: 'pump', filter_assignees: ['me'], filter_status: ['REVIEW'] });
  expect(describeSavedView(saved)).toBe('“pump” · Mine · 1 status');
});
