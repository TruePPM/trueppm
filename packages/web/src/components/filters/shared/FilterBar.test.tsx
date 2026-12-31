import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation, useSearchParams } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import type { Task } from '@/types';
import type { MatchParams } from '@/test/fakeTaskMatch';
import type { TaskMatch } from './useTaskMatch';
import { FilterBar } from './FilterBar';
import {
  GRID_FILTERS,
  SCHEDULE_FILTERS,
  boardFilters,
  type FilterViewCapability,
} from './sharedFilters';
import { useViewFilters } from './useViewFilters';

const AISHA = '11111111-1111-4111-8111-111111111111';
const KAY = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';

const h = vi.hoisted(() => ({
  pool: undefined as unknown,
  forced: null as unknown,
  phone: false,
  info: vi.fn(),
  action: vi.fn(),
  asked: [] as unknown[],
}));
vi.mock('@/hooks/useProjectResourcePool', () => ({
  useProjectResourcePool: () => ({ data: h.pool, isError: false }),
}));
vi.mock('@/hooks/useLabels', () => ({ useLabels: () => ({ data: [] }) }));
vi.mock('@/hooks/useSprints', () => ({ useSprints: () => ({ sprints: [] }) }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => (h.phone ? 'sm' : 'lg') }));
vi.mock('@/components/Toast/toast', () => ({ toast: { info: h.info, action: h.action } }));
vi.mock('./useTaskMatch', async () => {
  const { fakeTaskMatch } = await import('@/test/fakeTaskMatch');
  return {
    useTaskMatch: (_: string, params: MatchParams): TaskMatch => {
      h.asked.push(params);
      return (h.forced as TaskMatch | null) ?? fakeTaskMatch(ROWS, params, [KAY]);
    },
  };
});

const row = (id: string, over: Partial<Task> = {}): Task =>
  ({ id, name: id, status: 'NOT_STARTED', isCritical: false, assignees: [], ...over }) as Task;
const ROWS: Task[] = [
  row('Pour slab', { assignees: [{ resourceId: AISHA, name: 'Aisha N.', units: 100 }] }),
  row('Order steel', {
    // `kind` is read only when Kay is off the roster; a roster entry wins.
    assignees: [{ resourceId: KAY, name: 'Kay', units: 100, kind: 'ai_agent' }],
    isCritical: true,
  }),
  row('Later', { status: 'BACKLOG' }),
];

function SortButton() {
  const [params, setParams] = useSearchParams();
  return (
    <button
      type="button"
      onClick={() => {
        const next = new URLSearchParams(params);
        next.set('sort', 'name');
        next.delete('task');
        setParams(next, { replace: true });
      }}
    >
      Sort by name
    </button>
  );
}

function Harness({ capability }: { capability: FilterViewCapability }) {
  const view = useViewFilters({ projectId: 'p1', capability, rows: ROWS });
  return (
    <>
      <FilterBar view={view} />
      <SortButton />
      <output data-testid="url">{decodeURIComponent(useLocation().search)}</output>
    </>
  );
}
const open = (qs = '', capability: FilterViewCapability = GRID_FILTERS) =>
  renderWithRouter(<Harness capability={capability} />, { initialEntries: [`/grid${qs}`] });
const url = () => screen.getByTestId('url').textContent;
const button = () => screen.getByRole('button', { name: /^Filter/ });
const pick = (name: RegExp | string, role: 'checkbox' | 'radio' = 'checkbox') =>
  fireEvent.click(within(screen.getByRole('dialog')).getByRole(role, { name }));

describe('FilterBar', () => {
  beforeEach(() => {
    h.pool = [
      { resourceId: AISHA, resource: { name: 'Aisha N.', isMe: false } },
      { resourceId: KAY, resource: { name: 'Kay', isMe: true } },
    ];
    h.forced = null;
    h.phone = false;
    h.asked = [];
    h.info.mockClear();
    h.action.mockClear();
  });

  it('filters by a named person in two presses, and says so in the URL, count and chip', () => {
    open();
    expect(button()).toHaveAccessibleName('Filter');
    fireEvent.click(button());
    pick(/^Aisha N\./);
    expect(url()).toBe(`?owner=${AISHA}`);
    expect(button()).toHaveAccessibleName('Filter, 1 active');
    expect(screen.getByTestId('filter-result')).toHaveTextContent('1 of 3 rows');
    expect(
      screen.getByRole('button', { name: 'Remove Owner: Aisha N. filter' }),
    ).toBeInTheDocument();
  });

  it('names a non-human in the owner facet, from the roster and from a loaded row', () => {
    h.pool = [{ resourceId: AISHA, resource: { name: 'Aisha N.', isMe: false, kind: 'ai_agent' } }];
    open();
    fireEvent.click(button());
    const owners = within(screen.getByRole('group', { name: 'Owner' }));
    expect(owners.getByRole('checkbox', { name: /^Aisha N\. \(AI agent\)/ })).toBeInTheDocument();
    // Kay is on a loaded row but not on the roster, so the kind comes from the assignment.
    expect(owners.getByRole('checkbox', { name: /^Kay \(AI agent\)/ })).toBeInTheDocument();
  });

  it('lists the signed-in person once, as Me', () => {
    open();
    fireEvent.click(button());
    const owners = within(screen.getByRole('group', { name: 'Owner' }));
    expect(owners.getAllByRole('checkbox').map((c) => c.closest('label')?.textContent)).toEqual([
      'Me1 task',
      'Aisha N.1 task',
    ]);
  });

  it('F hides and shows the chips, M toggles Mine, and neither fires while typing', () => {
    open('?critical=1');
    fireEvent.keyDown(document.body, { key: 'm' });
    expect(url()).toBe('?critical=1&owner=me');
    fireEvent.keyDown(document.body, { key: 'f' });
    expect(screen.queryByTestId('filter-chips')).toBeNull();
    fireEvent.keyDown(document.body, { key: 'f' });
    expect(screen.getByTestId('filter-chips')).toBeInTheDocument();
    fireEvent.click(button());
    const box = screen.getByRole('searchbox', { name: 'Search tasks' });
    fireEvent.keyDown(box, { key: 'm' });
    expect(url()).toBe('?critical=1&owner=me');
  });

  it('F and M yield to an open modal, not to a closed one that stays mounted', () => {
    open('?critical=1');
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    document.body.append(modal);
    try {
      fireEvent.keyDown(document.body, { key: 'm' });
      expect(url()).toBe('?critical=1');
      modal.setAttribute('aria-hidden', 'true');
      fireEvent.keyDown(document.body, { key: 'm' });
      expect(url()).toBe('?critical=1&owner=me');
    } finally {
      modal.remove();
    }
  });

  it('writes the search after a pause', async () => {
    open();
    fireEvent.click(button());
    const box = screen.getByRole('searchbox', { name: 'Search tasks' });
    expect(box).toHaveFocus();
    fireEvent.change(box, { target: { value: 'steel' } });
    expect(url()).toBe('');
    await waitFor(() => expect(url()).toBe('?q=steel'));
  });

  it('Escape closes the panel and returns focus to the button', () => {
    open();
    fireEvent.click(button());
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search tasks' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button()).toHaveFocus();
  });

  it('Clear all keeps other parameters, announces, and offers a 10-second Undo', () => {
    open('?owner=me&critical=1&task=t9');
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(url()).toBe('?task=t9');
    expect(button()).toHaveFocus();
    expect(screen.getByText('Filters cleared. 3 tasks.')).toBeInTheDocument();
    const [message, action, opts] = h.action.mock.calls[0] as [
      string,
      { label: string; onClick: () => void },
      unknown,
    ];
    expect([message, action.label, opts]).toEqual([
      '2 filters cleared.',
      'Undo',
      { durationMs: 10_000 },
    ]);
    act(() => action.onClick());
    expect(Object.fromEntries(new URLSearchParams(url() ?? ''))).toEqual({
      owner: 'me',
      critical: '1',
      task: 't9',
    });
  });

  it('Undo puts back the filters and leaves what changed since', () => {
    open('?owner=me&critical=1&task=t9');
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sort by name' }));
    const [, action] = h.action.mock.calls[0] as [string, { onClick: () => void }];
    act(() => action.onClick());
    const restored = new URLSearchParams(url() ?? '');
    expect(Object.fromEntries(restored)).toEqual({ owner: 'me', critical: '1', sort: 'name' });
  });

  it('shows a filter the view cannot apply as a dashed chip, counts it, and does not send it', () => {
    open('?status=BACKLOG&critical=1', SCHEDULE_FILTERS);
    const remove = screen.getByRole('button', {
      name: 'Remove Status: Backlog, not applied on Schedule filter',
    });
    expect(remove.closest('li')).toHaveAttribute('data-inactive', 'true');
    expect(button()).toHaveAccessibleName('Filter, 2 active');
    expect(h.asked.at(-1)).toEqual({ critical: '1' });
  });

  it('gives the reason on a sprint-scoped Board', () => {
    open('?status=BACKLOG', boardFilters(true));
    expect(
      screen.getByText('Status: Backlog, not applied on Board, not in a sprint'),
    ).toBeInTheDocument();
  });

  it('drops what a link got wrong and says so once', () => {
    open('?status=BOGUS&due=soon&critical=1');
    expect(url()).toBe('?critical=1');
    expect(h.info.mock.calls).toEqual([["2 filters in the link weren't understood"]]);
  });

  it('turns an owner name from an old link into an id', () => {
    open('?owner=Aisha%20N.');
    expect(url()).toBe(`?owner=${AISHA}`);
    expect(h.info).not.toHaveBeenCalled();
  });

  it('waits for the roster before judging an owner name, then drops an unknown one', () => {
    h.pool = undefined;
    const { unmount } = open('?owner=Nobody');
    expect(screen.getByTestId('filter-result-skeleton')).toBeInTheDocument();
    expect(h.info).not.toHaveBeenCalled();
    unmount();
    h.pool = [];
    open('?owner=Nobody');
    expect(url()).toBe('');
    expect(h.info.mock.calls).toEqual([["1 filter in the link wasn't understood"]]);
  });

  it('keeps an id it cannot name, removable, as an unknown user', () => {
    open(`?owner=${GONE}`);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Owner: unknown user filter' }));
    expect(url()).toBe('');
  });

  it('says a failed filter is not applied, and retries', () => {
    const retry = vi.fn();
    h.forced = { status: 'error', ids: null, retry };
    open('?critical=1');
    expect(screen.getByRole('alert')).toHaveTextContent('Filter not applied, showing all');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalled();
  });

  it('phone: opens a sheet whose main button names the result', async () => {
    h.phone = true;
    open('?critical=1', SCHEDULE_FILTERS);
    expect(screen.getByTestId('filter-result')).toHaveTextContent('1 of 3 match · others dimmed');
    fireEvent.click(button());
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 task' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Show 1 task' })).toBeNull());
  });
});

describe('FilterBar search typed just before closing', () => {
  beforeEach(() => {
    h.pool = [];
    h.forced = null;
    h.phone = false;
  });
  const type = (value: string) =>
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tasks' }), {
      target: { value },
    });

  it('keeps it when Escape closes the panel inside the debounce', () => {
    open();
    fireEvent.click(button());
    type('slab');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(url()).toBe('?q=slab');
  });

  it('drops it when Clear all closes the panel', () => {
    open('?critical=1');
    fireEvent.click(button());
    type('slab');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear all' }));
    expect(url()).toBe('');
  });
});
