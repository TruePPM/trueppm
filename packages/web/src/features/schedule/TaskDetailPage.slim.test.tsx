/**
 * The task page against the REAL `useScheduleTasks` and the slim Schedule bootstrap
 * (#3382). The sibling `TaskDetailPage.test.tsx` mocks the hook; these tests exist
 * because the defect lived in the seam between the two: a draft seeded from a slim
 * row (no `notes`) was blurred back over the stored description.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { TaskScheduleRow } from '@/api/types';
import { registry } from '@/lib/widget-registry';
import { scheduleRowToApiTask, useScheduleTasks } from '@/hooks/useScheduleTasks';
import { TaskDetailPage } from './TaskDetailPage';

const { getMock, mutate } = vi.hoisted(() => ({ getMock: vi.fn(), mutate: vi.fn() }));

vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));
vi.mock('@/hooks/useProjectRef', () => ({ useProjectRef: () => undefined }));
vi.mock('@/hooks/useCurrentUserRole', () => ({ useCurrentUserRole: () => ({ role: 300 }) }));
const project = vi.hoisted(() => ({
  data: undefined as { shows_planning_detail: boolean } | undefined,
}));
vi.mock('@/hooks/useProject', () => ({ useProject: () => project }));
vi.mock('@/hooks/useTaskMutations', () => ({ useUpdateTask: () => ({ mutate }) }));
vi.mock('./TaskDetailDrawer', () => ({ SectionList: () => <div data-testid="section-list" /> }));
vi.mock('./TaskScheduleStrip', () => ({ TaskScheduleStrip: () => <div /> }));

const PROJECT = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';

const SLIM: TaskScheduleRow = {
  id: TASK,
  short_id: '00000001',
  short_id_display: 'T-1',
  name: 'Foundation',
  wbs_path: '1',
  status: 'NOT_STARTED',
  status_source: 'committed',
  board_lane: '',
  structure_role: 'work',
  own_status: null,
  own_estimate: null,
  auto_container: false,
  is_milestone: false,
  milestone_at_day_end: false,
  is_subtask: false,
  is_summary: false,
  is_phase: false,
  parent_id: null,
  duration: 3,
  duration_is_placeholder: false,
  remaining_duration: 3,
  percent_complete: 0,
  planned_start: null,
  effective_start_floor: null,
  deadline: null,
  early_start: '2026-01-05',
  early_finish: '2026-01-07',
  scheduled_start: '2026-01-05',
  late_finish: '2026-01-07',
  total_float: 0,
  free_float: 0,
  is_critical: false,
  actual_start: null,
  actual_finish: null,
  optimistic_duration: null,
  most_likely_duration: null,
  pessimistic_duration: null,
  estimate_status: null,
  sprint: null,
  story_points: null,
  remaining_points: null,
  type: 'task',
  governance_class: 'standard',
  delivery_mode: 'waterfall',
  executor_kind: 'human',
  agent_state: '',
  server_version: 7,
  assignments: [],
  labels: [],
};

/** The full list row: the slim projection plus what it omits, notes included. */
const FULL = { ...scheduleRowToApiTask(SLIM), notes: 'real', can_edit: true };

let releaseWalk: () => void = () => undefined;

beforeEach(() => {
  const walkGate = new Promise<void>((resolve) => {
    releaseWalk = resolve;
  });
  getMock.mockImplementation(async (url: string) => {
    if (url === '/schedule-tasks/')
      return { data: { count: 1, next: null, previous: null, results: [SLIM] } };
    if (url === '/tasks/') {
      await walkGate;
      return { data: { results: [FULL], next: null, previous: null } };
    }
    return { data: { count: 0, next: null, previous: null, results: [] } };
  });
});

afterEach(() => {
  project.data = undefined;
  vi.clearAllMocks();
});

/** The Schedule, painting from the bootstrap in the same cache (e.g. it was open). */
function SchedulePainter() {
  useScheduleTasks(PROJECT, { bootstrap: true });
  return null;
}

function renderPage({ withSchedule }: { withSchedule: boolean }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      {withSchedule && <SchedulePainter />}
      <MemoryRouter initialEntries={[`/projects/${PROJECT}/tasks/${TASK}`]}>
        <Routes>
          <Route path="/projects/:projectId/tasks/:taskId" element={<TaskDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function blurDescriptionUntouched() {
  fireEvent.click(screen.getByRole('button', { name: 'Description' }));
  const textarea = await screen.findByRole('textbox', { name: 'Description' });
  expect(textarea).toHaveValue('real');
  fireEvent.blur(textarea);
}

describe('TaskDetailPage over the slim Schedule bootstrap (#3382)', () => {
  it('a cold deep link never asks for the bootstrap and never PATCHes the notes on blur', async () => {
    renderPage({ withSchedule: false });
    expect(await screen.findByText(/Loading task/)).toBeInTheDocument();
    releaseWalk();
    expect(await screen.findByText('real')).toBeInTheDocument();
    await blurDescriptionUntouched();
    expect(mutate).not.toHaveBeenCalled();
    expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(0);
  });

  it('shows loading, not the slim row, while the Schedule painted it, then the real notes', async () => {
    renderPage({ withSchedule: true });
    await waitFor(() =>
      expect(getMock.mock.calls.filter(([url]) => url === '/schedule-tasks/')).toHaveLength(1),
    );
    // While the cache holds the slim row the page offers no editable field at all.
    expect(await screen.findByText(/Loading task/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Description' })).not.toBeInTheDocument();

    releaseWalk();
    expect(await screen.findByText('real')).toBeInTheDocument();
    await blurDescriptionUntouched();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('offers no Advanced disclosure when there is nothing to put in it', async () => {
    vi.spyOn(registry, 'get').mockReturnValue([]);
    project.data = { shows_planning_detail: false };
    renderPage({ withSchedule: false });
    releaseWalk();
    expect(await screen.findByText('real')).toBeInTheDocument();
    expect(screen.queryByTestId('task-page-advanced')).not.toBeInTheDocument();
  });
});
