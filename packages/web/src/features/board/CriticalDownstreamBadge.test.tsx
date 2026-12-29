import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProvidersAndRouter as render } from '@/test/utils';
import { BoardCard } from './BoardCard';
import { CriticalDownstreamProvider } from './CriticalDownstreamProvider';
import { Board2Card } from './v2/Board2Card';
import type { Task } from '@/types';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
let shows: boolean | undefined;
vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: { shows_planning_detail: shows } }),
}));
vi.mock('@/features/shell/useVisibleProjectViews', () => ({
  useVisibleProjectViews: () => ({ visibleViews: new Set(['schedule']) }),
}));

const TASK = {
  id: 't1',
  name: 'Pour slab',
  status: 'IN_PROGRESS',
  isCritical: true,
  progress: 0,
  assignees: [],
} as unknown as Task;

const v1 = (onOpen = vi.fn()) => (
  <BoardCard task={TASK} columns={[]} onMenuMove={vi.fn()} onCardClick={onOpen} />
);
const v2 = (onOpen = vi.fn()) => (
  <ul>
    <Board2Card
      task={TASK}
      col={0}
      laneId="all"
      held={false}
      draggable={false}
      showFields
      onKeyDown={vi.fn()}
      onDragStart={vi.fn()}
      onOpen={onOpen}
    />
  </ul>
);

beforeEach(() => {
  shows = true;
  getMock.mockReset();
  getMock.mockImplementation((url: string) =>
    Promise.resolve({
      data: url.endsWith('/critical-downstream/')
        ? { tasks: [{ task_id: 't1', downstream_count: 3 }] }
        : {
            task_id: 't1',
            downstream_count: 3,
            tasks: [
              {
                task_id: 't2',
                qualified_id: 'P-T-2',
                name: 'Structural steel',
                finish: '2026-04-10',
                is_milestone: false,
              },
            ],
            truncated: true,
          },
    }),
  );
});

describe.each([
  ['v1', v1],
  ['v2', v2],
])('critical-downstream badge on the %s card', (_name, card) => {
  it('counts, lists on click without opening the card, and links to the Schedule', async () => {
    const onOpen = vi.fn();
    render(<CriticalDownstreamProvider>{card(onOpen)}</CriticalDownstreamProvider>);
    const badge = await screen.findByRole('button', {
      name: '3 critical tasks downstream of Pour slab. Show the list.',
    });
    fireEvent.click(badge);

    expect(await screen.findByText('Structural steel')).toBeInTheDocument();
    expect(screen.getByText('And 2 more.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View in Schedule' })).toHaveAttribute(
      'href',
      '/projects/p1/schedule#task-t1',
    );
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(badge).toHaveFocus();
  });

  it.each([false, undefined])('asks for nothing and draws nothing when told %s', async (told) => {
    shows = told;
    render(<CriticalDownstreamProvider>{card()}</CriticalDownstreamProvider>);
    await waitFor(() => expect(screen.getByText('Pour slab')).toBeInTheDocument());
    expect(getMock).not.toHaveBeenCalled();
    expect(screen.queryByText('downstream')).toBeNull();
  });
});

it('offers a retry when the list cannot be read', async () => {
  render(<CriticalDownstreamProvider>{v1()}</CriticalDownstreamProvider>);
  const badge = await screen.findByRole('button', { name: /critical tasks downstream/ });
  getMock.mockRejectedValue(new Error('down'));
  fireEvent.click(badge);
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
});
