import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Task } from '@/types';
import { useUpdateTask } from '@/hooks/useTaskMutations';
import { useSyncStatus, useRetrySync } from '@/hooks/useSyncStatus';
import { FieldWriteStatus } from '@/components/FieldWrite';
import { useFieldWriteStore } from '@/stores/fieldWriteStore';
import { IDLE_COMMIT_MS, useTaskField } from './useTaskField';

/** One PATCH the test answers by hand. */
interface Sent {
  url: string;
  data: Record<string, unknown>;
  headers: Record<string, string>;
  resolve: (data?: object) => void;
  reject: (status: number | null, data?: object) => void;
}
const sent = vi.hoisted((): Sent[] => []);

vi.mock('@/api/client', () => ({
  apiClient: {
    patch: (
      url: string,
      data: Record<string, unknown>,
      config?: { headers: Record<string, string> },
    ) =>
      new Promise((resolve, reject) => {
        sent.push({
          url,
          data,
          headers: config?.headers ?? {},
          resolve: (body = {}) => resolve({ data: body }),
          reject: (status, body) =>
            reject(
              Object.assign(new Error('refused'), {
                isAxiosError: true,
                response: status === null ? undefined : { status, data: body },
              }),
            ),
        });
      }),
  },
}));

const base = { id: 't1', name: 'Pour slab', notes: 'Old', serverVersion: 4 } as Task;
let client: QueryClient;

function Harness({ task, idleMs }: { task: Task; idleMs?: number }) {
  const { mutate } = useUpdateTask();
  const field = useTaskField({
    task,
    projectId: 'p1',
    field: 'notes',
    label: 'Description',
    serverValue: task.notes ?? '',
    toPatch: (v) => ({ notes: v }),
    mutate,
    idleMs,
  });
  return (
    <>
      <input
        id="notes"
        aria-label="notes"
        value={field.value}
        onChange={(e) => field.onChange(e.target.value)}
        onBlur={field.commit}
      />
      <FieldWriteStatus write={field.write} inputId="notes" />
    </>
  );
}

function Count() {
  const { status, pendingWrites } = useSyncStatus();
  const retry = useRetrySync();
  return (
    <>
      <output>{`${status.kind}:${pendingWrites.filter((w) => w.state === 'failed').length}`}</output>
      <button type="button" onClick={() => void retry()}>
        retry all
      </button>
    </>
  );
}

const ui = (task: Task | null, idleMs?: number) => (
  <QueryClientProvider client={client}>
    {task && <Harness task={task} idleMs={idleMs} />}
    <Count />
  </QueryClientProvider>
);

const input = () => screen.getByLabelText('notes');
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const settle = async (fn: () => void) => {
  await act(async () => {
    fn();
    await Promise.resolve();
  });
};
const cached = () => client.getQueryData<Task[]>(['tasks', 'p1'])?.[0];

beforeEach(() => {
  sent.length = 0;
  client = new QueryClient();
  client.setQueryData(['tasks', 'p1'], [base]);
  useFieldWriteStore.getState().reset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  onlineManager.setOnline(true);
});

describe('useTaskField through useUpdateTask', () => {
  it('sends one PATCH on blur with the base version and an Idempotency-Key', async () => {
    render(ui(base));
    type('New');
    fireEvent.blur(input());
    fireEvent.blur(input());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].url).toBe('/tasks/t1/');
    expect(sent[0].data).toEqual({ notes: 'New' });
    expect(sent[0].headers['X-Base-Version']).toBe('4');
    expect(sent[0].headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('commits when the surface closes mid-edit, and closing does not cancel the write', async () => {
    const { rerender } = render(ui(base));
    type('Half a sent');
    rerender(ui(null));
    await waitFor(() => expect(sent).toHaveLength(1));
    await settle(() => sent[0].reject(403, { detail: 'You cannot edit this task.' }));
    // Nobody is showing the field any more, and the refusal is still counted.
    await waitFor(() => expect(screen.getByText('error:1')).toBeInTheDocument());
    rerender(ui(base));
    expect(input()).toHaveValue('Half a sent');
    expect(screen.getByText('Not saved. You cannot edit this task.')).toBeInTheDocument();
  });

  it('commits long text after the idle time, and leaving it then sends nothing more', async () => {
    vi.useFakeTimers();
    render(ui(base, IDLE_COMMIT_MS));
    type('Draft');
    await act(() => vi.advanceTimersByTimeAsync(IDLE_COMMIT_MS - 1));
    expect(sent).toHaveLength(0);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(sent).toHaveLength(1);
    fireEvent.blur(input());
    await act(() => vi.advanceTimersByTimeAsync(IDLE_COMMIT_MS));
    expect(sent).toHaveLength(1);
  });

  it('shows a refused idle save while the user is still in the field', async () => {
    vi.useFakeTimers();
    render(ui(base, IDLE_COMMIT_MS));
    type('Draft');
    await act(() => vi.advanceTimersByTimeAsync(IDLE_COMMIT_MS));
    await settle(() => sent[0].reject(400, { notes: ['Too long.'] }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole('alert')).toHaveTextContent('Too long.');
    type('Draft2');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('holds a second value until the first lands, then sends it on the version that returned', async () => {
    render(ui(base));
    type('One');
    fireEvent.blur(input());
    await waitFor(() => expect(sent).toHaveLength(1));
    type('Two');
    fireEvent.blur(input());
    expect(input()).toHaveValue('Two');
    await settle(() => undefined);
    expect(sent).toHaveLength(1);
    await settle(() => sent[0].resolve({ server_version: 9 }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].data).toEqual({ notes: 'Two' });
    expect(sent[1].headers['X-Base-Version']).toBe('9');
  });

  it('keeps the refused value, rolls back only its own field, and Revert restores the server value', async () => {
    render(ui(base));
    type('New');
    fireEvent.blur(input());
    await waitFor(() => expect(sent).toHaveLength(1));
    // A neighboring field lands while this one is in flight.
    act(() => {
      client.setQueryData(['tasks', 'p1'], [{ ...base, notes: 'New', name: 'Renamed' }]);
    });
    await settle(() => sent[0].reject(400, { notes: ['Too long.'] }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Too long.'));
    expect(input()).toHaveValue('New');
    expect(cached()).toMatchObject({ notes: 'Old', name: 'Renamed' });
    // Typing retires the refusal on screen, not the count: the change is still not saved.
    type('Newer');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('error:1')).toBeInTheDocument();
    type('New');
    fireEvent.blur(input());
    await waitFor(() => expect(sent).toHaveLength(2));
    await settle(() => sent[1].reject(400, { notes: ['Too long.'] }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Revert Description of Pour slab' }));
    expect(input()).toHaveValue('Old');
    expect(input()).toHaveFocus();
    expect(screen.getByText('synced:0')).toBeInTheDocument();
  });

  it('Retry all sends a refused 4xx again, and a save clears the count', async () => {
    render(ui(base));
    type('New');
    fireEvent.blur(input());
    await waitFor(() => expect(sent).toHaveLength(1));
    await settle(() => sent[0].reject(400, { detail: 'No.' }));
    await waitFor(() => expect(screen.getByText('error:1')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'retry all' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    await settle(() => sent[1].resolve());
    await waitFor(() => expect(screen.getByText('saved')).toBeInTheDocument());
    expect(screen.getByText('synced:0')).toBeInTheDocument();
  });

  it('retries a conflict on the version that won, never the stale one', async () => {
    render(ui(base));
    type('Mine');
    fireEvent.blur(input());
    await waitFor(() => expect(sent).toHaveLength(1));
    await settle(() =>
      sent[0].reject(409, {
        code: 'sync_conflict',
        detail: 'Someone else changed this.',
        server_version: 12,
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Retry Description of Pour slab' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].headers['X-Base-Version']).toBe('12');
  });

  it('declares the version the edit started from when the stored value moved underneath it', async () => {
    const { rerender } = render(ui(base));
    type('Mine');
    rerender(ui({ ...base, notes: 'Theirs', serverVersion: 6 }));
    expect(input()).toHaveValue('Mine');
    fireEvent.blur(input());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].headers['X-Base-Version']).toBe('4');
  });

  it('shows a value that arrives late, and leaving the untouched field never writes', async () => {
    const { rerender } = render(ui({ ...base, notes: '' }));
    rerender(ui({ ...base, notes: 'Arrived' }));
    expect(input()).toHaveValue('Arrived');
    fireEvent.blur(input());
    await settle(() => undefined);
    expect(sent).toHaveLength(0);
  });

  it('offline: waits, is not a failure, and sends the same attempt once reconnected', async () => {
    render(ui(base));
    type('New');
    fireEvent.blur(input());
    await waitFor(() => expect(sent).toHaveLength(1));
    act(() => onlineManager.setOnline(false));
    // The connection dropped mid-request: no answer from the server.
    await settle(() => sent[0].reject(null));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(useFieldWriteStore.getState().writes['t1:notes'].status).toBe('pending');
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(sent).toHaveLength(2), { timeout: 3000 });
    expect(sent[1].headers['Idempotency-Key']).toBe(sent[0].headers['Idempotency-Key']);
    await settle(() => sent[1].reject(400, { detail: 'No.' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. No.');
  });

  it('says "saving…" only once a save has taken 300 ms', async () => {
    vi.useFakeTimers();
    render(ui(base));
    type('New');
    fireEvent.blur(input());
    await act(() => vi.advanceTimersByTimeAsync(299));
    expect(screen.queryByText(/saving/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText(/saving…/)).toBeInTheDocument();
  });
});
