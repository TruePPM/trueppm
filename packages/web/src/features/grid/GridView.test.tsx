import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { ToastHost } from '@/components/Toast';
import { useToastStore } from '@/components/Toast/toastStore';
import { useTaskDrawerStore } from '@/stores/taskDrawerStore';
import { useTaskSelectionStore } from '@/stores/taskSelectionStore';
import { useWbsStore } from '@/stores/wbsStore';
import { ROLE_MEMBER, ROLE_SCHEDULER, ROLE_VIEWER } from '@/lib/roles';
import type { MatchParams } from '@/test/fakeTaskMatch';
import type { Task, Methodology } from '@/types';

// This file mounts the full GridView (TanStack Virtual + Query + router) ~104
// times, and the heaviest `renderGrid()` cases land within tens of milliseconds
// of vitest's 5000ms default — one timed out at 5022ms on a loaded CI runner
// (#2509). Because the suite runs `fileParallelism: false`, a busy machine tips
// them over. Raise the ceiling for THIS file only: a global bump would slow the
// failure signal for the whole ~12.6k-test suite and could mask genuine hangs.
//
// The cascade is why this matters more than one red test: a timed-out render is
// never unmounted, so the *next* test finds two `treegrid`s and fails with a
// misleading "Found multiple elements" that points nowhere near the real cause.
vi.setConfig({ testTimeout: 20_000 });

// JSDOM has no layout — TanStack Virtual relies on getBoundingClientRect for
// the scroll container. Stub a non-zero height so virtualised rows render.
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value() {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 800,
        bottom: 600,
        width: 800,
        height: 600,
        toJSON() {
          return this;
        },
      };
    },
  });
  // Reset persistence between tests so each test starts at the methodology default.
  window.localStorage.clear();
  // Default every test to an authoring role; viewer-gating tests set VIEWER.
  currentRoleMock = ROLE_MEMBER;
  // …and to the server saying yes; the gating tests below flip this (#3034).
  projectCanAuthorMock = true;
  // Grid selection lives in a module-scoped zustand store, so it survives unmount
  // and would leak a stale selection into the next spec's toolbar assertions.
  useTaskSelectionStore.setState({ selectedIds: new Set<string>() });
  projectIdMock = 'proj-1';
  projectDataUndefined = false;
  matchStatusMock = null;
  labelsMock = [
    { id: L1, name: 'Needs review', color: 'teal', position: 0, serverVersion: 1, taskCount: 0 },
    { id: L2, name: 'Blocked', color: 'rose', position: 1, serverVersion: 1, taskCount: 0 },
  ];
  resourcePoolMock = [
    { resourceId: R1, resource: { name: 'Alice Smith' } },
    { resourceId: R2, resource: { name: 'Bob Jones' } },
    { resourceId: R3, resource: { name: 'Carol Nunes' } },
  ];
});

// Real ids are UUIDs, and the shared filter refuses anything else.
const R1 = '11111111-1111-4111-8111-111111111111';
const R2 = '22222222-2222-4222-8222-222222222222';
const R3 = '33333333-3333-4333-8333-333333333333';
const L1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const L2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const mockTasks: Task[] = [
  {
    id: 't1',
    wbs: '1',
    name: 'Planning',
    start: '2026-05-01',
    finish: '2026-05-10',
    duration: 10,
    progress: 50,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: true,
    isMilestone: false,
    status: 'IN_PROGRESS',
    assignees: [{ resourceId: R1, name: 'Alice Smith', units: 100 }],
    notes: '',
  },
  {
    id: 't2',
    wbs: '1.1',
    name: 'Requirements',
    start: '2026-05-01',
    finish: '2026-05-05',
    duration: 5,
    progress: 100,
    parentId: 't1',
    isCritical: true,
    isComplete: true,
    isSummary: false,
    isMilestone: false,
    status: 'COMPLETE',
    assignees: [
      { resourceId: R1, name: 'Alice Smith', units: 100 },
      { resourceId: R2, name: 'Bob Jones', units: 50 },
    ],
    notes: '',
  },
  {
    id: 't3',
    wbs: '2',
    name: 'Design',
    start: '2026-05-11',
    finish: '2026-05-20',
    duration: 10,
    progress: 0,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'NOT_STARTED',
    assignees: [{ resourceId: R2, name: 'Bob Jones', units: 100 }],
    notes: '',
  },
];

// Mutable so the "no project in scope" specs can drive every `!projectId` guard
// (persistence, drawer open, CSV filename, label-settings shortcut) without
// re-mocking the module. Reset to 'proj-1' in the top-level beforeEach.
let projectIdMock: string | undefined = 'proj-1';
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => projectIdMock }));

let scheduleTasksMockReturn: {
  tasks: typeof mockTasks | null;
  links: never[];
  isLoading: boolean;
  error: unknown;
} = { tasks: mockTasks, links: [], isLoading: false, error: null };

// The server decides what matches; this answers from the same mocked rows.
let matchStatusMock: 'first-load' | 'error' | null = null;
vi.mock('@/components/filters/shared/useTaskMatch', async () => {
  const { fakeTaskMatch } = await import('@/test/fakeTaskMatch');
  return {
    useTaskMatch: (_: string | null, params: MatchParams) =>
      matchStatusMock
        ? { status: matchStatusMock, ids: null, retry: () => undefined }
        : fakeTaskMatch(scheduleTasksMockReturn.tasks ?? [], params),
  };
});

vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => scheduleTasksMockReturn,
}));

let projectMethodology: Methodology = 'HYBRID';
let projectAgileFeatures = false;

// When true the project query has not resolved yet, so `project.data` is
// undefined and the methodology falls back to HYBRID.
let projectDataUndefined = false;

// The Grid's write gate reads the server's `can_author` (#3034), not the role
// ordinal — so the authoring assertions below drive THIS, not `currentRoleMock`.
let projectCanAuthorMock = true;

vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({
    data: projectDataUndefined
      ? undefined
      : {
          id: 'proj-1',
          methodology: projectMethodology,
          agile_features: projectAgileFeatures,
          can_author: projectCanAuthorMock,
        },
    isLoading: false,
  }),
}));

// Grid write controls (#2145) gate on the project role. Default to MEMBER so the
// authoring assertions below still apply; the viewer-gating tests override it.
let currentRoleMock: number | null = ROLE_MEMBER;
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: currentRoleMock, roleLabel: null, isLoading: false }),
}));

import { BulkRestoreError, BulkRowRejectedError } from '@/hooks/useTaskMutations';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();
const bulkDeleteMutate = vi.fn();
const bulkRestoreMutate = vi.fn();
vi.mock('@/hooks/useTaskMutations', () => ({
  BulkRowRejectedError: class BulkRowRejectedError extends Error {
    rejected: { index: number; id: string | null; code: string; message: string }[];
    constructor(rejected: { index: number; id: string | null; code: string; message: string }[]) {
      super(rejected[0]?.message ?? 'rejected');
      this.rejected = rejected;
    }
  },
  BulkRestoreError: class BulkRestoreError extends Error {
    restored: string[];
    failed: string[];
    constructor(restored: string[], failed: string[]) {
      super('partial');
      this.restored = restored;
      this.failed = failed;
    }
  },
  useUpdateTask: () => ({ mutate: vi.fn(), isPending: false }),
  useBulkDeleteTasks: () => ({ mutate: bulkDeleteMutate, isPending: false }),
  useBulkRestoreTasks: () => ({ mutate: bulkRestoreMutate, isPending: false }),
  useReorderTasks: () => ({ mutate: vi.fn(), isPending: false }),
  useIndentTask: () => ({ mutate: vi.fn(), isPending: false }),
  useOutdentTask: () => ({ mutate: vi.fn(), isPending: false }),
  useReparentTask: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useSprints', () => ({
  useSprints: () => ({
    sprints: [{ id: 's1', name: 'Sprint 1', state: 'ACTIVE' }],
    isLoading: false,
    error: null,
  }),
}));

const exportTasksToCsv = vi.fn();
// Label catalog for the Label facet (#2383). Mutable so a test can present an
// empty project without re-mocking the module.
interface LabelRow {
  id: string;
  name: string;
  color: string;
  position: number;
  serverVersion: number;
  taskCount: number;
}
// `undefined` models the catalog query before it resolves.
let labelsMock: LabelRow[] | undefined = [
  { id: L1, name: 'Needs review', color: 'teal', position: 0, serverVersion: 1, taskCount: 0 },
  { id: L2, name: 'Blocked', color: 'rose', position: 1, serverVersion: 1, taskCount: 0 },
];
vi.mock('@/hooks/useLabels', () => ({
  useLabels: () => ({ data: labelsMock }),
}));

// Owner roster for the Owner facet (#2387) — the project's resource pool, which
// deliberately includes someone with no rows so the visible `0` is exercised.
interface PoolRow {
  resourceId: string;
  resource: { name: string };
}
// `undefined` models the pool query before it resolves.
let resourcePoolMock: PoolRow[] | undefined = [
  { resourceId: R1, resource: { name: 'Alice Smith' } },
  { resourceId: R2, resource: { name: 'Bob Jones' } },
  { resourceId: R3, resource: { name: 'Carol Nunes' } },
];
vi.mock('@/hooks/useProjectResourcePool', () => ({
  useProjectResourcePool: () => ({ data: resourcePoolMock }),
}));

vi.mock('@/utils/exportCsv', () => ({
  exportTasksToCsv: (...args: unknown[]) => {
    exportTasksToCsv(...args);
  },
}));

vi.mock('@/features/board/TaskFormModal', () => ({
  TaskFormModal: ({ onClose, parentId }: { onClose: () => void; parentId?: string }) => (
    <div role="dialog" aria-label="Task form">
      <span data-testid="parent-id">{parentId ?? 'none'}</span>
      <button onClick={onClose}>Close form</button>
    </div>
  ),
}));

// Stub the virtualizer to render every row at its estimated size — keeps tests
// focused on behaviour, not virtualisation mechanics.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({
    count,
    estimateSize,
  }: {
    count: number;
    estimateSize: (i: number) => number;
  }) => {
    const items = Array.from({ length: count }, (_, index) => ({
      index,
      key: index,
      start: index * estimateSize(index),
      size: estimateSize(index),
      end: (index + 1) * estimateSize(index),
      lane: 0,
    }));
    let totalSize = 0;
    for (let i = 0; i < count; i++) totalSize += estimateSize(i);
    return {
      getVirtualItems: () => items,
      getTotalSize: () => totalSize,
    };
  },
}));

async function renderGrid(initialEntries?: string[]) {
  const { GridView } = await import('./GridView');
  useToastStore.setState(useToastStore.getInitialState());
  return renderWithRouter(
    <>
      <GridView />
      <ToastHost />
    </>,
    initialEntries ? { initialEntries } : undefined,
  );
}

/**
 * Same render, but hands back the router so a test can read the query string.
 * `window.location` is untouched by MemoryRouter, so asserting on it proves
 * nothing — the router's own location is the observable.
 */
async function renderGridWithRouter(initialEntries: string[] = ['/']) {
  const { GridView } = await import('./GridView');
  const router = createMemoryRouter([{ path: '*', element: <GridView /> }], { initialEntries });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return {
    search: () => router.state.location.search,
    pathname: () => router.state.location.pathname,
  };
}

describe('GridView — methodology default', () => {
  beforeEach(() => {
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    projectAgileFeatures = false;
  });

  it('defaults to outline mode when methodology is HYBRID', async () => {
    projectMethodology = 'HYBRID';
    await renderGrid();
    await waitFor(() => {
      expect(screen.getByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
    });
  });

  it('defaults to outline mode when methodology is WATERFALL', async () => {
    projectMethodology = 'WATERFALL';
    await renderGrid();
    await waitFor(() => {
      expect(screen.getByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
    });
  });

  it('defaults to flat mode when methodology is AGILE', async () => {
    projectMethodology = 'AGILE';
    await renderGrid();
    await waitFor(() => {
      // Flat mode renders role="grid"; outline renders role="treegrid".
      expect(screen.queryByRole('treegrid')).not.toBeInTheDocument();
      expect(screen.getByRole('grid', { name: /item list/i })).toBeInTheDocument();
    });
  });
});

describe('GridView — mode toggle', () => {
  beforeEach(() => {
    projectMethodology = 'HYBRID';
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
  });

  it('switches between flat / outline / grouped via the segmented control', async () => {
    const user = userEvent.setup();
    await renderGrid();

    // Default in HYBRID is outline.
    expect(screen.getByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Flat list' }));
    expect(await screen.findByRole('grid', { name: /item list/i })).toBeInTheDocument();
    expect(screen.queryByRole('treegrid')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    // Grouped also uses role="grid"
    expect(screen.getByRole('grid', { name: /item list/i })).toBeInTheDocument();
    // Group-by selector now visible
    expect(screen.getByLabelText(/group by dimension/i)).toBeInTheDocument();
  });

  it('persists mode to localStorage on change', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Flat list' }));
    expect(window.localStorage.getItem('trueppm.grid.mode.proj-1.v1')).toBe('flat');
  });

  it('reads persisted mode on mount, overriding methodology default', async () => {
    projectMethodology = 'AGILE'; // would default to flat
    window.localStorage.setItem('trueppm.grid.mode.proj-1.v1', 'outline');
    await renderGrid();
    await waitFor(() => {
      expect(screen.getByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
    });
  });

  it('the ?due=overdue drill-down shows flat mode WITHOUT persisting it (#1691)', async () => {
    projectMethodology = 'HYBRID'; // would default to outline
    await renderGrid(['/?due=overdue']);
    await waitFor(() => {
      // Derived flat view — outline (the methodology default) is not rendered.
      expect(screen.getByRole('grid', { name: /item list/i })).toBeInTheDocument();
      expect(screen.queryByRole('treegrid')).not.toBeInTheDocument();
    });
    // Crucially, the persisted preference is untouched (regression guard):
    expect(window.localStorage.getItem('trueppm.grid.mode.proj-1.v1')).toBeNull();
  });

  it('a critical-count drill-down (leaf=1) is flat too, and plain critical=1 is not (#1298)', async () => {
    projectMethodology = 'HYBRID';
    const { unmount } = await renderGrid(['/?critical=1&leaf=1']);
    expect(await screen.findByRole('grid', { name: /item list/i })).toBeInTheDocument();
    unmount();
    await renderGrid(['/?critical=1']);
    expect(await screen.findByRole('treegrid')).toBeInTheDocument();
  });

  it('a deliberate mode change while overdue wins over the derived flat view', async () => {
    const user = userEvent.setup();
    projectMethodology = 'HYBRID';
    await renderGrid(['/?due=overdue']);
    await screen.findByRole('grid', { name: /item list/i }); // derived flat
    await user.click(screen.getByRole('button', { name: 'Outline tree' }));
    await waitFor(() => {
      expect(screen.getByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
    });
    // The explicit choice persists.
    expect(window.localStorage.getItem('trueppm.grid.mode.proj-1.v1')).toBe('outline');
  });

  it('aria-pressed reflects active mode on the toggle buttons', async () => {
    const user = userEvent.setup();
    await renderGrid();
    const flatBtn = screen.getByRole('button', { name: 'Flat list' });
    const outlineBtn = screen.getByRole('button', { name: 'Outline tree' });
    expect(outlineBtn).toHaveAttribute('aria-pressed', 'true');
    expect(flatBtn).toHaveAttribute('aria-pressed', 'false');
    await user.click(flatBtn);
    await waitFor(() => {
      expect(flatBtn).toHaveAttribute('aria-pressed', 'true');
      expect(outlineBtn).toHaveAttribute('aria-pressed', 'false');
    });
  });
});

describe('GridView — group-by', () => {
  beforeEach(() => {
    projectMethodology = 'HYBRID';
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
  });

  it('group-by selector is hidden when mode is not grouped', async () => {
    await renderGrid();
    expect(screen.queryByLabelText(/group by dimension/i)).not.toBeInTheDocument();
  });

  it('persists group-by selection to localStorage', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    const select = await screen.findByLabelText(/group by dimension/i);
    await user.selectOptions(select, 'status');
    expect(window.localStorage.getItem('trueppm.grid.groupBy.proj-1.v1')).toBe('status');
  });

  it('hides Sprint option when project does not have agile features', async () => {
    const user = userEvent.setup();
    projectAgileFeatures = false;
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    const select = await screen.findByLabelText(/group by dimension/i);
    expect(select.querySelector('option[value="sprint"]')).toBeNull();
  });

  it('shows Sprint option when project has agile features', async () => {
    const user = userEvent.setup();
    projectAgileFeatures = true;
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    const select = await screen.findByLabelText(/group by dimension/i);
    expect(select.querySelector('option[value="sprint"]')).not.toBeNull();
  });

  it('resource grouping duplicates multi-assignee tasks across groups', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    const select = await screen.findByLabelText(/group by dimension/i);
    await user.selectOptions(select, 'resource');
    // t2 has both Alice and Bob — both group headers should appear, and t2's row appears twice.
    await waitFor(() => {
      expect(screen.getByText('Alice Smith')).toBeInTheDocument();
      expect(screen.getByText('Bob Jones')).toBeInTheDocument();
    });
    // "Requirements" appears under Alice (own task) AND Bob (shared)
    const requirementCells = screen.getAllByText('Requirements');
    expect(requirementCells.length).toBeGreaterThanOrEqual(2);
  });

  it('shows the resource-duplication help indicator when grouped by resource', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    const select = await screen.findByLabelText(/group by dimension/i);
    await user.selectOptions(select, 'resource');
    expect(
      screen.getByLabelText(/tasks with multiple assignees appear under each resource/i),
    ).toBeInTheDocument();
  });

  it('surfaces the resource-duplication explanation via Tooltip on focus, not a bare title (#2454)', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    const select = await screen.findByLabelText(/group by dimension/i);
    await user.selectOptions(select, 'resource');
    const info = screen.getByLabelText(/tasks with multiple assignees appear under each resource/i);
    expect(info).not.toHaveAttribute('title');
    fireEvent.focus(info);
    // describe={false}: the tooltip restates the aria-label, so the panel is
    // aria-hidden and must be queried directly rather than via getByRole.
    expect(document.querySelector('[role="tooltip"]')).toHaveTextContent(
      /tasks with multiple assignees appear under each resource/i,
    );
  });
});

describe('GridView — empty / loading / error states', () => {
  it('shows the no-tasks empty state when project has zero tasks', async () => {
    scheduleTasksMockReturn = { tasks: [], links: [], isLoading: false, error: null };
    await renderGrid();
    expect(screen.getByText(/no tasks yet/i)).toBeInTheDocument();
  });

  it('shows skeleton loader when tasks are loading', async () => {
    scheduleTasksMockReturn = { tasks: null, links: [], isLoading: true, error: null };
    await renderGrid();
    const region = await screen
      .findByRole('generic', { hidden: true }, { timeout: 1000 })
      .catch(() => null);
    // The skeleton uses aria-busy on its container; assert that instead.
    expect(document.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    expect(region ?? document.body).toBeTruthy();
  });

  it('shows error state with retry on fetch failure', async () => {
    scheduleTasksMockReturn = {
      tasks: null,
      links: [],
      isLoading: false,
      error: new Error('boom'),
    };
    await renderGrid();
    expect(screen.getByText(/couldn't load tasks/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });
});

describe('GridView — bulk delete', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    bulkDeleteMutate.mockClear();
  });

  it('shows the confirm strip after Delete is clicked with rows selected', async () => {
    const user = userEvent.setup();
    await renderGrid();
    // Select one row.
    const checkboxes = screen.getAllByLabelText(/^Select /);
    await user.click(checkboxes[0]);
    // Toolbar "Delete" appears.
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));
    expect(screen.getByRole('alertdialog', { name: /confirm deletion/i })).toBeInTheDocument();
  });

  it('bulk-select chrome is suppressed in outline mode', async () => {
    const user = userEvent.setup();
    projectMethodology = 'HYBRID'; // default is outline
    await renderGrid();
    // No "Select all tasks" checkbox in outline mode.
    expect(screen.queryByLabelText(/select all tasks/i)).not.toBeInTheDocument();
    // Switch to flat — the checkbox appears.
    await user.click(screen.getByRole('button', { name: 'Flat list' }));
    expect(await screen.findByLabelText(/select all tasks/i)).toBeInTheDocument();
  });

  it('select-all checkbox carries the enlarged (WCAG 2.5.8) touch hit-area (#1703)', async () => {
    const user = userEvent.setup();
    projectMethodology = 'HYBRID';
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Flat list' }));
    const selectAll = await screen.findByLabelText(/select all tasks/i);
    const label = selectAll.closest('label');
    expect(label).not.toBeNull();
    // Capped at 36px (before:h-9) so it fits the h-9 wrapping toolbar line; still
    // above the WCAG 2.5.8 24px floor.
    expect(label?.className).toMatch(/before:h-9/);
    expect(label?.className).toMatch(/before:w-9/);
    expect(label?.className).toMatch(/md:before:hidden/);
  });
});

describe('GridView — toolbar actions', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE';
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    exportTasksToCsv.mockClear();
  });

  it('clicking + Task opens the task form modal', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: /^\+ task$/i }));
    expect(await screen.findByRole('dialog', { name: /task form/i })).toBeInTheDocument();
  });

  it('exports filtered tasks to CSV', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: /export tasks as csv/i }));
    expect(exportTasksToCsv).toHaveBeenCalledTimes(1);
    expect(exportTasksToCsv).toHaveBeenCalledWith(
      expect.any(Array),
      expect.stringContaining('proj-1'),
    );
  });
});

describe('GridView — extra coverage', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE';
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    bulkDeleteMutate.mockReset();
    bulkRestoreMutate.mockReset();
  });

  it('confirms bulk delete and dispatches the mutation on success', async () => {
    bulkDeleteMutate.mockImplementation((_ids: string[], opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.();
    });
    const user = userEvent.setup();
    await renderGrid();
    const checkboxes = screen.getAllByLabelText(/^Select /);
    await user.click(checkboxes[0]);
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));
    await user.click(await screen.findByRole('button', { name: /confirm delete/i }));
    expect(bulkDeleteMutate).toHaveBeenCalled();
    expect(await screen.findByText(/task.* deleted/i)).toBeInTheDocument();
  });

  it('offers Undo on the delete toast and restores via bulkRestore (#2078)', async () => {
    let deletedIds: string[] = [];
    bulkDeleteMutate.mockImplementation((ids: string[], opts?: { onSuccess?: () => void }) => {
      deletedIds = ids;
      opts?.onSuccess?.();
    });
    const user = userEvent.setup();
    await renderGrid();
    const checkboxes = screen.getAllByLabelText(/^Select /);
    await user.click(checkboxes[0]);
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));
    await user.click(await screen.findByRole('button', { name: /confirm delete/i }));

    // The success toast offers Undo; clicking it restores the same ids.
    const undo = await screen.findByRole('button', { name: /^undo$/i });
    await user.click(undo);
    expect(bulkRestoreMutate).toHaveBeenCalledWith(deletedIds, expect.anything());
  });

  it('shows the error toast when bulk delete fails', async () => {
    bulkDeleteMutate.mockImplementation((_ids: string[], opts?: { onError?: () => void }) => {
      opts?.onError?.();
    });
    const user = userEvent.setup();
    await renderGrid();
    const checkboxes = screen.getAllByLabelText(/^Select /);
    await user.click(checkboxes[0]);
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));
    await user.click(await screen.findByRole('button', { name: /confirm delete/i }));
    expect(await screen.findByText(/couldn't delete tasks/i)).toBeInTheDocument();
  });

  it('cancelling the bulk-delete confirm strip restores the toolbar', async () => {
    const user = userEvent.setup();
    await renderGrid();
    const checkboxes = screen.getAllByLabelText(/^Select /);
    await user.click(checkboxes[0]);
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));
    await user.click(await screen.findByRole('button', { name: /^cancel$/i }));
    expect(await screen.findByRole('button', { name: 'Filter' })).toBeInTheDocument();
  });


  it('renders the empty-state CTA when project has zero tasks', async () => {
    scheduleTasksMockReturn = { tasks: [], links: [], isLoading: false, error: null };
    await renderGrid();
    expect(screen.getByText(/no tasks yet/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /\+ add task/i })).toBeInTheDocument();
  });

  it('clicking + Add task in the empty state opens the form modal', async () => {
    const user = userEvent.setup();
    scheduleTasksMockReturn = { tasks: [], links: [], isLoading: false, error: null };
    await renderGrid();
    await user.click(screen.getByRole('button', { name: /\+ add task/i }));
    expect(await screen.findByRole('dialog', { name: /task form/i })).toBeInTheDocument();
  });


  it('Expand/Collapse all buttons are visible in outline mode and clickable', async () => {
    projectMethodology = 'HYBRID'; // outline default
    const user = userEvent.setup();
    await renderGrid();
    const expandBtn = screen.getByRole('button', { name: /^expand all$/i });
    const collapseBtn = screen.getByRole('button', { name: /^collapse all$/i });
    await user.click(expandBtn);
    await user.click(collapseBtn);
    // Buttons remain present after click (counter-based imperatives).
    expect(expandBtn).toBeInTheDocument();
  });

  it('Expand/Collapse all buttons are hidden in flat mode', async () => {
    projectMethodology = 'AGILE'; // flat default
    await renderGrid();
    expect(screen.queryByRole('button', { name: /^expand all$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^collapse all$/i })).not.toBeInTheDocument();
  });

  it('surfaces the Expand/Collapse all aria-labels via Tooltip on focus, icon-only controls (#2454)', async () => {
    projectMethodology = 'HYBRID'; // outline default
    await renderGrid();
    const expandBtn = screen.getByRole('button', { name: /^expand all$/i });
    expect(expandBtn).not.toHaveAttribute('title');
    fireEvent.focus(expandBtn);
    // describe={false}: the tooltip restates the aria-label, so the panel is
    // aria-hidden and must be queried directly rather than via getByRole.
    expect(document.querySelector('[role="tooltip"]')).toHaveTextContent(/expand all/i);
  });

  it('+ Child button appears in outline mode only when a row is selected', async () => {
    projectMethodology = 'HYBRID';
    await renderGrid();
    // Initially no row is selected — + Child is not present.
    expect(screen.queryByRole('button', { name: /add child task/i })).not.toBeInTheDocument();
  });

  it('switching from outline to flat clears the outline selection on next modal close', async () => {
    projectMethodology = 'HYBRID';
    const user = userEvent.setup();
    await renderGrid();
    // Open + Task in outline mode → modal with no parent.
    await user.click(screen.getByRole('button', { name: /^\+ task$/i }));
    expect(await screen.findByRole('dialog', { name: /task form/i })).toBeInTheDocument();
    await user.click(screen.getByText(/close form/i));
    // Switch to flat mode and open + Task — onClose should now also reset
    // the outline-store selectedTaskId (line 342 branch).
    await user.click(screen.getByRole('button', { name: 'Flat list' }));
    await user.click(screen.getByRole('button', { name: /^\+ task$/i }));
    await user.click(screen.getByText(/close form/i));
    expect(screen.queryByRole('dialog', { name: /task form/i })).not.toBeInTheDocument();
  });
});

describe('GridView — ?task= deep-link drawer (#2031)', () => {
  beforeEach(() => {
    projectMethodology = 'HYBRID';
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    useTaskDrawerStore.setState({ task: null, projectId: null });
  });

  it('opens the app-wide task drawer on the linked task once the list loads', async () => {
    await renderGrid(['/projects/proj-1/grid?task=t2']);
    await waitFor(() => {
      const open = useTaskDrawerStore.getState();
      expect(open.task?.id).toBe('t2');
      expect(open.projectId).toBe('proj-1');
    });
  });

  it('does not open a drawer for a ?task= id that is not in the loaded list', async () => {
    await renderGrid(['/projects/proj-1/grid?task=does-not-exist']);
    // Let the consume-once effect run.
    await screen.findByRole('treegrid', { name: /outline task tree/i });
    expect(useTaskDrawerStore.getState().task).toBeNull();
  });
});

describe('GridView — mode / group-by announcements (live region)', () => {
  beforeEach(() => {
    projectMethodology = 'HYBRID';
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    projectAgileFeatures = false;
  });

  it('announces the task count when switching to flat mode', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Flat list' }));
    // 3 mock tasks → pluralized announcement.
    expect(await screen.findByText('Switched to flat mode. 3 tasks shown.')).toBeInTheDocument();
  });

  it('announces the outline switch', async () => {
    const user = userEvent.setup();
    projectMethodology = 'AGILE'; // starts flat
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Outline tree' }));
    expect(await screen.findByText('Switched to outline mode.')).toBeInTheDocument();
  });

  it('announces grouped mode and the active group-by dimension', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    expect(
      await screen.findByText('Switched to grouped mode. Grouped by phase.'),
    ).toBeInTheDocument();
  });

  it('announces the resource caveat when grouping by resource, plain text otherwise', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    const select = await screen.findByLabelText(/group by dimension/i);

    await user.selectOptions(select, 'status');
    expect(await screen.findByText('Grouped by status.')).toBeInTheDocument();

    await user.selectOptions(select, 'resource');
    expect(
      await screen.findByText(/Grouped by resource\. Tasks with multiple assignees/i),
    ).toBeInTheDocument();
  });
});

describe('GridView — outline + Child parenting (#2078)', () => {
  beforeEach(() => {
    projectMethodology = 'HYBRID'; // outline default
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    useWbsStore.setState({ selectedTaskId: null });
  });

  it('+ Child opens the modal parented to the selected outline row', async () => {
    const user = userEvent.setup();
    await renderGrid();
    // Select a leaf row in the outline.
    const designCell = await screen.findByText('Design');
    const row = designCell.closest('[role="row"]');
    expect(row).not.toBeNull();
    await user.click(row as HTMLElement);

    // + Child now surfaces (showAddChild = outline && selection).
    const addChild = await screen.findByRole('button', { name: /add child task under selected/i });
    await user.click(addChild);

    const dialog = await screen.findByRole('dialog', { name: /task form/i });
    // Modal is parented to the selected task id (t3 = Design).
    expect(within(dialog).getByTestId('parent-id')).toHaveTextContent('t3');
  });
});

describe('GridView — bulk restore result toasts (#2078)', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    bulkDeleteMutate.mockReset();
    bulkRestoreMutate.mockReset();
    // Delete always succeeds so the Undo affordance is offered.
    bulkDeleteMutate.mockImplementation((_ids: string[], opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.();
    });
  });

  async function deleteThenUndo(user: ReturnType<typeof userEvent.setup>) {
    const checkboxes = screen.getAllByLabelText(/^Select /);
    await user.click(checkboxes[0]);
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));
    await user.click(await screen.findByRole('button', { name: /confirm delete/i }));
    await user.click(await screen.findByRole('button', { name: /^undo$/i }));
  }

  it('shows a "restored" toast when the undo restore succeeds', async () => {
    bulkRestoreMutate.mockImplementation((_ids: string[], opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.();
    });
    const user = userEvent.setup();
    await renderGrid();
    await deleteThenUndo(user);
    expect(await screen.findByText(/task.* restored/i)).toBeInTheDocument();
  });

  it('shows a "couldn\'t restore" toast when the undo restore fails', async () => {
    bulkRestoreMutate.mockImplementation((_ids: string[], opts?: { onError?: () => void }) => {
      opts?.onError?.();
    });
    const user = userEvent.setup();
    await renderGrid();
    await deleteThenUndo(user);
    expect(await screen.findByText(/couldn't restore tasks/i)).toBeInTheDocument();
  });

  it('reports restored vs failed counts on a partial undo failure (#3121)', async () => {
    bulkRestoreMutate.mockImplementation(
      (_ids: string[], opts?: { onError?: (e: unknown) => void }) => {
        opts?.onError?.(new BulkRestoreError(['a'], ['b']));
      },
    );
    const user = userEvent.setup();
    await renderGrid();
    await deleteThenUndo(user);
    expect(
      await screen.findByText(/restored 1 of \d+ tasks — 1 couldn't be restored/i),
    ).toBeInTheDocument();
  });
});

describe('GridView — authoring gate (#2145, rewired to can_author in #3034)', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat — where select-all/Delete/+Task live
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
  });

  it('a Viewer sees no select-all, no + Task, and no bulk-delete affordance', async () => {
    currentRoleMock = ROLE_VIEWER;
    projectCanAuthorMock = false;
    await renderGrid();
    // The list still renders (read is allowed)…
    expect(await screen.findByText('Planning')).toBeInTheDocument();
    // …but every write control is suppressed.
    expect(screen.queryByLabelText(/select all tasks/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^\+ task$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^Select /i })).not.toBeInTheDocument();
  });

  it('a Member sees the select-all box and + Task button', async () => {
    currentRoleMock = ROLE_MEMBER;
    projectCanAuthorMock = true;
    await renderGrid();
    expect(await screen.findByLabelText(/select all tasks/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^\+ task$/i })).toBeInTheDocument();
  });

  it('a Scheduler is refused the write controls even though the ordinal is above Member', async () => {
    // The regression this test exists for (#3034): the gate used to be
    // `role >= ROLE_MEMBER`, and ROLE_SCHEDULER (200) satisfies it. The server
    // does not — bulk delete goes to TaskBulkView, which carries
    // IsProjectPlanAuthor and 403s. The role mock stays SCHEDULER precisely so
    // this fails again if anyone re-derives the gate from the ordinal.
    currentRoleMock = ROLE_SCHEDULER;
    projectCanAuthorMock = false;
    await renderGrid();
    expect(await screen.findByText('Planning')).toBeInTheDocument();
    expect(screen.queryByLabelText(/select all tasks/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^\+ task$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^Select /i })).not.toBeInTheDocument();
  });

  it('the empty-state CTA is hidden for a Viewer', async () => {
    currentRoleMock = ROLE_VIEWER;
    projectCanAuthorMock = false;
    scheduleTasksMockReturn = { tasks: [], links: [], isLoading: false, error: null };
    await renderGrid();
    expect(screen.getByText(/no tasks yet/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\+ add task/i })).not.toBeInTheDocument();
  });
});

describe('GridView — no project in scope', () => {
  beforeEach(() => {
    projectIdMock = undefined;
    projectMethodology = 'AGILE'; // flat
    projectAgileFeatures = false;
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    labelsMock = [
      { id: L1, name: 'Needs review', color: 'teal', position: 0, serverVersion: 1, taskCount: 0 },
    ];
    useTaskDrawerStore.setState({ task: null, projectId: null });
  });

  it('uses the methodology default and persists nothing when there is no project', async () => {
    const user = userEvent.setup();
    await renderGrid();
    // AGILE ⇒ flat, straight from methodologyDefaultMode (no localStorage read).
    expect(await screen.findByRole('grid', { name: /item list/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Outline tree' }));
    expect(await screen.findByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
    // The mode change is honored in-session but never written to storage — there
    // is no project key to write it under.
    expect(window.localStorage.length).toBe(0);
  });

  it('does not persist a group-by change when there is no project', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    await user.selectOptions(await screen.findByLabelText(/group by dimension/i), 'status');
    expect(await screen.findByText('Grouped by status.')).toBeInTheDocument();
    expect(window.localStorage.length).toBe(0);
  });

  it('does not open the task drawer on a row activation without a project', async () => {
    await renderGrid();
    const row = await screen.findByRole('row', { name: 'Open details for Design' });
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(useTaskDrawerStore.getState().task).toBeNull();
  });

  it('ignores a ?task= deep link when there is no project', async () => {
    await renderGrid(['/grid?task=t2']);
    await screen.findByRole('grid', { name: /item list/i });
    expect(useTaskDrawerStore.getState().task).toBeNull();
  });

  it('exports CSV under a generic filename when there is no project', async () => {
    const user = userEvent.setup();
    exportTasksToCsv.mockClear();
    await renderGrid();
    await user.click(await screen.findByRole('button', { name: /export tasks as csv/i }));
    expect(exportTasksToCsv).toHaveBeenCalledWith(expect.any(Array), 'tasks-view-export.csv');
  });


  it('never enters the delete confirm flow without a project', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(await screen.findByLabelText('Select Design'));
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));
    // handleDeleteClick bails on the missing project, so the confirm strip that
    // would 404 on submit never replaces the toolbar.
    expect(
      screen.queryByRole('alertdialog', { name: /confirm deletion/i }),
    ).not.toBeInTheDocument();
  });
});

describe('GridView — project not yet loaded', () => {
  beforeEach(() => {
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    projectMethodology = 'AGILE';
    projectAgileFeatures = true;
  });

  it('falls back to the HYBRID default (outline, no Sprint grouping) before the project resolves', async () => {
    const user = userEvent.setup();
    projectDataUndefined = true;
    await renderGrid();
    // methodology ?? 'HYBRID' ⇒ outline, even though the mock's methodology is AGILE.
    expect(await screen.findByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    const select = await screen.findByLabelText(/group by dimension/i);
    // agile_features === true is unknowable without the project, so Sprint is withheld.
    expect(within(select).queryByRole('option', { name: /sprint/i })).not.toBeInTheDocument();
  });
});

describe('GridView — confirm strip focus handoff (#3445, web rule 368)', () => {
  /**
   * `ConfirmDeleteStrip` takes focus on mount and then removes itself on three
   * exits — the 5s dwell expiring, Cancel, and Escape — and before #3445 all three
   * dropped focus to `<body>` (WCAG 2.4.3). The destination is the bulk **Delete**
   * button, which does not exist until the commit that unmounts the strip, so the
   * handoff runs in an effect on the following commit rather than synchronously in
   * the handler the way rule 368(b) normally asks.
   *
   * **Every assertion below is `toHaveFocus()` on the destination with no
   * intervening `Tab` and no `.focus()` call** — rule 368(d). A round-trip test
   * that focuses the Delete button itself and then checks the strip reopens passes
   * against the whole defect: it asserts the door opens, never where the user was
   * standing when it did.
   */
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat — where bulk delete lives
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    bulkDeleteMutate.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const deleteButton = () => screen.getByRole('button', { name: /^delete$/i });

  async function armTheStrip() {
    await renderGrid();
    const box = await screen.findByLabelText('Select Design');
    // Fake timers go in AFTER the render settles and BEFORE the click that arms the
    // strip — the dwell's `setTimeout` has to be scheduled on the fake clock or
    // `advanceTimersByTime` moves a clock nothing is waiting on. Same order as the
    // toast-dwell block below.
    vi.useFakeTimers();
    fireEvent.click(box);
    fireEvent.click(deleteButton());
    const strip = screen.getByRole('alertdialog', { name: /confirm deletion/i });
    // The precondition the whole defect rests on: the strip really is holding focus
    // when it goes away, so there really is something to orphan.
    expect(screen.getByRole('button', { name: /^confirm delete$/i })).toHaveFocus();
    return strip;
  }

  it('hands focus to the bulk Delete button when the dwell expires', async () => {
    await armTheStrip();
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(
      screen.queryByRole('alertdialog', { name: /confirm deletion/i }),
    ).not.toBeInTheDocument();
    expect(deleteButton()).toHaveFocus();
  });

  it('hands focus to the bulk Delete button when Cancel is clicked', async () => {
    await armTheStrip();
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(
      screen.queryByRole('alertdialog', { name: /confirm deletion/i }),
    ).not.toBeInTheDocument();
    expect(deleteButton()).toHaveFocus();
  });

  it('hands focus to the bulk Delete button when Escape closes the strip', async () => {
    const strip = await armTheStrip();
    fireEvent.keyDown(strip, { key: 'Escape' });
    expect(
      screen.queryByRole('alertdialog', { name: /confirm deletion/i }),
    ).not.toBeInTheDocument();
    expect(deleteButton()).toHaveFocus();
  });

  it('does NOT pull focus back when the user has moved it out of the strip (WCAG 3.2)', async () => {
    // The dwell pauses on focus-WITHIN, so focus parked outside the strip lets the
    // countdown run to expiry — and at that moment the user is somewhere else
    // entirely. Yanking them to the toolbar would be an unrequested context change,
    // which is why the handoff is armed only when the focus being orphaned is the
    // strip's own. Without this the fix trades one WCAG failure for another.
    //
    // The parking spot has to be OUTSIDE the toolbar: while the strip is armed it
    // replaces the whole toolbar row, so the search field and every other toolbar
    // control is unmounted and a column header is the nearest focusable thing left.
    await armTheStrip();
    const elsewhere = screen.getByRole('button', { name: 'Finish' });
    act(() => {
      elsewhere.focus();
    });
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(
      screen.queryByRole('alertdialog', { name: /confirm deletion/i }),
    ).not.toBeInTheDocument();
    expect(elsewhere).toHaveFocus();
    expect(deleteButton()).not.toHaveFocus();
  });
});

describe('GridView — delete toast goes through the global host (#2063)', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat — where bulk delete lives
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    bulkDeleteMutate.mockReset();
    bulkRestoreMutate.mockReset();
  });

  it('announces the undoable delete via the shared ToastHost, with an Undo action', async () => {
    bulkDeleteMutate.mockImplementation((_ids: string[], opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.();
    });
    await renderGrid();
    fireEvent.click(await screen.findByLabelText('Select Design'));
    fireEvent.click(screen.getByRole('button', { name: /^delete$/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm delete/i }));
    // Exactly one row selected => singular copy. The dwell and the hover/focus
    // pause are ToastHost's contract (ToastHost.test.tsx), not re-tested here.
    expect(screen.getByText(/^1 task deleted\.$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^undo$/i })).toBeInTheDocument();
  });

  it('reports a failed delete as an error toast with no Undo', async () => {
    bulkDeleteMutate.mockImplementation((_ids: string[], opts?: { onError?: () => void }) => {
      opts?.onError?.();
    });
    await renderGrid();
    fireEvent.click(await screen.findByLabelText('Select Design'));
    fireEvent.click(screen.getByRole('button', { name: /^delete$/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm delete/i }));
    expect(screen.getByText("Couldn't delete tasks — try again.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^undo$/i })).not.toBeInTheDocument();
  });
});

describe('GridView — a partial bulk delete (#5046)', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE';
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    bulkDeleteMutate.mockReset();
  });

  it('toasts the refusal reason, keeps only the refused row selected and refetches', async () => {
    const message = 'Deleting this task cannot be recalculated — the schedule would break.';
    bulkDeleteMutate.mockImplementation(
      (ids: string[], opts?: { onError?: (e: Error) => void }) => {
        opts?.onError?.(
          new BulkRowRejectedError([{ index: 0, id: ids[0], code: 'invalid', message }]),
        );
      },
    );
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    await renderGrid();
    fireEvent.click(await screen.findByLabelText('Select Design'));
    fireEvent.click(screen.getByRole('button', { name: /^delete$/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm delete/i }));
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't delete tasks — try again.")).not.toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['tasks', expect.anything()] });
    expect(screen.getByLabelText('Select Design')).toBeChecked();
    invalidate.mockRestore();
  });
});

describe('GridView — select-all toggle', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
  });

  it('selects every row, then clears the selection on a second click', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(await screen.findByLabelText('Select all tasks'));
    expect(await screen.findByText('3 selected')).toBeInTheDocument();
    // Second click hits the already-all-selected branch and clears instead.
    await user.click(screen.getByLabelText('Deselect all tasks'));
    await waitFor(() => expect(screen.queryByText('3 selected')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Select all tasks')).toBeInTheDocument();
  });
});

describe('GridView — singular announcement', () => {
  beforeEach(() => {
    projectMethodology = 'HYBRID'; // starts outline so the flat switch is a change
    scheduleTasksMockReturn = { tasks: [mockTasks[2]], links: [], isLoading: false, error: null };
  });

  it('announces "1 task shown" (not "1 tasks") for a single-row project', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(await screen.findByRole('button', { name: 'Flat list' }));
    expect(await screen.findByText('Switched to flat mode. 1 task shown.')).toBeInTheDocument();
  });
});

describe('GridView — loading skeleton shape', () => {
  it('indents the skeleton rows while the outline mode is loading', async () => {
    projectMethodology = 'HYBRID';
    scheduleTasksMockReturn = { tasks: null, links: [], isLoading: true, error: null };
    await renderGrid();
    const busy = document.querySelector('[aria-busy="true"]');
    expect(busy).not.toBeNull();
    const rows = Array.from((busy as HTMLElement).children) as HTMLElement[];
    expect(rows).toHaveLength(10);
    // Outline previews the hierarchy: rows step 0 / 16 / 32px and repeat.
    expect(rows[0].style.marginLeft).toBe('0px');
    expect(rows[1].style.marginLeft).toBe('16px');
    expect(rows[2].style.marginLeft).toBe('32px');
  });

  it('leaves the skeleton rows flush while the flat mode is loading', async () => {
    projectMethodology = 'AGILE';
    scheduleTasksMockReturn = { tasks: null, links: [], isLoading: true, error: null };
    await renderGrid();
    const rows = Array.from(
      (document.querySelector('[aria-busy="true"]') as HTMLElement).children,
    ) as HTMLElement[];
    expect(rows.every((r) => r.style.marginLeft === '' || r.style.marginLeft === '0px')).toBe(true);
  });
});

describe('GridView — empty-project toolbar', () => {
  beforeEach(() => {
    scheduleTasksMockReturn = { tasks: [], links: [], isLoading: false, error: null };
  });

  it('keeps the expand/collapse controls inert on an empty outline project', async () => {
    const user = userEvent.setup();
    projectMethodology = 'HYBRID';
    await renderGrid();
    await user.click(await screen.findByRole('button', { name: 'Expand all' }));
    await user.click(screen.getByRole('button', { name: 'Collapse all' }));
    // Nothing to expand — the empty state stays put rather than erroring.
    expect(screen.getByText(/no tasks yet/i)).toBeInTheDocument();
  });

  it('keeps select-all inert and CSV disabled on an empty flat project', async () => {
    const user = userEvent.setup();
    projectMethodology = 'AGILE';
    await renderGrid();
    const selectAll = await screen.findByLabelText('Select all tasks');
    await user.click(selectAll);
    expect(screen.getByLabelText('Select all tasks')).toBeInTheDocument();
    expect(screen.queryByText(/selected$/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /export tasks as csv/i })).toBeDisabled();
  });

  it('opens and closes the create modal from the empty-project toolbar', async () => {
    const user = userEvent.setup();
    projectMethodology = 'AGILE';
    await renderGrid();
    await user.click(await screen.findByRole('button', { name: /^\+ task$/i }));
    const dialog = await screen.findByRole('dialog', { name: /task form/i });
    // Toolbar "+ Task" creates a root task — no parent.
    expect(within(dialog).getByTestId('parent-id')).toHaveTextContent('none');
    await user.click(within(dialog).getByRole('button', { name: /close form/i }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /task form/i })).not.toBeInTheDocument(),
    );
  });
});

describe('GridView — ?task= effect after the deep link is consumed', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    useTaskDrawerStore.setState({ task: null, projectId: null });
  });

  it('consumes the deep link exactly once, even when the task list re-resolves', async () => {
    const user = userEvent.setup();
    await renderGrid(['/projects/proj-1/grid?task=t2']);
    await waitFor(() => expect(useTaskDrawerStore.getState().task?.id).toBe('t2'));
    // Close the drawer, then hand the component a fresh tasks array (a refetch).
    act(() => useTaskDrawerStore.setState({ task: null, projectId: null }));
    scheduleTasksMockReturn = {
      tasks: [...mockTasks],
      links: [],
      isLoading: false,
      error: null,
    };
    await user.click(screen.getByRole('button', { name: 'Grouped' }));
    // The one-shot ref holds: the refetch does not re-open the drawer the user closed.
    expect(useTaskDrawerStore.getState().task).toBeNull();
  });
});

describe('GridView — row click-through to the drawer', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat rows carry onOpenDetail
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    useTaskDrawerStore.setState({ task: null, projectId: null });
  });

  it('opens the app-wide drawer on the clicked row, scoped to the project', async () => {
    await renderGrid();
    const row = await screen.findByRole('row', { name: 'Open details for Design' });
    fireEvent.keyDown(row, { key: 'Enter' });
    await waitFor(() => {
      const open = useTaskDrawerStore.getState();
      expect(open.task?.id).toBe('t3');
      expect(open.projectId).toBe('proj-1');
    });
  });
});

describe('GridView — singular undo copy (#2078)', () => {
  beforeEach(() => {
    projectMethodology = 'AGILE'; // flat
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    bulkDeleteMutate.mockReset();
    bulkRestoreMutate.mockReset();
    bulkDeleteMutate.mockImplementation((_ids: string[], opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.();
    });
    bulkRestoreMutate.mockImplementation((_ids: string[], opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.();
    });
  });

  it('says "1 task restored" — not "1 tasks" — when a single row is undone', async () => {
    const user = userEvent.setup();
    await renderGrid();
    await user.click(await screen.findByLabelText('Select Design'));
    await user.click(await screen.findByRole('button', { name: /^delete$/i }));
    await user.click(await screen.findByRole('button', { name: /confirm delete/i }));
    await user.click(await screen.findByRole('button', { name: /^undo$/i }));
    expect(await screen.findByText('1 task restored.')).toBeInTheDocument();
    expect(bulkRestoreMutate).toHaveBeenCalledWith(['t3'], expect.anything());
  });
});

describe('GridView — phone overflow menu (#1710, web rules 110–112)', () => {
  beforeEach(() => {
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
    useWbsStore.setState({ selectedTaskId: null });
    // Every min-width query fails, so `useBreakpoint` reports `sm`.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: /^\(max-width:/.test(query),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('flat mode selects every row from the menu', async () => {
    projectMethodology = 'AGILE';
    const user = userEvent.setup();
    await renderGrid();
    await user.click(await screen.findByRole('button', { name: 'Grid secondary controls' }));
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Select all tasks' }));
    expect(await screen.findByText('3 selected')).toBeInTheDocument();
  });

  it('outline mode adds a child of the selected row from the menu', async () => {
    projectMethodology = 'HYBRID';
    const user = userEvent.setup();
    await renderGrid();
    const row = (await screen.findByText('Design')).closest('[role="row"]');
    await user.click(row as HTMLElement);
    await user.click(screen.getByRole('button', { name: 'Grid secondary controls' }));
    await user.click(screen.getByRole('menuitem', { name: 'Add child task' }));
    const dialog = await screen.findByRole('dialog', { name: /task form/i });
    expect(within(dialog).getByTestId('parent-id')).toHaveTextContent('t3');
  });
});

describe('GridView — shared filter', () => {
  beforeEach(() => {
    useTaskDrawerStore.setState({ task: null, projectId: null });
    projectMethodology = 'AGILE'; // flat
    scheduleTasksMockReturn = { tasks: mockTasks, links: [], isLoading: false, error: null };
  });

  it('shows only the rows the server matched and counts them against every row', async () => {
    await renderGrid([`/projects/proj-1/grid?owner=${R1}`]);
    expect(await screen.findByText('Requirements')).toBeInTheDocument();
    expect(screen.queryByText('Design')).not.toBeInTheDocument();
    expect(screen.getByTestId('filter-result')).toHaveTextContent('2 of 3 rows');
    expect(
      screen.getByRole('button', { name: 'Remove Owner: Alice Smith filter' }),
    ).toBeInTheDocument();
  });

  it('writes a pick to the URL under the shared key', async () => {
    const user = userEvent.setup();
    const { search } = await renderGridWithRouter();
    await user.click(await screen.findByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('checkbox', { name: /^Bob Jones/ }));
    await waitFor(() => expect(search()).toBe(`?owner=${R2}`));
    expect(screen.queryByText('Planning')).not.toBeInTheDocument();
  });

  it('restores a link made with the older label key and an owner name', async () => {
    const { search } = await renderGridWithRouter([
      `/projects/proj-1/grid?owner=Alice%20Smith&fl=${L1}`,
    ]);
    expect(
      await screen.findByRole('button', { name: 'Remove Label: Needs review filter' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(Object.fromEntries(new URLSearchParams(search()))).toEqual({ owner: R1, label: L1 }),
    );
  });

  it('still resolves an old link while the open drawer writes the same URL', async () => {
    useTaskDrawerStore.setState({ task: mockTasks[2], projectId: 'proj-1' });
    const { search } = await renderGridWithRouter(['/projects/proj-1/grid?owner=Alice%20Smith']);
    await waitFor(() => expect(new URLSearchParams(search()).get('owner')).toBe(R1));
    expect(new URLSearchParams(search()).get('task')).toBe('t3');
  });

  it('says when nothing matches, and Clear filters brings the rows back', async () => {
    const user = userEvent.setup();
    await renderGrid([`/projects/proj-1/grid?owner=${R3}`]);
    expect(await screen.findByText('No tasks match these filters')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /export tasks as csv/i })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('Planning')).toBeInTheDocument();
  });

  it('keeps the parents of a match in the outline', async () => {
    projectMethodology = 'HYBRID'; // outline
    await renderGrid(['/projects/proj-1/grid?critical=1']);
    expect(await screen.findByText('Requirements')).toBeInTheDocument();
    expect(screen.getByText('Planning')).toBeInTheDocument();
    expect(screen.queryByText('Design')).not.toBeInTheDocument();
  });

  it('removing the Overdue chip reverts the derived flat view to the persisted mode', async () => {
    projectMethodology = 'HYBRID';
    const user = userEvent.setup();
    await renderGrid(['/projects/proj-1/grid?due=overdue']);
    await screen.findByRole('grid', { name: /item list/i });
    await user.click(screen.getByRole('button', { name: 'Remove Overdue filter' }));
    expect(await screen.findByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
  });

  it('exports only the matched rows', async () => {
    const user = userEvent.setup();
    exportTasksToCsv.mockClear();
    await renderGrid(['/projects/proj-1/grid?critical=1']);
    await user.click(await screen.findByRole('button', { name: /export tasks as csv/i }));
    const rows = exportTasksToCsv.mock.calls[0][0] as Task[];
    expect(rows.map((t) => t.id)).toEqual(['t2']);
  });

  it('draws no rows until an opening filter is answered, but shows its chip', async () => {
    matchStatusMock = 'first-load';
    await renderGrid(['/projects/proj-1/grid?critical=1']);
    expect(await screen.findByRole('button', { name: 'Remove Critical filter' })).toBeInTheDocument();
    expect(screen.queryByText('Planning')).not.toBeInTheDocument();
  });

  it('keeps every row when the filter fails, and says so', async () => {
    matchStatusMock = 'error';
    await renderGrid(['/projects/proj-1/grid?critical=1']);
    expect(await screen.findByText('Planning')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Filter not applied, showing all');
  });
});
