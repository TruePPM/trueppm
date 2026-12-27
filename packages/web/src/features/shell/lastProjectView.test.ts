import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_REMEMBERED_PROJECTS,
  readLastProjectView,
  resolveProjectLandingView,
  writeLastProjectView,
} from './lastProjectView';

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('resolveProjectLandingView', () => {
  const all = new Set(['overview', 'today', 'board', 'product-backlog', 'schedule']);

  it('returns the last view while it is still visible', () => {
    expect(
      resolveProjectLandingView({ lastView: 'product-backlog', lens: 'pm', visibleViews: all }),
    ).toBe('product-backlog');
  });

  it('falls back to the lens default when the last view has since been hidden', () => {
    const visibleViews = new Set(['overview', 'board']);
    expect(
      resolveProjectLandingView({
        lastView: 'product-backlog',
        lens: 'scrum_master',
        visibleViews,
      }),
    ).toBe('board');
  });

  it('falls back to Overview when the lens default is hidden too', () => {
    expect(
      resolveProjectLandingView({
        lastView: null,
        lens: 'pm',
        visibleViews: new Set(['overview', 'board']),
      }),
    ).toBe('overview');
  });

  it('uses the lens default with no history', () => {
    expect(resolveProjectLandingView({ lastView: null, lens: 'unified', visibleViews: all })).toBe(
      'today',
    );
  });
});

describe('last project view storage', () => {
  it('is keyed per user and per project', () => {
    writeLastProjectView('u1', 'p1', 'board');
    expect(readLastProjectView('u1', 'p1')).toBe('board');
    expect(readLastProjectView('u1', 'p2')).toBeNull();
    expect(readLastProjectView('u2', 'p1')).toBeNull();
  });

  it('stores only known views, so settings, tasks and paths are ignored', () => {
    writeLastProjectView('u1', 'p1', 'board');
    for (const bad of ['settings', 'tasks', 'board?task=t1', '/me/work']) {
      writeLastProjectView('u1', 'p1', bad);
    }
    expect(readLastProjectView('u1', 'p1')).toBe('board');
  });

  it('keeps only the most recently used projects', () => {
    for (let i = 0; i <= MAX_REMEMBERED_PROJECTS; i++) writeLastProjectView('u1', `p${i}`, 'grid');
    expect(readLastProjectView('u1', 'p0')).toBeNull();
    expect(readLastProjectView('u1', `p${MAX_REMEMBERED_PROJECTS}`)).toBe('grid');
  });

  it.each(['{', '{"p1":"board"}', '[["p1"]]', '[["p1","nope"]]', 'null'])(
    'treats corrupt storage %s as empty',
    (raw) => {
      localStorage.setItem('trueppm:last-view:u1', raw);
      expect(readLastProjectView('u1', 'p1')).toBeNull();
    },
  );

  it('survives blocked storage', () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => writeLastProjectView('u1', 'p1', 'board')).not.toThrow();
    expect(readLastProjectView('u1', 'p1')).toBeNull();
  });
});
