import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { recordLastTask } from '@/lib/lastTask';

import { useCommandItems } from './useCommandItems';
import { filterCommandItems, type CommandItem } from './commandItems';

// ---- Mocks: data hooks, router, stores ------------------------------------
const navigate = vi.fn();
let currentLocation: { pathname: string; hash: string; search?: string } = {
  pathname: '/',
  hash: '',
};
const areas = vi.hoisted(() => ({ off: new Set<string>() }));
vi.mock('@/features/capabilities/useCapabilities', async () => {
  const { areaForPath } = await import('@/lib/capabilities');
  return {
    useCapabilities: () => ({
      off: areas.off,
      isPathOff: (path: string) => areas.off.has(areaForPath(path) ?? ''),
    }),
  };
});

vi.mock('react-router', () => ({
  useNavigate: () => navigate,
  useLocation: () => currentLocation,
}));

let currentId: string | undefined = 'p1';
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => currentId }));
// Contextual settings sections (#2322): the entity in context and its payload.
let currentProgramId: string | undefined;
let entityProject: Record<string, unknown> | undefined;
let adminSettingsAccess: boolean | undefined;
vi.mock('@/hooks/useProgramId', () => ({ useProgramId: () => currentProgramId }));
vi.mock('@/hooks/useProject', () => ({
  useProject: (pid?: string) => ({ data: pid ? entityProject : undefined }),
}));
vi.mock('@/hooks/useProgram', () => ({
  useProgram: (pid?: string) => ({ data: pid ? { id: pid, name: 'Platform' } : undefined }),
}));
// The palette gates its "Report a bug" action on the workspace setting (#2392);
// stub it so these tier-assembly tests need no QueryClient.
vi.mock('@/features/settings/hooks/useWorkspaceSettings', () => ({
  useWorkspaceSettings: () => ({ data: { feedbackEnabled: true }, isLoading: false }),
}));

vi.mock('@/hooks/useProjects', () => ({
  useProjects: () => ({
    data: [
      { id: 'p1', name: 'Atlas', methodology: 'HYBRID' },
      { id: 'p2', name: 'Hoover Dam', methodology: 'WATERFALL' },
      ...extraProjects,
    ],
  }),
}));
let extraProjects: object[] = [];
let extraPrograms: object[] = [];
vi.mock('@/hooks/usePrograms', () => ({
  usePrograms: () => ({
    data: [{ id: 'prog1', name: 'Platform', code: 'PLT' }, ...extraPrograms],
  }),
}));

// People tier (ADR-0401): server resource search. Default to no results; a test
// sets `peopleResults` + a query to assert the person items. `resourceSearch` is a
// spy so the enabled/gating argument can be asserted.
let peopleResults: { id: string; name: string; kind?: 'person' | 'ai_agent' }[] = [];
const resourceSearch = vi.fn((_query: string, _enabled?: boolean) => ({ data: peopleResults }));
vi.mock('@/hooks/useResourceSearch', () => ({
  useResourceSearch: (query: string, enabled?: boolean) => resourceSearch(query, enabled),
}));

// Epic/Story omni-search tier (ADR-0508 D4/#2103): server search across programs.
// Default to no results; a test sets `omniResults` + a query to assert epic/story
// items. `omniSearch` is a spy so the enabled/gating argument can be asserted.
let omniResults: import('@/api/types').OmniSearchResult[] = [];
let omniHasMore = false;
const omniSearch = vi.fn((_query: string, _enabled?: boolean) => ({
  data: omniResults,
  hasMore: omniHasMore,
}));
vi.mock('@/hooks/useOmniSearch', () => ({
  useOmniSearch: (query: string, enabled?: boolean) => omniSearch(query, enabled),
}));

// Find-by-key tier (#3888). Default to no resolution; a test sets `resolvedRef`.
let resolvedRef: import('@/api/types').ResolveResponse | null | undefined;
vi.mock('@/hooks/usePaletteRefLookup', () => ({
  usePaletteRefLookup: () => resolvedRef,
}));

// Recent-projects tier (ADR-0508/#1557). Default to no rows; a test sets
// `recentResults` + a cold (empty) query to assert the recent items. `recentSearch`
// is a spy so the cold-only enabled gating can be asserted.
let recentResults: {
  id: string;
  name: string;
  program_id: string | null;
  program_name: string | null;
  visited_at: string;
}[] = [];
const recentSearch = vi.fn((_enabled?: boolean) => ({ data: recentResults }));
vi.mock('@/hooks/useRecentProjects', () => ({
  useRecentProjects: (enabled?: boolean) => recentSearch(enabled),
}));

// Pinned tier (#2390). Default to no pins; a test sets `pinnedResults` + a cold
// (empty) query to assert the pinned items. `togglePin` is a spy so the palette's
// pin/unpin commands can be asserted without a live mutation.
let pinnedResults: import('@/api/types').PinnedItem[] = [];
const togglePin = vi.fn();
vi.mock('@/hooks/usePins', () => ({
  usePinned: () => ({ data: pinnedResults }),
  useTogglePin: () => ({ mutate: togglePin, isPending: false }),
}));

// Deterministic relative-time so the recent detail line is stable in assertions.
vi.mock('@/lib/formatRelative', () => ({ formatRelative: () => '2h ago' }));

// Tier-2 hooks. NOTE: the real `useScheduleTasks` falls back to the *route* project
// when handed `undefined`, so it returns tasks even with the palette closed — the
// gating happens in useCommandItems, not here. The default mock mirrors the polite
// arg-honouring shape, but `scheduleTasks` is a spy so a test can simulate the real
// route-fallback (tasks present regardless of the arg).
type MockTask = {
  id: string;
  name: string;
  wbs?: string;
  status?: string;
  shortId?: string;
  qualifiedId?: string;
  sprintId?: string | null;
};
const scheduleTasks = vi.fn((pid?: string): { tasks: MockTask[] | undefined } => ({
  tasks: pid
    ? [{ id: 't1', name: 'Wire OAuth', wbs: '1.4.2', status: 'IN_PROGRESS', shortId: 'A1B2' }]
    : undefined,
}));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: (pid?: string) => scheduleTasks(pid),
}));
// Active sprint (Tier-2). A spy so a test can force "no active sprint" and assert
// the sprintTask/task split degrades to all-`task` (ADR-0508). Default: an ACTIVE
// sprint `s1` for a routed project, none off-route.
const activeSprintFn = vi.fn((pid?: string) => ({
  sprint: pid ? { id: 's1', name: 'Sprint 14', state: 'ACTIVE' } : null,
}));
vi.mock('@/hooks/useSprints', () => ({
  useActiveSprint: (pid?: string) => activeSprintFn(pid),
}));
// Shared jump-to-current-sprint targets (#1594). Mirrors the real hook: an
// in-context target for the routed project, empty off-route. Its own combining /
// de-dup logic is covered in useCurrentSprintTargets.test.ts.
const sprintTargets = vi.fn((pid?: string) =>
  pid
    ? [
        {
          projectId: pid,
          projectName: 'Atlas',
          sprintId: 's1',
          sprintName: 'Sprint 14',
          path: `/projects/${pid}/board?sprint=s1`,
        },
      ]
    : [],
);
vi.mock('@/hooks/useCurrentSprintTargets', () => ({
  useCurrentSprintTargets: (pid?: string) => sprintTargets(pid),
}));
const canManage = vi.fn((pid?: string) => !!pid);
vi.mock('@/hooks/useMyFacets', () => ({ useCanManageBacklog: (pid?: string) => canManage(pid) }));

// Per-user nav visibility (ADR-0139). Default to nothing hidden; a test mutates
// `hiddenViews` to assert the "Go to {label}" jumps appear. `userWorkspaceRole`
// gates the admin-only Workspace-settings jump (#2298); default non-admin.
let hiddenViews: string[] = [];
let userWorkspaceRole: number | undefined;
let userRoleContext: string | undefined;
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: {
      id: 'u1',
      hidden_views: hiddenViews,
      workspace_role: userWorkspaceRole,
      role_context: userRoleContext,
      can_access_admin_settings: adminSettingsAccess,
    },
    isLoading: false,
  }),
}));
vi.mock('@/hooks/useIterationLabel', () => ({
  useIterationLabel: () => ({ singular: 'Sprint', plural: 'Sprints' }),
}));

// Label catalog tier (#2334). `labelsQuery` is a spy so the Tier-2 gating
// argument (the project id, undefined while the palette is closed) is assertable.
let labelCatalog: { id: string; name: string; color: string; taskCount: number }[] = [];
const labelsQuery = vi.fn((_projectId?: string) => ({ data: labelCatalog }));
vi.mock('@/hooks/useLabels', () => ({
  useLabels: (projectId?: string) => labelsQuery(projectId),
}));

vi.mock('@/stores/themeStore', () => ({
  useThemeStore: (sel: (s: unknown) => unknown) => sel({ theme: 'dark', setTheme: vi.fn() }),
}));
vi.mock('@/stores/shellStore', () => ({
  useShellStore: (sel: (s: unknown) => unknown) => sel({ toggleSidebar: vi.fn() }),
}));
const setOpen = vi.fn();
vi.mock('@/stores/commandPaletteStore', () => ({
  useCommandPaletteStore: (sel: (s: unknown) => unknown) => sel({ setOpen }),
}));
const openNew = vi.fn();
vi.mock('@/features/timeentry/timeEditStore', () => ({
  useTimeEditStore: (sel: (s: unknown) => unknown) => sel({ openNew }),
}));
// Role in the LAST task's project (#1211). A spy so the gate argument is assertable.
let lastTaskRole: number | null = 100;
const roleFor = vi.fn((_pid?: string) => ({ role: lastTaskRole }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: (pid?: string) => roleFor(pid),
}));
const openTask = vi.fn();
vi.mock('@/stores/taskDrawerStore', () => ({
  useTaskDrawerStore: (sel: (s: unknown) => unknown) => sel({ openTask }),
}));

const byId = (items: CommandItem[]) => new Map(items.map((i) => [i.id, i]));

afterEach(() => {
  currentId = 'p1';
  currentProgramId = undefined;
  currentLocation = { pathname: '/', hash: '' };
  entityProject = undefined;
  adminSettingsAccess = undefined;
  hiddenViews = [];
  userWorkspaceRole = undefined;
  peopleResults = [];
  recentResults = [];
  omniResults = [];
  omniHasMore = false;
  resolvedRef = undefined;
  labelCatalog = [];
  pinnedResults = [];
  extraProjects = [];
  extraPrograms = [];
  lastTaskRole = 100;
  window.localStorage.clear();
  vi.clearAllMocks();
  canManage.mockImplementation((pid?: string) => !!pid);
  sprintTargets.mockImplementation((pid?: string) =>
    pid
      ? [
          {
            projectId: pid,
            projectName: 'Atlas',
            sprintId: 's1',
            sprintName: 'Sprint 14',
            path: `/projects/${pid}/board?sprint=s1`,
          },
        ]
      : [],
  );
  scheduleTasks.mockImplementation((pid?: string) => ({
    tasks: pid
      ? [{ id: 't1', name: 'Wire OAuth', wbs: '1.4.2', status: 'IN_PROGRESS', shortId: 'A1B2' }]
      : undefined,
  }));
  activeSprintFn.mockImplementation((pid?: string) => ({
    sprint: pid ? { id: 's1', name: 'Sprint 14', state: 'ACTIVE' } : null,
  }));
});

describe('useCommandItems — tier assembly', () => {
  it('builds Tier-1 jump targets for every program and project', () => {
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    expect(items.get('jump:program:prog1')?.label).toBe('Platform');
    // The program key finds the row too (#3888).
    expect(items.get('jump:program:prog1')?.keywords).toBe('PLT');
    expect(items.get('jump:project:p1')?.label).toBe('Atlas');
    expect(items.get('jump:project:p2')?.label).toBe('Hoover Dam');
  });

  it('finds a task by its qualified id', () => {
    scheduleTasks.mockImplementation(() => ({
      tasks: [{ id: 't1', name: 'Wire OAuth', shortId: 'A1B2', qualifiedId: 'PLAT-T-10' }],
    }));
    const { result } = renderHook(() => useCommandItems(true));
    expect(byId(result.current).get('task:t1')?.keywords).toContain('PLAT-T-10');
  });

  it('offers a My Assets jump next to My Work that opens /me/assets (#5568)', () => {
    const { result } = renderHook(() => useCommandItems(true));
    const ids = result.current.map((i) => i.id);
    expect(ids.indexOf('jump:my-assets')).toBe(ids.indexOf('jump:my-work') + 1);
    const jump = byId(result.current).get('jump:my-assets');
    expect(jump?.label).toBe('My Assets');
    jump?.run();
    expect(navigate).toHaveBeenCalledWith('/me/assets');
  });

  it.each(['my assets', 'files', 'links', 'attachments', 'documents'])(
    'finds My Assets when searching %s (#5568)',
    (query) => {
      const { result } = renderHook(() => useCommandItems(true));
      const hits = filterCommandItems(result.current, query).map((i) => i.id);
      expect(hits).toContain('jump:my-assets');
    },
  );

  it('offers Personal settings to any role, and hides the admin-only Workspace jumps for non-admins (#2298, #2319)', () => {
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    expect(items.get('jump:personal-settings')?.label).toBe('Personal settings');
    // Admin-only entries are HIDDEN (not shown-disabled) for a member — no dead
    // end. Trash lives under the admin-gated /settings tree, so its cold jump is
    // gated too (fixes the pre-#2319 bounce where a member could click it).
    expect(items.has('jump:workspace-settings')).toBe(false);
    expect(items.has('jump:trash')).toBe(false);
  });

  it('adds the Workspace settings + Trash jumps only for a workspace admin (#2298, #2319)', () => {
    userWorkspaceRole = 300;
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    expect(items.get('jump:workspace-settings')?.label).toBe('Workspace settings');
    expect(items.get('jump:trash')?.label).toBe('Trash');
  });

  it('indexes individual settings sections as a query-only "settings" group (#2319)', () => {
    userWorkspaceRole = 300;
    const { result } = renderHook(() => useCommandItems(true, 'sso'));
    const items = byId(result.current);
    // Workspace section derived from the shared workspaceNav builder, admin-gated,
    // tagged Workspace, deep-linking to the /settings anchor.
    const sso = items.get('settings:ws:sso');
    expect(sso?.label).toBe('Single sign-on');
    expect(sso?.group).toBe('settings');
    expect(sso?.detail).toBe('Workspace');
    sso?.run();
    expect(navigate).toHaveBeenCalledWith('/settings#sso');
    // Keyword synonym matches (the builder carries "oidc"): both surfaces share it.
    expect(sso?.keywords).toContain('oidc');
    // Personal sections are ungated and tagged Personal.
    const tokens = items.get('settings:me:/me/settings/api-tokens');
    expect(tokens?.label).toBe('API tokens');
    expect(tokens?.detail).toBe('Personal');
    // Trash is NOT duplicated into the section group — it stays the cold jump.
    expect(items.has('settings:ws:trash')).toBe(false);
  });

  describe('in-context entity settings sections (#2322)', () => {
    const project = { id: 'p1', name: 'Atlas', methodology: 'HYBRID', iteration_label: null };
    const sections = (prefix: string) => {
      const { result } = renderHook(() => useCommandItems(true, ''));
      return result.current.filter((i) => i.id.startsWith(prefix));
    };

    it('indexes a project admin’s sections, scoped by name and deep-linked by hash', () => {
      entityProject = { ...project, my_role: 300 };
      userWorkspaceRole = 300;
      const items = sections('settings:');
      const calendars = items.find((i) => i.id === 'settings:project:p1:calendars');
      expect(calendars?.detail).toBe('Project · Atlas');
      calendars?.run();
      expect(navigate).toHaveBeenCalledWith('/projects/p1/settings#calendars');
      // The workspace section of a similar name stays distinguishable, and second.
      const ws = items.findIndex((i) => i.id === 'settings:ws:calendar');
      expect(items[ws]?.detail).toBe('Workspace');
      expect(items.indexOf(calendars!)).toBeLessThan(ws);
    });

    it('returns no section rows for the entity name or scope word alone', () => {
      entityProject = { ...project, my_role: 300 };
      userWorkspaceRole = 300;
      const items = sections('settings:');
      const hits = (q: string) => filterCommandItems(items, q).map((i) => i.id);
      expect(hits('atlas')).toEqual([]);
      // "Project ·" is in every row's detail; only a section's own words may match.
      expect(hits('project ·')).toEqual([]);
      for (const hit of filterCommandItems(items, 'project')) {
        if (!hit.id.startsWith('settings:project:')) continue;
        expect(`${hit.label} ${hit.keywords ?? ''}`.toLowerCase()).toContain('project');
      }
      expect(hits('working calendar')).toContain('settings:project:p1:calendars');
    });

    it('lists only the member rail for a project member', () => {
      entityProject = { ...project, my_role: 100 };
      expect(sections('settings:project:').map((i) => i.id)).toEqual([
        'settings:project:p1:template-divergence',
        'settings:project:p1:effective-configuration',
        'settings:project:p1:baselines',
      ]);
    });

    it('omits the agile-only sections on a waterfall project', () => {
      entityProject = { ...project, methodology: 'WATERFALL', my_role: 300 };
      const ids = sections('settings:project:').map((i) => i.id);
      expect(ids).toContain('settings:project:p1:general');
      expect(ids).not.toContain('settings:project:p1:signal-privacy');
    });

    it('lists nothing while the project is unresolved', () => {
      expect(sections('settings:project:')).toEqual([]);
    });

    it('returns no program section rows for the program name alone', () => {
      currentId = undefined;
      currentProgramId = 'prog1';
      adminSettingsAccess = true;
      const items = sections('settings:program:');
      expect(items.length).toBeGreaterThan(0);
      expect(filterCommandItems(items, 'platform')).toEqual([]);
    });

    it('indexes program sections only for a user who can open program settings', () => {
      currentId = undefined;
      currentProgramId = 'prog1';
      expect(sections('settings:program:')).toEqual([]);
      adminSettingsAccess = true;
      const risk = sections('settings:program:').find(
        (i) => i.id === 'settings:program:prog1:risk',
      );
      expect(risk?.detail).toBe('Program · Platform');
      risk?.run();
      expect(navigate).toHaveBeenCalledWith('/programs/prog1/settings#risk');
    });
  });

  it('badges only the operator-status sections read-only (#2326)', () => {
    userWorkspaceRole = 300;
    const { result } = renderHook(() => useCommandItems(true, ''));
    expect(result.current.filter((i) => i.badge === 'Read-only').map((i) => i.id)).toEqual([
      'settings:ws:rate-limit',
      'settings:ws:observability',
    ]);
  });

  describe('recent settings (#2325)', () => {
    const recents = (query = '') =>
      renderHook(() => useCommandItems(true, query)).result.current.filter(
        (i) => i.group === 'recentSettings',
      );

    it('records a visited section and offers it on the cold palette only', () => {
      userWorkspaceRole = 300;
      currentLocation = { pathname: '/settings', hash: '#sso' };
      renderHook(() => useCommandItems(false, ''));
      expect(recents().map((i) => [i.label, i.detail])).toEqual([['Single sign-on', 'Workspace']]);
      expect(recents('s')).toEqual([]);
    });

    it('drops a section the user can no longer open', () => {
      userWorkspaceRole = 100;
      window.localStorage.setItem(
        'trueppm:recent-settings:u1',
        JSON.stringify(['settings:ws:sso', 'settings:ws:gone', 'settings:me:/me/settings/general']),
      );
      expect(recents().map((i) => i.id)).toEqual(['recent-settings:me:/me/settings/general']);
    });
  });

  it('omits admin-only workspace settings sections for a non-admin, keeping personal ones (#2319)', () => {
    const { result } = renderHook(() => useCommandItems(true, 'general'));
    const items = byId(result.current);
    expect(items.has('settings:ws:general')).toBe(false);
    // Personal "General" still indexed for any role.
    expect(items.get('settings:me:/me/settings/general')?.detail).toBe('Personal');
  });

  it('builds a global people tier from the resource search, deep-linking to the catalog (#1940)', () => {
    peopleResults = [
      { id: 'r1', name: 'Ann Rivera' },
      { id: 'r2', name: 'Ben Cho' },
    ];
    const { result } = renderHook(() => useCommandItems(true, 'an'));
    const items = byId(result.current);
    const ann = items.get('person:r1');
    expect(ann?.label).toBe('Ann Rivera');
    expect(ann?.group).toBe('person');
    expect(ann?.tag).toBe('Person');
    // deep-links to the org catalog pre-filtered to the name
    ann?.run();
    expect(navigate).toHaveBeenCalledWith('/resources?q=Ann%20Rivera');
    // the search hook was gated ON (open + non-empty query)
    expect(resourceSearch).toHaveBeenCalledWith('an', true);
  });

  it('tags a non-human by its kind, never as a person', () => {
    peopleResults = [{ id: 'r9', name: 'Planner bot', kind: 'ai_agent' }];
    const { result } = renderHook(() => useCommandItems(true, 'pl'));
    const bot = byId(result.current).get('person:r9');
    expect(bot?.tag).toBe('AI agent');
    expect(bot?.resourceKind).toBe('ai_agent');
    expect(bot?.keywords).not.toContain('person');
  });

  it('gates the people search OFF when the query is empty (no cold catalog fetch)', () => {
    peopleResults = [{ id: 'r1', name: 'Ann Rivera' }];
    const { result } = renderHook(() => useCommandItems(true, '   '));
    expect(result.current.some((i) => i.group === 'person')).toBe(false);
    expect(resourceSearch).toHaveBeenCalledWith('', false);
  });

  it('builds Epic/Story omni-search items grouped by agile type with breadcrumbs (#2103)', () => {
    omniResults = [
      {
        id: 'ep1',
        kind: 'task',
        type: 'epic',
        title: 'Login flow',
        program_id: 'prog1',
        program_name: 'Platform',
        project_id: 'p1',
        project_name: 'Atlas',
        parent_epic_id: null,
        parent_epic_name: null,
      },
      {
        id: 'bi1',
        kind: 'backlog_item',
        type: 'story',
        title: 'Login rate limiting',
        program_id: 'prog1',
        program_name: 'Platform',
        project_id: null,
        project_name: null,
        parent_epic_id: null,
        parent_epic_name: null,
      },
    ];
    const { result } = renderHook(() => useCommandItems(true, 'login'));
    const items = byId(result.current);

    const epic = items.get('omni:task:ep1');
    expect(epic?.group).toBe('epic');
    expect(epic?.tag).toBe('Epic');
    expect(epic?.detail).toBe('Platform ▸ Atlas');
    epic?.run();
    expect(navigate).toHaveBeenCalledWith('/projects/p1/schedule?task=ep1');

    const story = items.get('omni:backlog_item:bi1');
    expect(story?.group).toBe('story');
    expect(story?.tag).toBe('Story');
    expect(story?.detail).toBe('Platform ▸ Backlog');
    story?.run();
    expect(navigate).toHaveBeenCalledWith('/programs/prog1/backlog');

    // The omni-search hook was gated ON (open + non-empty query).
    expect(omniSearch).toHaveBeenCalledWith('login', true);
  });

  it('marks omni rows when the server holds more matches than it returned (#3895)', () => {
    omniHasMore = true;
    omniResults = [
      {
        id: 'ep1',
        kind: 'task',
        type: 'epic',
        title: 'Login flow',
        program_id: 'prog1',
        program_name: 'Platform',
        project_id: 'p1',
        project_name: 'Atlas',
        parent_epic_id: null,
        parent_epic_name: null,
      },
    ];
    const { result } = renderHook(() => useCommandItems(true, 'login'));
    expect(byId(result.current).get('omni:task:ep1')?.moreOnServer).toBe(true);
  });

  it('leads with the resolved reference row and opens it under the current key (#3888)', () => {
    resolvedRef = {
      type: 'task',
      id: 't10',
      project_id: 'p1',
      program_id: null,
      key: 'CORE',
      canonical_ref: 'CORE-T-10',
    };
    const { result } = renderHook(() => useCommandItems(true, 'PLAT-T-10'));
    const first = result.current[0];
    expect(first).toMatchObject({ label: 'CORE-T-10', group: 'reference', tag: 'Task' });
    first?.run();
    expect(navigate).toHaveBeenCalledWith(
      expect.stringMatching(/^\/projects\/CORE\/.+\?task=t10$/),
    );
  });

  it('builds no reference row when the resolver found nothing (#3888)', () => {
    resolvedRef = null;
    const { result } = renderHook(() => useCommandItems(true, 'NOPE-T-1'));
    expect(result.current.some((i) => i.group === 'reference')).toBe(false);
  });

  it('gates the Epic/Story omni-search OFF when the query is empty', () => {
    omniResults = [
      {
        id: 'ep1',
        kind: 'task',
        type: 'epic',
        title: 'Login flow',
        program_id: 'prog1',
        program_name: 'Platform',
        project_id: 'p1',
        project_name: 'Atlas',
        parent_epic_id: null,
        parent_epic_name: null,
      },
    ];
    const { result } = renderHook(() => useCommandItems(true, '   '));
    expect(result.current.some((i) => i.group === 'epic' || i.group === 'story')).toBe(false);
    expect(omniSearch).toHaveBeenCalledWith('', false);
  });

  it('gates the Tier-1 Backlog target to non-Waterfall projects; Board is universal', () => {
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    expect(items.has('backlog:p1')).toBe(true); // HYBRID
    expect(items.has('backlog:p2')).toBe(false); // WATERFALL — no backlog
    expect(items.has('board:p1')).toBe(true);
    expect(items.has('board:p2')).toBe(true);
  });

  it('builds Tier-2 task results that open the drawer in place', () => {
    const { result } = renderHook(() => useCommandItems(true));
    const task = byId(result.current).get('task:t1');
    expect(task?.group).toBe('task');
    expect(task?.label).toBe('Open task: Wire OAuth');
    expect(task?.detail).toBe('1.4.2 · In progress');
    task?.run();
    expect(openTask).toHaveBeenCalledWith(expect.objectContaining({ id: 't1' }), 'p1');
    expect(navigate).not.toHaveBeenCalled(); // opens drawer, does not navigate
  });

  it('builds the top-ranked sprint jump + in-context retro target when a sprint is active', () => {
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    // The board jump is the first-class, top-ranked `sprint` group (#1594)…
    const jump = items.get('sprint:s1');
    expect(jump?.label).toBe('Current sprint — Sprint 14');
    expect(jump?.group).toBe('sprint');
    expect(jump?.detail).toBe('Atlas');
    // …the retro jump stays as an in-context `current` target.
    const retro = items.get('current:retro:p1');
    expect(retro?.label).toBe('Open Sprint 14 retro');
    // …and deep-links the active sprint so the view selects it directly (#2046).
    retro?.run();
    expect(navigate).toHaveBeenCalledWith('/projects/p1/sprints?sprint=s1');
    expect(items.has('current:active-sprint:p1')).toBe(false);
  });

  it('role-gates the grooming target on the manage-backlog capability', () => {
    canManage.mockImplementation((pid?: string) => !!pid); // PO/Admin
    const groomed = renderHook(() => useCommandItems(true));
    expect(byId(groomed.result.current).has('current:groom:p1')).toBe(true);

    canManage.mockImplementation(() => false); // contributor
    const plain = renderHook(() => useCommandItems(true));
    expect(byId(plain.result.current).has('current:groom:p1')).toBe(false);
  });

  it('offers "Go to Decisions" for the current project (#1783)', () => {
    const { result } = renderHook(() => useCommandItems(true));
    byId(result.current).get('current:decisions:p1')?.run();
    expect(navigate).toHaveBeenCalledWith('/projects/p1/reports?tab=decisions');
  });

  // ADR-0139 — hidden views stay reachable via ⌘K
  it('emits a "Go to {label}" jump for each personally-hidden, methodology-visible view', () => {
    hiddenViews = ['schedule', 'reports'];
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    expect(items.get('current:hidden-view:p1:schedule')?.label).toBe('Go to Schedule');
    expect(items.get('current:hidden-view:p1:reports')?.label).toBe('Go to Reports');
    expect(items.get('current:hidden-view:p1:schedule')?.tag).toBe('View');
  });

  it('keeps the shared filter on a jump between filtered views', () => {
    hiddenViews = ['schedule', 'reports'];
    currentLocation = { pathname: '/projects/p1/grid', search: '?critical=1', hash: '' };
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    items.get('current:hidden-view:p1:schedule')?.run();
    expect(navigate).toHaveBeenLastCalledWith('/projects/p1/schedule?critical=1');
    items.get('current:hidden-view:p1:reports')?.run();
    expect(navigate).toHaveBeenLastCalledWith('/projects/p1/reports');
  });

  it('does not surface a hidden view that the methodology already hides', () => {
    // p2 (Hoover Dam) is WATERFALL — sprints is methodology-hidden, so even if the
    // user hid it globally, ⌘K does not offer a jump to it on this project.
    currentId = 'p2';
    hiddenViews = ['sprints'];
    const { result } = renderHook(() => useCommandItems(true));
    expect(byId(result.current).has('current:hidden-view:p2:sprints')).toBe(false);
  });

  it('emits no hidden-view jumps when nothing is hidden', () => {
    const { result } = renderHook(() => useCommandItems(true));
    expect([...byId(result.current).keys()].some((k) => k.startsWith('current:hidden-view:'))).toBe(
      false,
    );
  });

  it('emits no Tier-2 items off a project route', () => {
    currentId = undefined;
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    expect([...items.keys()].some((k) => k.startsWith('task:'))).toBe(false);
    expect([...items.keys()].some((k) => k.startsWith('current:'))).toBe(false);
    // Tier-1 still present.
    expect(items.has('jump:project:p1')).toBe(true);
  });

  it('disables Tier-2 detail fetches while the palette is closed (enabled=false)', () => {
    const { result } = renderHook(() => useCommandItems(false));
    const items = byId(result.current);
    expect([...items.keys()].some((k) => k.startsWith('task:'))).toBe(false);
    expect([...items.keys()].some((k) => k.startsWith('current:'))).toBe(false);
    expect(items.has('jump:project:p1')).toBe(true);
  });

  // Regression (#647): the real useScheduleTasks falls back to the route project
  // when handed `undefined`, so `tasks` is populated even while the palette is
  // closed. Gating the Tier-2 loop on the raw route id (not the enabled id) built
  // task items off route data on every project route — and route task payloads can
  // omit `status`, which crashed the whole app via formatStatus(undefined).
  it('builds no task items while closed even when the tasks hook returns route tasks', () => {
    scheduleTasks.mockImplementation(() => ({
      tasks: [{ id: 't9', name: 'Legacy task', wbs: '2.1' /* route payload, no status */ }],
    }));
    const { result } = renderHook(() => useCommandItems(false));
    const items = byId(result.current);
    expect([...items.keys()].some((k) => k.startsWith('task:'))).toBe(false);
  });

  it('tolerates a task with no status — detail line drops the status segment', () => {
    scheduleTasks.mockImplementation(() => ({
      tasks: [{ id: 't9', name: 'Legacy task', wbs: '2.1' /* no status */ }],
    }));
    const { result } = renderHook(() => useCommandItems(true));
    const task = byId(result.current).get('task:t9');
    expect(task?.detail).toBe('2.1');
  });

  // ---- Recent-projects tier (ADR-0508/#1557) --------------------------------
  it('builds the cold-only Recent group with a program breadcrumb + recency hint', () => {
    recentResults = [
      { id: 'p1', name: 'Atlas', program_id: 'prog1', program_name: 'Platform', visited_at: 'x' },
      { id: 'p2', name: 'Solo', program_id: null, program_name: null, visited_at: 'y' },
    ];
    const { result } = renderHook(() => useCommandItems(true, '')); // cold
    const items = byId(result.current);
    const atlas = items.get('recent:p1');
    expect(atlas?.group).toBe('recent');
    expect(atlas?.tag).toBe('Project');
    expect(atlas?.label).toBe('Atlas'); // bare name, no "Open:" prefix
    expect(atlas?.detail).toBe('Platform · 2h ago');
    // A project with no program drops the breadcrumb, keeping only recency.
    expect(items.get('recent:p2')?.detail).toBe('2h ago');
    // Opens the project; the bare URL resolves the view.
    atlas?.run();
    expect(navigate).toHaveBeenCalledWith('/projects/p1');
    // The hook was gated ON only because the query is empty (cold).
    expect(recentSearch).toHaveBeenCalledWith(true);
  });

  it("lists the caller's pins cold, ABOVE Recent", () => {
    pinnedResults = [
      {
        kind: 'project',
        id: 'p9',
        name: 'Harbor Point',
        code: 'HP',
        program_id: 'prog1',
        program_name: 'Platform',
        pinned_at: 'z',
        position: null,
      },
    ];
    recentResults = [
      { id: 'p1', name: 'Atlas', program_id: 'prog1', program_name: 'Platform', visited_at: 'x' },
    ];
    const { result } = renderHook(() => useCommandItems(true, '')); // cold
    const items = result.current;
    const harbor = byId(items).get('pinned:project:p9');
    expect(harbor?.group).toBe('pinned');
    expect(harbor?.tag).toBe('Project');
    expect(harbor?.detail).toBe('Platform');
    // A pin is a standing intent; a recent visit is only where the user happened
    // to be. The declared one leads.
    expect(items.findIndex((i) => i.group === 'pinned')).toBeLessThan(
      items.findIndex((i) => i.group === 'recent'),
    );
    harbor?.run();
    expect(navigate).toHaveBeenCalledWith('/projects/p9');
  });

  it('drops the Pinned strip once a query is typed', () => {
    pinnedResults = [
      {
        kind: 'program',
        id: 'g9',
        name: 'Port Modernization',
        code: null,
        program_id: null,
        program_name: null,
        pinned_at: 'z',
        position: null,
      },
    ];
    const { result } = renderHook(() => useCommandItems(true, 'port'));
    expect(result.current.some((i) => i.group === 'pinned')).toBe(false);
  });

  it('exposes Pin/Unpin as searchable commands, but only once a query is typed', () => {
    // Cold, an Unpin command for every reachable project would bury the
    // navigation the palette exists to provide.
    const cold = renderHook(() => useCommandItems(true, ''));
    expect(cold.result.current.some((i) => i.id.startsWith('action:pin:'))).toBe(false);

    const { result } = renderHook(() => useCommandItems(true, 'atlas'));
    const cmd = byId(result.current).get('action:pin:project:p1');
    expect(cmd?.label).toBe('Pin Atlas');
    expect(cmd?.group).toBe('action');
    cmd?.run();
    expect(togglePin).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'project', id: 'p1', next: true }),
    );
  });

  it('carries a pin target on navigable project and program rows', () => {
    const { result } = renderHook(() => useCommandItems(true, ''));
    const items = byId(result.current);
    expect(items.get('jump:project:p1')?.pinTarget).toEqual({
      kind: 'project',
      id: 'p1',
      name: 'Atlas',
      pinned: false,
    });
    expect(items.get('jump:program:prog1')?.pinTarget).toMatchObject({
      kind: 'program',
      id: 'prog1',
    });
  });

  it('leaves out a program that will not open, and pins only what the person can pin', () => {
    extraPrograms = [{ id: 'closed', name: 'Port Expansion', code: 'PORT', my_role: null }];
    extraProjects = [{ id: 'read', name: 'Read Only', methodology: 'HYBRID', myRole: null }];
    pinnedResults = [
      {
        kind: 'project',
        id: 'read',
        name: 'Read Only',
        code: null,
        program_id: null,
        program_name: null,
        pinned_at: 'z',
        position: null,
      },
    ];
    const cold = byId(renderHook(() => useCommandItems(true, '')).result.current);
    expect(cold.has('jump:program:prog1')).toBe(true);
    expect(cold.has('jump:program:closed')).toBe(false);
    // The project opens, so it stays; only its pin is withheld.
    expect(cold.has('jump:project:read')).toBe(true);
    expect(cold.get('jump:project:read')?.pinTarget).toBeUndefined();
    expect(cold.has('pinned:project:read')).toBe(true);
    expect(cold.get('pinned:project:read')?.pinTarget).toBeUndefined();

    const typed = byId(renderHook(() => useCommandItems(true, 'r')).result.current);
    expect(typed.has('action:pin:project:p1')).toBe(true);
    expect(typed.has('action:pin:project:read')).toBe(false);
    expect(typed.has('action:pin:program:closed')).toBe(false);
  });

  it('drops Recent and gates its fetch OFF once a query is typed', () => {
    recentResults = [
      { id: 'p1', name: 'Atlas', program_id: 'prog1', program_name: 'Platform', visited_at: 'x' },
    ];
    const { result } = renderHook(() => useCommandItems(true, 'atl'));
    expect(result.current.some((i) => i.group === 'recent')).toBe(false);
    expect(recentSearch).toHaveBeenCalledWith(false);
  });

  it('does not build Recent while the palette is closed', () => {
    recentResults = [
      { id: 'p1', name: 'Atlas', program_id: 'prog1', program_name: 'Platform', visited_at: 'x' },
    ];
    const { result } = renderHook(() => useCommandItems(false));
    expect(result.current.some((i) => i.group === 'recent')).toBe(false);
    expect(recentSearch).toHaveBeenCalledWith(false);
  });

  // ---- Scope-aware task cap: sprintTask vs task split (ADR-0508) ------------
  it('splits active-sprint tasks into `sprintTask` and the rest into `task`', () => {
    scheduleTasks.mockImplementation((pid?: string) => ({
      tasks: pid
        ? [
            { id: 'ta', name: 'In sprint', wbs: '1.1', status: 'IN_PROGRESS', sprintId: 's1' },
            { id: 'tb', name: 'Backlog-y', wbs: '1.2', status: 'TODO', sprintId: null },
            { id: 'tc', name: 'Other sprint', wbs: '1.3', status: 'TODO', sprintId: 's-other' },
          ]
        : undefined,
    }));
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    // Active sprint is s1 (useActiveSprint mock) → only ta lands in sprintTask.
    expect(items.get('task:ta')?.group).toBe('sprintTask');
    expect(items.get('task:tb')?.group).toBe('task');
    expect(items.get('task:tc')?.group).toBe('task');
    // sprintTask items are ordered before task items in the flat list.
    const ids = result.current.map((i) => i.id);
    expect(ids.indexOf('task:ta')).toBeLessThan(ids.indexOf('task:tb'));
  });

  it('puts every task in `task` (never `sprintTask`) when there is no active sprint', () => {
    activeSprintFn.mockImplementation(() => ({ sprint: null })); // no active sprint
    scheduleTasks.mockImplementation((pid?: string) => ({
      tasks: pid
        ? [
            { id: 'ta', name: 'A', wbs: '1', status: 'TODO', sprintId: 's1' },
            { id: 'tb', name: 'B', wbs: '2', status: 'TODO', sprintId: null },
          ]
        : undefined,
    }));
    const { result } = renderHook(() => useCommandItems(true));
    const items = byId(result.current);
    expect(items.get('task:ta')?.group).toBe('task');
    expect(items.get('task:tb')?.group).toBe('task');
    expect(result.current.some((i) => i.group === 'sprintTask')).toBe(false);
  });

  // ---- Labels tier (#2334) -------------------------------------------------
  describe('label group', () => {
    const CATALOG = [
      { id: 'lab-1', name: 'Rework', color: '#B45309', taskCount: 12 },
      { id: 'lab-2', name: 'Needs review', color: '#1D4ED8', taskCount: 1 },
      { id: 'lab-3', name: 'Stale', color: '#6B7280', taskCount: 0 },
    ];

    it('deep-links a label into the Board with the ?fl= facet applied', () => {
      labelCatalog = CATALOG;
      const { result } = renderHook(() => useCommandItems(true, 'rew'));
      const item = byId(result.current).get('label:lab-1');
      expect(item?.group).toBe('label');
      expect(item?.label).toBe('Rework');
      expect(item?.tag).toBe('Label');
      expect(item?.swatch).toBe('#B45309');
      item?.run();
      expect(navigate).toHaveBeenCalledWith('/projects/p1/board?fl=lab-1');
    });

    it('is query-gated — a cold palette lists no labels', () => {
      labelCatalog = CATALOG;
      const { result } = renderHook(() => useCommandItems(true, ''));
      expect(result.current.some((i) => i.group === 'label')).toBe(false);
    });

    it('pluralizes the task count and still lists a zero-count label', () => {
      labelCatalog = CATALOG;
      const { result } = renderHook(() => useCommandItems(true, 'e'));
      const items = byId(result.current);
      expect(items.get('label:lab-1')?.detail).toBe('12 tasks');
      expect(items.get('label:lab-2')?.detail).toBe('1 task');
      // A label nothing carries is still reachable — the Board's own zero-match
      // state is the honest answer, rather than the row silently vanishing.
      expect(items.get('label:lab-3')?.detail).toBe('0 tasks');
    });

    it('is Tier-2: no labels off a project route, and the catalog is not fetched', () => {
      labelCatalog = CATALOG;
      currentId = undefined;
      const { result } = renderHook(() => useCommandItems(true, 'rew'));
      expect(result.current.some((i) => i.group === 'label')).toBe(false);
      expect(labelsQuery).toHaveBeenCalledWith(undefined);
    });

    it('does not fetch the catalog while the palette is closed', () => {
      labelCatalog = CATALOG;
      renderHook(() => useCommandItems(false, 'rew'));
      expect(labelsQuery).toHaveBeenCalledWith(undefined);
    });

    it('renders nothing when the project has no labels', () => {
      labelCatalog = [];
      const { result } = renderHook(() => useCommandItems(true, 'rew'));
      expect(result.current.some((i) => i.group === 'label')).toBe(false);
    });
  });
  describe('Log time on <last task> action (#1211)', () => {
    const LAST = { taskId: 't9', projectId: 'p2', name: 'Pour footing', ref: 'HD-T-9' };
    const ID = 'action:log-time-last-task';

    it('is offered when a last task exists and the user can log time on its project', () => {
      recordLastTask('u1', LAST);
      const { result } = renderHook(() => useCommandItems(true, ''));
      const item = byId(result.current).get(ID);
      expect(item?.label).toBe('Log time on Pour footing');
      expect(item?.group).toBe('action');
      expect(item?.detail).toBe('HD-T-9');
      // Gated on the role in the last task's project, not the route's.
      expect(roleFor).toHaveBeenCalledWith('p2');
    });

    it('closes the palette and opens the log time form on that task (AC4.1)', () => {
      recordLastTask('u1', LAST);
      const { result } = renderHook(() => useCommandItems(true, ''));
      byId(result.current).get(ID)?.run();
      expect(setOpen).toHaveBeenCalledWith(false);
      expect(openNew).toHaveBeenCalledWith({
        id: 't9',
        name: 'Pour footing',
        ref: 'HD-T-9',
        projectId: 'p2',
      });
    });

    it('is omitted with no last task', () => {
      const { result } = renderHook(() => useCommandItems(true, ''));
      expect(byId(result.current).has(ID)).toBe(false);
    });

    it("is omitted for another user's last task", () => {
      recordLastTask('someone-else', LAST);
      const { result } = renderHook(() => useCommandItems(true, ''));
      expect(byId(result.current).has(ID)).toBe(false);
    });

    it.each([null, 1])('is omitted when the role cannot log time (%s)', (role) => {
      recordLastTask('u1', LAST);
      lastTaskRole = role;
      const { result } = renderHook(() => useCommandItems(true, ''));
      expect(byId(result.current).has(ID)).toBe(false);
    });

    it('is omitted while the palette is closed', () => {
      recordLastTask('u1', LAST);
      const { result } = renderHook(() => useCommandItems(false, ''));
      expect(byId(result.current).has(ID)).toBe(false);
    });
  });
});

describe('useCommandItems — workspace-off areas (ADR-1460)', () => {
  afterEach(() => {
    areas.off = new Set();
  });

  it('drops every jump into an off area and keeps the rest', () => {
    const before = renderHook(() => useCommandItems(true)).result.current.map((i) => i.id);
    expect(before.some((id) => id.startsWith('board:'))).toBe(true);
    areas.off = new Set(['agile']);
    const after = renderHook(() => useCommandItems(true)).result.current.map((i) => i.id);
    expect(after.filter((id) => /^(board|backlog):/.test(id))).toEqual([]);
    expect(after.filter((id) => id.startsWith('jump:'))).toEqual(
      before.filter((id) => id.startsWith('jump:')),
    );
  });
});

describe('useCommandItems — task search with Agile off (ADR-1460)', () => {
  afterEach(() => {
    areas.off = new Set();
  });

  it("keeps a Scrum Master's task results and opens them on the Schedule", () => {
    areas.off = new Set(['agile']);
    userRoleContext = 'scrum_master';
    omniResults = [
      {
        kind: 'task',
        id: 't9',
        name: 'Pour footing',
        project_id: 'p2',
        project_name: 'Hoover Dam',
      } as unknown as import('@/api/types').OmniSearchResult,
    ];
    const { result } = renderHook(() => useCommandItems(true, 'pour'));
    const row = result.current.find((i) => i.id === 'omni:task:t9');
    expect(row).toBeDefined();
    row?.run();
    expect(navigate).toHaveBeenCalledWith('/projects/p2/schedule?task=t9');
    userRoleContext = undefined;
  });
});

describe('"Log time…" (shell v2)', () => {
  afterEach(() => localStorage.removeItem('trueppm.featureFlags'));

  it('is offered only under shell v2, and opens the log time form with its picker', () => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: false }));
    const off = renderHook(() => useCommandItems(true));
    expect(off.result.current.find((i) => i.id === 'action:log-time')).toBeUndefined();
    off.unmount();
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    const { result } = renderHook(() => useCommandItems(true));
    result.current.find((i) => i.id === 'action:log-time')?.run();
    expect(setOpen).toHaveBeenCalledWith(false);
    // No task: the form offers the picker.
    expect(openNew).toHaveBeenCalledWith();
  });
});

// These mocks have no QueryClient; the cut-off search itself is covered in
// useSearchableProjects.test.tsx.
const searchable = vi.hoisted(() => ({
  cutoff: null as { shown: number; total: number } | null,
  queries: [] as string[],
}));
vi.mock('@/hooks/useSearchableProjects', async () => {
  const { useProjects } = await import('@/hooks/useProjects');
  return {
    useSearchableProjects: (q: string) => {
      searchable.queries.push(q);
      return { ...useProjects(), cutoff: searchable.cutoff };
    },
  };
});

describe('useCommandItems — cut-off project list (#5619)', () => {
  it('hands the palette query to the project search', () => {
    renderHook(() => useCommandItems(true, 'zephyr'));
    expect(searchable.queries).toContain('zephyr');
  });
});
