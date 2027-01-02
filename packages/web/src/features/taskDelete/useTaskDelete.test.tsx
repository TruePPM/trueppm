import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pressOffline } from '@/test/pressOffline';
import { ToastHost } from '@/components/Toast';
import { useToastStore } from '@/components/Toast/toastStore';
import type { Task } from '@/types';
import { useDeleteSession } from './deleteSession';
import { announceForecast } from './forecastSignal';
import { makeReceipt } from './testReceipt';
import { useDeleteUndoKey, useTaskDelete } from './useTaskDelete';

const api = vi.hoisted(() => ({ delete: vi.fn(), post: vi.fn(), get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

const NOW = '2026-12-27T10:00:00Z';
const refusal = (status: number, data: unknown) =>
  Object.assign(new Error('refused'), { isAxiosError: true, response: { status, data } });
const row = (id: string, parentId: string | null = null) => ({ id, name: id, parentId }) as Task;

function setup(rows: Task[] = [row('t1'), row('kid', 't1'), row('t2')]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['tasks', 'p'], rows);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<ToastHost />);
  const hook = renderHook(
    () => {
      const api = useTaskDelete('p');
      useDeleteUndoKey('p', api.undo);
      return api;
    },
    { wrapper },
  );
  const cached = () => client.getQueryData<Task[]>(['tasks', 'p'])?.map((t) => t.id);
  return { ...hook, cached, client };
}

beforeEach(() => {
  vi.clearAllMocks();
  useToastStore.getState().clear();
  useDeleteSession.setState({ deletes: [], trashProjectId: null });
  api.delete.mockResolvedValue({ data: makeReceipt([{ name: 'Lift' }]), headers: { date: NOW } });
  api.post.mockResolvedValue({ data: { restored: ['t1'] }, headers: {} });
});
afterEach(() => vi.useRealTimers());

describe('useTaskDelete', () => {
  it('takes the row and its subtree off the list before the server answers', async () => {
    api.delete.mockReturnValue(new Promise(() => {}));
    const { result, cached } = setup();
    act(() => result.current.deleteTasks([row('t1')]));
    await waitFor(() => expect(cached()).toEqual(['t2']));
  });

  it.each([
    ['first delete first', [0, 1]],
    ['second delete first', [1, 0]],
  ])('puts two refused deletes back in list order, %s', async (_name, order) => {
    const refuse: (() => void)[] = [];
    api.delete.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refuse.push(() => reject(refusal(403, { detail: 'No.' })));
        }),
    );
    // Neighbors: the second delete's own snapshot never held the first one's row.
    const { result, cached } = setup([row('a'), row('b'), row('c'), row('d')]);
    act(() => result.current.deleteTasks([row('b')]));
    await waitFor(() => expect(refuse).toHaveLength(1));
    act(() => result.current.deleteTasks([row('c')]));
    await waitFor(() => expect(refuse).toHaveLength(2));
    expect(cached()).toEqual(['a', 'd']);
    for (const i of order) {
      await act(async () => {
        refuse[i]();
        await Promise.resolve();
      });
    }
    await waitFor(() => expect(cached()).toEqual(['a', 'b', 'c', 'd']));
  });

  it('sends one task to DELETE and several to one bulk call', async () => {
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1')]));
    await screen.findByText('Deleted “Lift”.');
    expect(api.delete).toHaveBeenCalledWith('/tasks/t1/');

    api.post.mockResolvedValue({
      data: {
        rejected: [],
        delete_receipt: makeReceipt([{ name: 'A' }, { name: 'B' }], { undo_token: 'tok-2' }),
      },
      headers: { date: NOW },
    });
    act(() => result.current.deleteTasks([row('t1'), row('t2')]));
    await screen.findByText('Deleted 2 tasks as one change.');
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/projects/p/tasks/bulk/', {
      operations: [
        { op: 'delete', id: 't1' },
        { op: 'delete', id: 't2' },
      ],
    });
    expect(screen.getByRole('button', { name: 'In Trash' })).toHaveAttribute(
      'title',
      'Kept 90 days, then purged',
    );
  });

  it('undoes with the token the server signed', async () => {
    const onUndone = vi.fn();
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1')], { onUndone }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await screen.findByText('Restored “Lift”.');
    expect(api.post).toHaveBeenCalledWith('/tasks/restore/', { undo_token: 'tok-1' });
    expect(onUndone).toHaveBeenCalledTimes(1);
  });

  it('refuses its Undo offline and offers it again on reconnect (#5618)', async () => {
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1')]));
    const undo = await screen.findByRole('button', { name: 'Undo' });
    vi.mocked(api.post).mockClear();
    await pressOffline(() => fireEvent.click(undo));
    expect(api.post).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/tasks/restore/', { undo_token: 'tok-1' }),
    );
  });

  it('brings back Trash, not a spent Undo, when the window closed offline (#5618)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1')]));
    const undo = await screen.findByRole('button', { name: 'Undo' });
    await act(async () => {
      vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValueOnce(false);
      fireEvent.click(undo);
      await Promise.resolve();
    });
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(await screen.findByRole('button', { name: 'In Trash' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('refreshes the sprint totals on delete and on undo', async () => {
    const { result, client } = setup();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    act(() => result.current.deleteTasks([row('t1')]));
    await screen.findByText('Deleted “Lift”.');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['sprints', 'p'] });
    invalidate.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await screen.findByText('Restored “Lift”.');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['sprints', 'p'] });
  });

  it('undoes the newest delete on Ctrl+Z, once, and not while typing', async () => {
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1')]));
    await screen.findByText('Deleted “Lift”.');

    const input = document.body.appendChild(document.createElement('input'));
    fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
    expect(api.post).not.toHaveBeenCalled();
    input.remove();

    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await screen.findByText('Restored “Lift”.');
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('takes the Undo button down when Ctrl+Z undid the delete', async () => {
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1')]));
    await screen.findByRole('button', { name: 'Undo' });
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true });
    await screen.findByText('Restored “Lift”.');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('says the forecast is updating until the recalculation lands', async () => {
    const { result } = setup();
    act(() => announceForecast('p', '2026-12-28'));
    act(() => result.current.deleteTasks([row('t1')]));
    expect(await screen.findByTestId('toast-detail')).toHaveTextContent('Forecast updating…');
    act(() => announceForecast('other', '2026-12-01'));
    expect(screen.getByTestId('toast-detail')).toHaveTextContent('Forecast updating…');
    act(() => announceForecast('p', '2026-12-21'));
    expect(screen.getByTestId('toast-detail')).toHaveTextContent(/Finish moved .*28.* → .*21/);
  });

  it('puts the row back and offers Retry when the server did not answer', async () => {
    api.delete.mockRejectedValueOnce(refusal(503, {}));
    const { result, cached } = setup();
    act(() => result.current.deleteTasks([{ id: 't1', name: 'Lift' }]));
    await screen.findByText('Couldn’t delete “Lift”. It’s back in place.');
    expect(cached()).toEqual(['t1', 'kid', 't2']);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText(/^Deleted “Lift”/);
    expect(api.delete).toHaveBeenCalledTimes(2);
  });

  it('gives the server’s reason, and no Retry, when it refused', async () => {
    api.delete.mockRejectedValue(refusal(400, { detail: 'It drives a phase.', code: 'x' }));
    const { result } = setup();
    act(() => result.current.deleteTasks([{ id: 't1', name: 'Lift' }]));
    await screen.findByText(/back in place\. It drives a phase\./);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('sends a refused undo to Trash with the reason', async () => {
    api.post.mockRejectedValue(
      refusal(409, { detail: 'Position 2 is now held by "New".', code: 'wbs_path_occupied' }),
    );
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1')]));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await screen.findByText('Position 2 is now held by "New".');
    fireEvent.click(screen.getByRole('button', { name: 'Open Trash' }));
    expect(useDeleteSession.getState().trashProjectId).toBe('p');
  });

  it('turns Undo into In Trash when the token expires under a held toast', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The local clock is a day off; only the server's two times are compared.
    vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1')]));
    const pill = (await screen.findByText('Deleted “Lift”.')).closest(
      '[data-testid="toast-pill"]',
    )!;
    fireEvent.mouseEnter(pill);
    act(() => void vi.advanceTimersByTime(55_000));
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(6_000));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(screen.getByRole('button', { name: 'In Trash' })).toBeInTheDocument();
  });

  it('reports the rows a batch kept', async () => {
    api.post.mockResolvedValue({
      data: {
        rejected: [{ index: 1, id: 't2', code: 'forbidden', message: 'Not yours.' }],
        delete_receipt: makeReceipt([{ name: 'A' }]),
      },
      headers: { date: NOW },
    });
    const onRefused = vi.fn();
    const { result } = setup();
    act(() => result.current.deleteTasks([row('t1'), row('t2')], { onRefused }));
    await screen.findByText('Not yours.');
    expect(screen.getByText('Deleted “A”.')).toBeInTheDocument();
    expect(onRefused).toHaveBeenCalledWith(['t2']);
  });
});
