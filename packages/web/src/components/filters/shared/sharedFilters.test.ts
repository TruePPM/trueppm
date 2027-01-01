import { describe, expect, it } from 'vitest';
import {
  GRID_FILTERS,
  MAX_QUERY_LENGTH,
  NO_FILTERS,
  SCHEDULE_FILTERS,
  appliedFilterParams,
  boardFilters,
  carriedFilterSearch,
  clearedFilters,
  filterEntries,
  parseSharedFilters,
  serializeSharedFilters,
  withSharedFilters,
  withoutEntry,
  type SharedFilters,
} from './sharedFilters';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const parse = (qs: string) => parseSharedFilters(new URLSearchParams(qs));

const FULL = `q=beam&owner=me,${A}&status=IN_PROGRESS,REVIEW&label=${B}&governance_class=hybrid,flow&due=overdue&sprint=${A}&epic=${B}&critical=1&blocked=1&leaf=1`;
const FULL_FILTERS: SharedFilters = {
  q: 'beam',
  owner: ['me', A],
  status: ['IN_PROGRESS', 'REVIEW'],
  label: [B],
  governance: ['hybrid', 'flow'],
  overdue: true,
  sprint: A,
  epic: B,
  critical: true,
  blocked: true,
  leaf: true,
};

describe('parseSharedFilters', () => {
  it('reads every key, and a canonical link needs no rewrite', () => {
    const r = parse(FULL);
    expect(r.filters).toEqual(FULL_FILTERS);
    expect(r).toMatchObject({ invalid: [], ownerNames: [], needsRewrite: false });
  });

  it('round-trips through the URL', () => {
    const params = withSharedFilters(new URLSearchParams(), FULL_FILTERS);
    expect(parseSharedFilters(params).filters).toEqual(FULL_FILTERS);
  });

  it('is empty for a bare URL', () => {
    expect(parse('task=x&sort=name')).toEqual({
      filters: NO_FILTERS,
      invalid: [],
      ownerNames: [],
      needsRewrite: false,
    });
  });

  it.each([
    ['q', `q=${'x'.repeat(MAX_QUERY_LENGTH + 1)}`],
    ['status', 'status=CANCELLED'],
    ['label', 'label=nope'],
    ['governance_class', 'governance_class=nope'],
    ['due', 'due=soon'],
    ['sprint', 'sprint=nope'],
    ['epic', 'epic=nope'],
    ['critical', 'critical=yes'],
    ['blocked', 'blocked=0'],
    ['leaf', 'leaf=no'],
  ] as const)('drops an invalid %s and reports it', (key, qs) => {
    const r = parse(qs);
    expect(r.filters).toEqual(NO_FILTERS);
    expect(r.invalid.map((v) => v.key)).toEqual([key]);
    expect(r.needsRewrite).toBe(true);
  });

  it('keeps the good values beside a bad one', () => {
    const r = parse('status=REVIEW,BOGUS');
    expect(r.filters.status).toEqual(['REVIEW']);
    expect(r.invalid).toEqual([{ key: 'status', value: 'BOGUS' }]);
  });

  it('takes one sprint and one epic, refusing the rest', () => {
    const r = parse(`sprint=${A},${B}&epic=${B}`);
    expect(r.filters).toMatchObject({ sprint: A, epic: B });
    expect(r.invalid).toEqual([{ key: 'sprint', value: B }]);
  });

  it('accepts sprint=none, user ids, repeated keys and lowercase status', () => {
    const r = parse('sprint=none&owner=42&owner=ME&status=review');
    expect(r.filters).toMatchObject({ sprint: 'none', owner: ['42', 'me'], status: ['REVIEW'] });
    expect(r.invalid).toEqual([]);
    expect(r.needsRewrite).toBe(true);
  });

  it('hands back an owner given by name for the caller to resolve', () => {
    const r = parse('owner=Aisha%20N');
    expect(r.ownerNames).toEqual(['Aisha N']);
    expect(r.filters.owner).toEqual([]);
    expect(r.invalid).toEqual([]);
  });

  it('reads the older label, assignee and due keys', () => {
    const r = parse(`fl=${B}&fa=${A},__unassigned__&fd=overdue,this_week`);
    expect(r.filters).toMatchObject({ label: [B], owner: [A], overdue: true });
    expect(r.needsRewrite).toBe(true);
  });
});

describe('withSharedFilters', () => {
  it('rewrites aliases and keeps every other parameter, including Board-local values', () => {
    const before = new URLSearchParams(
      `task=t1&fl=${B}&fa=${A},__unassigned__&fd=overdue,this_week&fp=high`,
    );
    const after = withSharedFilters(before, parseSharedFilters(before).filters);
    expect(Object.fromEntries(after)).toEqual({
      task: 't1',
      label: B,
      owner: A,
      due: 'overdue',
      fa: '__unassigned__',
      fd: 'this_week',
      fp: 'high',
    });
    expect(parseSharedFilters(after).needsRewrite).toBe(false);
  });
});

describe('what a view can apply', () => {
  const backlogAndReview: SharedFilters = { ...NO_FILTERS, status: ['BACKLOG', 'REVIEW'] };

  it('marks only the inapplicable value and does not send it', () => {
    expect(filterEntries(backlogAndReview, SCHEDULE_FILTERS).map((e) => e.inactiveReason)).toEqual([
      'not on Schedule',
      null,
    ]);
    expect(appliedFilterParams(backlogAndReview, SCHEDULE_FILTERS)).toEqual({ status: 'REVIEW' });
    expect(appliedFilterParams(backlogAndReview, GRID_FILTERS)).toEqual({
      status: 'BACKLOG,REVIEW',
    });
  });

  it('asks for nothing when no value applies', () => {
    expect(appliedFilterParams({ ...NO_FILTERS, status: ['BACKLOG'] }, SCHEDULE_FILTERS)).toEqual(
      {},
    );
  });

  it('loses Backlog on the Board only while it is scoped to a sprint', () => {
    expect(boardFilters(true).cannotApply('status', 'BACKLOG')).toBe('not in a sprint');
    expect(boardFilters(false).cannotApply('status', 'BACKLOG')).toBeNull();
  });

  it('sends leaf=1 to the API as its two row-kind filters, never as `leaf`', () => {
    const late = { ...NO_FILTERS, overdue: true, leaf: true };
    expect(appliedFilterParams(late, GRID_FILTERS)).toEqual({
      due: 'overdue',
      is_cpm_rollup: 'false',
      is_subtask: 'false',
    });
    expect(appliedFilterParams({ ...late, leaf: false }, GRID_FILTERS)).toEqual({ due: 'overdue' });
  });

  it("treats a sprint id as the Board's scope, but sprint=none as a filter", () => {
    const board = boardFilters(true);
    const scoped = { ...NO_FILTERS, sprint: A, critical: true };
    expect(filterEntries(scoped, board).map((e) => e.key)).toEqual(['critical']);
    expect(appliedFilterParams(scoped, board)).toEqual({ critical: '1' });
    expect(clearedFilters(scoped, board)).toEqual({ ...NO_FILTERS, sprint: A });
    expect(clearedFilters(scoped, GRID_FILTERS)).toEqual(NO_FILTERS);
    expect(appliedFilterParams({ ...NO_FILTERS, sprint: 'none' }, board)).toEqual({
      sprint: 'none',
    });
  });
});

describe('withoutEntry', () => {
  it('removes any one value and leaves the rest', () => {
    let filters = FULL_FILTERS;
    for (const entry of filterEntries(FULL_FILTERS, GRID_FILTERS)) {
      const next = withoutEntry(filters, entry);
      expect(filterEntries(next, GRID_FILTERS)).toHaveLength(
        filterEntries(filters, GRID_FILTERS).length - 1,
      );
      filters = next;
    }
    expect(serializeSharedFilters(filters)).toEqual({});
  });
});

describe('the v1 Schedule critical toggle', () => {
  it('reads crit=1 as critical, and writes only the shared key', () => {
    const old = new URLSearchParams('crit=1&ms=1');
    const parsed = parseSharedFilters(old);
    expect(parsed.filters.critical).toBe(true);
    expect(parsed.needsRewrite).toBe(true);
    expect(withSharedFilters(old, parsed.filters).toString()).toBe('ms=1&critical=1');
  });
});

describe('carriedFilterSearch', () => {
  it('carries shared keys between the three views and drops view-local ones', () => {
    expect(carriedFilterSearch('grid', 'board', '?owner=me&sort=name&task=t1&fp=high')).toBe(
      '?owner=me',
    );
    expect(carriedFilterSearch('board', 'schedule', `?fl=${B}&fd=this_week`)).toBe(`?label=${B}`);
  });
  it('carries an owner name that is still waiting for the roster', () => {
    expect(carriedFilterSearch('grid', 'board', '?owner=Aisha')).toBe('?owner=Aisha');
  });
  it('carries nothing to or from another page', () => {
    expect(carriedFilterSearch('sprints', 'grid', `?sprint=${A}`)).toBe('');
    expect(carriedFilterSearch('grid', 'resources', '?q=x')).toBe('');
    expect(carriedFilterSearch('grid', 'board', '?sort=name')).toBe('');
  });
});
