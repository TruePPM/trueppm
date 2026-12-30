import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import type { Task, TaskLink } from '@/types';
import type { TaskBulkPlacementResult } from '@/hooks/useTaskMutations';
import {
  placementPreferenceKey,
  placementResultLine,
  suggestedChoice,
  unlinkedTasks,
} from './placeByDependencies';

const mutate = vi.fn();
vi.mock('@/hooks/useTaskMutations', () => ({
  usePlaceTasks: () => ({ mutate, isPending: false }),
}));

const { LinksStateContext } = await import('../../linksState');
const { PlaceByDependenciesSection } = await import('./PlaceByDependenciesSection');

function task(id: string, name: string, extra: Partial<Task> = {}): Task {
  return { id, name, ...extra } as Task;
}

const A = task('a', 'Alpha');
const B = task('b', 'Bravo');
const C = task('c', 'Charlie', { sourceKind: 'msproject_import' });
const D = task('d', 'Delta', { sourceKind: 'msproject_import' });
const LINKS: TaskLink[] = [{ id: 'l1', sourceId: 'a', targetId: 'b', type: 'FS' } as TaskLink];

describe('placeByDependencies helpers', () => {
  it('names only tasks with no edge in either direction, in list order', () => {
    expect(unlinkedTasks([D, A, C, B], LINKS).map((t) => t.id)).toEqual(['d', 'c']);
  });

  it('suggests chaining only when every unlinked task came from an outline-ordered import', () => {
    expect(suggestedChoice([C, D])).toBe('chain_in_list_order');
    expect(suggestedChoice([C, task('e', 'Echo', { sourceKind: 'hand' })])).toBe('leave');
    expect(suggestedChoice([C])).toBe('leave');
  });

  it('keys the preference per person and project, and never on a shared login (rule 431)', () => {
    expect(placementPreferenceKey(7, 'p1', false)).toBe('trueppm.schedule.placeUnlinked.7.p1');
    expect(placementPreferenceKey(7, 'p1', true)).toBeNull();
    expect(placementPreferenceKey(undefined, 'p1', false)).toBeNull();
  });

  it('states what happened in one line', () => {
    const result: TaskBulkPlacementResult = {
      floor_date: '2026-03-02',
      unlinked: 'chain_in_list_order',
      placed: [
        { id: 'c', name: 'Charlie', planned_start: '2026-03-02', linked: false, chained: true },
        { id: 'd', name: 'Delta', planned_start: '2026-03-02', linked: false, chained: true },
      ],
      left_undated: [{ id: 'x', name: 'X', planned_start: null }],
      unplaceable: [{ id: 'p', name: 'Phase 1', code: 'phase', message: 'm' }],
      recalculation_enqueued: true,
    };
    expect(placementResultLine(result)).toBe(
      'Placed 2 tasks from 2026-03-02, 2 chained in list order. 1 task left undated. ' +
        'Not placed: Phase 1 (a phase). Dates update after the schedule recalculates.',
    );
  });
});

describe('PlaceByDependenciesSection', () => {
  it.each(['loading', 'error'] as const)(
    'offers no placement and says why while the links are %s (#3382)',
    (s) => {
      render(
        <LinksStateContext.Provider value={s}>
          <PlaceByDependenciesSection
            projectId="p1"
            tasks={[A, B, C, D]}
            links={[]}
            userId={7}
            sharedLogin={false}
            disabled={false}
          />
        </LinksStateContext.Provider>,
      );
      expect(screen.getByRole('status')).toHaveTextContent(
        s === 'error' ? /Dependencies couldn’t load/ : /Dependencies are still loading/,
      );
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByText(/no dependencies/)).toBeNull();
    },
  );

  it('suggests the default from the loaded links, not the empty list seen while loading (#3382)', () => {
    const view = (state: 'loading' | 'ready', links: TaskLink[]) => (
      <LinksStateContext.Provider value={state}>
        <PlaceByDependenciesSection
          projectId="p1"
          tasks={[A, B, C, D]}
          links={links}
          userId={7}
          sharedLogin={false}
        />
      </LinksStateContext.Provider>
    );
    // With no links all four look unlinked, two of them hand-made: that suggests "leave".
    const { rerender } = render(view('loading', []));
    rerender(view('ready', LINKS));
    expect(screen.getByRole('radio', { name: 'Chain them in list order' })).toBeChecked();
  });

  beforeEach(() => {
    mutate.mockReset();
    window.localStorage.clear();
  });

  it('lists unlinked tasks by name and preselects the import suggestion on first use', () => {
    render(
      <PlaceByDependenciesSection
        projectId="p1"
        tasks={[A, B, C, D]}
        links={LINKS}
        userId={7}
        sharedLogin={false}
      />,
    );
    expect(screen.getByText('2 tasks have no dependencies:')).toBeInTheDocument();
    expect(screen.getByText('Charlie')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Chain them in list order' })).toBeChecked();
  });

  it('preselects the stored choice, sends it, stores the new one and shows the result line', () => {
    window.localStorage.setItem('trueppm.schedule.placeUnlinked.7.p1', 'start_on_floor');
    render(
      <PlaceByDependenciesSection
        projectId="p1"
        tasks={[A, C, D]}
        links={LINKS}
        userId={7}
        sharedLogin={false}
      />,
    );
    expect(screen.getByRole('radio', { name: 'Start them on the floor date' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Leave them undated' }));
    fireEvent.click(screen.getByRole('button', { name: 'Place 3 tasks' }));
    expect(mutate).toHaveBeenCalledTimes(1);
    const [args, handlers] = mutate.mock.calls[0] as [
      { taskIds: string[]; unlinked: string; idempotencyKey: string },
      { onSuccess: (d: unknown) => void },
    ];
    expect(args.taskIds).toEqual(['a', 'c', 'd']);
    expect(args.unlinked).toBe('leave');
    expect(args.idempotencyKey).toBeTruthy();
    expect(window.localStorage.getItem('trueppm.schedule.placeUnlinked.7.p1')).toBe('leave');
    act(() => {
      handlers.onSuccess({
        placement: {
          floor_date: '2026-03-02',
          unlinked: 'leave',
          placed: [
            { id: 'a', name: 'Alpha', planned_start: '2026-03-02', linked: true, chained: false },
          ],
          left_undated: [
            { id: 'c', name: 'Charlie', planned_start: null },
            { id: 'd', name: 'Delta', planned_start: null },
          ],
          unplaceable: [],
          recalculation_enqueued: true,
        },
      });
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Placed 1 task from 2026-03-02. 2 tasks left undated.',
    );
  });

  it('writes nothing when the connection drops before the press', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    render(
      <PlaceByDependenciesSection
        projectId="p1"
        tasks={[A, C, D]}
        links={LINKS}
        userId={7}
        sharedLogin={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Place 3 tasks' }));
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('offline');
    online.mockRestore();
  });

  it('neither reads nor writes the preference on a shared login', () => {
    window.localStorage.setItem('trueppm.schedule.placeUnlinked.7.p1', 'start_on_floor');
    render(
      <PlaceByDependenciesSection
        projectId="p1"
        tasks={[A, C, D]}
        links={LINKS}
        userId={7}
        sharedLogin
      />,
    );
    expect(screen.getByRole('radio', { name: 'Chain them in list order' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Place 3 tasks' }));
    expect(window.localStorage.getItem('trueppm.schedule.placeUnlinked.7.p1')).toBe(
      'start_on_floor',
    );
  });

  it('asks for a slip reason only after the server says one is needed, then sends it', () => {
    render(
      <PlaceByDependenciesSection
        projectId="p1"
        tasks={[A]}
        links={LINKS}
        userId={7}
        sharedLogin={false}
      />,
    );
    const reasonLabel = 'Reason for moving committed work later';
    expect(screen.queryByRole('textbox', { name: reasonLabel })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Place 1 task' }));
    const [first, handlers] = mutate.mock.calls[0] as [
      { slipReason?: string },
      { onSuccess: (d: unknown) => void },
    ];
    expect(first.slipReason).toBeUndefined();
    const refused = (code: string) => ({
      placement: {
        floor_date: '2026-03-02',
        unlinked: 'leave',
        placed: [],
        left_undated: [],
        unplaceable: [{ id: 'a', name: 'Alpha', code, message: 'm' }],
        recalculation_enqueued: false,
      },
    });
    // A caller without the accept authority files a pending request: no field.
    act(() => handlers.onSuccess(refused('commitment_slip_requires_acceptance')));
    expect(screen.queryByRole('textbox', { name: reasonLabel })).not.toBeInTheDocument();

    act(() => handlers.onSuccess(refused('slip_reason_required')));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Not placed: Alpha (moves committed work past the sprint end; add a reason).',
    );
    fireEvent.change(screen.getByRole('textbox', { name: reasonLabel }), {
      target: { value: '  Vendor slipped ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Place 1 task' }));
    const [second] = mutate.mock.calls[1] as [{ slipReason?: string }];
    expect(second.slipReason).toBe('Vendor slipped');
  });
});
