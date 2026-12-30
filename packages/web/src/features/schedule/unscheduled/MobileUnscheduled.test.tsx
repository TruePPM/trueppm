// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import { toast } from '@/components/Toast/toast';
import type { Task } from '@/types';
import { MobileUnscheduled } from './MobileUnscheduled';
import type { Unscheduled } from './useUnscheduled';

const { get, post, demo } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  demo: { isDemoReadOnly: false },
}));
vi.mock('@/hooks/useDemoMode', () => ({ useDemoMode: () => demo }));
vi.mock('@/api/client', () => ({ apiClient: { get, post, patch: vi.fn() } }));

const tasks = [
  { id: 'pred', wbs: '1', name: 'Vendor install', status: 'NOT_STARTED' },
  { id: 'p1', wbs: '2', name: 'Commissioning', status: 'NOT_STARTED' },
  { id: 'u1', wbs: '3', name: 'Signage order', status: 'NOT_STARTED' },
] as Task[];

function split(placeable: number, unlinked: number): Unscheduled {
  return {
    counts: { placeable, unlinked, unlinked_with_resources: 0, backlog: 0, targeted: 0 },
    placeable: placeable
      ? [
          {
            id: 'p1',
            predecessor_id: 'pred',
            dep_type: 'FS',
            lag: 0,
            predecessor_count: 1,
            start: '2027-04-28',
            finish: '2027-05-07',
          },
        ]
      : [],
    unlinked_ids: unlinked ? ['u1'] : [],
    successor_only_ids: [],
    targeted: {},
    cycle: null,
    _provenance: {
      engine_version: '0.5.0',
      plan_version: 7,
      computed_at: '2027-01-04T09:38:00Z',
      stale: false,
      computable: true,
    },
  };
}
let answer: Unscheduled;

const onOpenTask = vi.fn();
function mount(over: { canEdit?: boolean; canLink?: boolean; tasks?: Task[] } = {}) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <MobileUnscheduled
          projectId="p"
          tasks={tasks}
          sprints={[]}
          links={[]}
          canEdit
          canLink
          onOpenTask={onOpenTask}
          {...over}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  demo.isDemoReadOnly = false;
  answer = split(1, 1);
  get.mockImplementation((url: string) =>
    Promise.resolve({ data: url.endsWith('/unscheduled/') ? answer : { id: 'p' } }),
  );
});

it('shows a card for each diagnosis that has tasks, and none at zero', async () => {
  answer = split(0, 1);
  mount();
  expect(await screen.findByRole('button', { name: 'Not linked, 1 task' })).toBeVisible();
  expect(screen.queryByRole('button', { name: /Can be placed/ })).toBeNull();
});

it('accepts checked dates from the full-screen list, then closes it when it empties', async () => {
  mount();
  await userEvent.click(await screen.findByRole('button', { name: 'Can be placed, 1 task' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('FS after 1 Vendor install');
  // Every placeable row arrives chosen.
  expect(screen.getByRole('checkbox', { name: 'Select Commissioning' })).toBeChecked();
  post.mockImplementationOnce(() => {
    answer = split(0, 1);
    return Promise.resolve({
      data: { accepted: [{ id: 'p1', planned_start: '2027-04-28' }], rejected: [] },
    });
  });
  await userEvent.click(screen.getByRole('button', { name: 'Accept 1 engine date' }));
  expect(post.mock.calls[0][1]).toMatchObject({ task_ids: ['p1'], plan_version: 7 });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('keeps Set start and Assign behind More, beside the primary Link', async () => {
  mount();
  await userEvent.click(await screen.findByRole('button', { name: 'Not linked, 1 task' }));
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select Signage order' }));
  expect(screen.queryByRole('button', { name: /^Set start/ })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
  expect(screen.getByRole('button', { name: 'Set start for 1…' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Assign 1 to sprint…' })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Link 1 after…' }));
  expect(screen.getByLabelText('It will start after…')).toBeVisible();
});

it('opens a task from its row, and gives a viewer nothing else', async () => {
  mount({ canEdit: false, canLink: false });
  await userEvent.click(await screen.findByRole('button', { name: 'Not linked, 1 task' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: /Signage order/ }));
  expect(onOpenTask).toHaveBeenCalledWith('u1');
  // The list would otherwise sit over the task's drawer.
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('says how many Backlog items the list leaves out, under the cards', async () => {
  answer.counts.backlog = 3;
  mount();
  expect(await screen.findByText(/\+ 3 Backlog items aren't counted/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Open Backlog' })).toBeVisible();
});

it('drops the Backlog line with the cards when both counts are zero', async () => {
  answer = split(0, 0);
  answer.counts.backlog = 3;
  mount();
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(screen.queryByText(/Backlog/)).toBeNull();
});

it('places every datable row by dependencies, and no other, with one Idempotency-Key', async () => {
  post.mockResolvedValue({
    data: {
      placement: {
        floor_date: '2027-01-04',
        unlinked: 'leave',
        placed: [],
        left_undated: [{ id: 'u1', name: 'Signage order', planned_start: null }],
        unplaceable: [],
        recalculation_enqueued: false,
      },
    },
  });
  mount();
  await userEvent.click(
    await screen.findByRole('button', { name: 'Place 2 tasks by dependencies…' }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Place 2 tasks' }));
  expect(post).toHaveBeenCalledTimes(1);
  const [url, body, config] = post.mock.calls[0] as [
    string,
    { place_by_dependencies: { task_ids: string[]; unlinked: string } },
    { headers: Record<string, string> },
  ];
  expect(url).toBe('/projects/p/tasks/bulk/');
  // `pred` is dated already: neither bucket names it.
  expect(body.place_by_dependencies.task_ids).toEqual(['p1', 'u1']);
  expect(body.place_by_dependencies.unlinked).toBe('leave');
  expect(config.headers['Idempotency-Key']).toBeTruthy();
  expect(await screen.findByText(/1 task left undated/)).toBeVisible();
});

it('sends the first 500 of 501 datable rows and says how to reach the rest', async () => {
  const many = Array.from({ length: 501 }, (_, i) => ({
    id: `n${i}`,
    wbs: `${i + 1}`,
    name: `Task ${i}`,
    status: 'NOT_STARTED',
  })) as Task[];
  answer = split(0, 1);
  answer.counts.unlinked = many.length;
  answer.unlinked_ids = many.map((t) => t.id);
  post.mockResolvedValue({ data: {} });
  mount({ tasks: many });
  await userEvent.click(
    await screen.findByRole('button', { name: 'Place 500 tasks by dependencies…' }),
  );
  expect(screen.getByText(/still\s+count toward the next 500/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Place 500 tasks' }));
  const [, body] = post.mock.calls[0] as [
    string,
    { place_by_dependencies: { task_ids: string[] } },
  ];
  expect(body.place_by_dependencies.task_ids).toEqual(many.slice(0, 500).map((t) => t.id));
});

it('offers no placement to a reader who cannot edit', async () => {
  mount({ canEdit: false });
  await screen.findByRole('button', { name: 'Not linked, 1 task' });
  expect(screen.queryByRole('button', { name: /by dependencies/ })).toBeNull();
});

it('opens nothing and writes nothing when offline at press time', async () => {
  mount();
  const button = await screen.findByRole('button', { name: 'Place 2 tasks by dependencies…' });
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  await userEvent.click(button);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(post).not.toHaveBeenCalled();
  online.mockRestore();
});

it.each([
  ['Accept engine dates', 'Can be placed, 1 task', [], 'Accept 1 engine date'],
  ['Set start', 'Not linked, 1 task', ['More actions', 'Set start for 1…'], 'Set start'],
])('refuses %s offline with a message and sends nothing', async (_act, card, steps, submit) => {
  const refused = vi.spyOn(toast, 'error');
  mount();
  await userEvent.click(await screen.findByRole('button', { name: card }));
  if (card.startsWith('Not')) {
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Signage order' }));
  }
  for (const name of steps) await userEvent.click(screen.getByRole('button', { name }));
  const date = screen.queryByLabelText('Start 1 task on');
  if (date) fireEvent.change(date, { target: { value: '2027-02-01' } });
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  await userEvent.click(screen.getByRole('button', { name: submit }));
  expect(refused).toHaveBeenCalledWith('You’re offline — nothing was changed.', expect.any(Number));
  expect(post).not.toHaveBeenCalled();
  // What was chosen stays put for a retry.
  expect(screen.getByRole('dialog')).toBeVisible();
  online.mockRestore();
});

it('starts as one collapsed line in the read-only demo and opens on tap (#4069)', async () => {
  demo.isDemoReadOnly = true;
  mount({ canEdit: false });
  const toggle = await screen.findByRole('button', { name: 'Unscheduled, 2 tasks' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('button', { name: /^Not linked/ })).not.toBeInTheDocument();
  await userEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: 'Not linked, 1 task' })).toBeInTheDocument();
  await userEvent.click(toggle);
  expect(screen.queryByRole('button', { name: /^Not linked/ })).not.toBeInTheDocument();
});

it('renders no line in the demo when nothing is unscheduled', async () => {
  demo.isDemoReadOnly = true;
  answer = split(0, 0);
  mount({ canEdit: false });
  await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  expect(screen.queryByRole('button', { name: /^Unscheduled/ })).not.toBeInTheDocument();
});

it('keeps the cards open, with no extra line, on a normal install', async () => {
  mount();
  expect(await screen.findByRole('button', { name: 'Not linked, 1 task' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Unscheduled/ })).not.toBeInTheDocument();
});

it('offers no placement or selection while the rows are slim (#3382)', async () => {
  const slim = { id: 't-slim', wbs: '9', name: 'Slim row', isSlim: true } as Task;
  mount({ tasks: [slim] });
  await userEvent.click(await screen.findByRole('button', { name: 'Can be placed, 1 task' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button', { name: /by dependencies/ })).toBeNull();
});
