import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { flushSync } from 'react-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SeedBanner } from '@/features/schedule/SeedBanner';
import { isActUndoClaimed } from '@/hooks/useGlobalShortcut';
import { ROLE_ADMIN } from '@/lib/roles';
import { useDeleteSession } from './deleteSession';
import { makeReceipt } from './testReceipt';
import { useClaimUndoForDeletes, useDeleteUndoKey, useTaskDelete } from './useTaskDelete';

/**
 * ⌘Z with the real template banner and the real delete key on one page. Each is right
 * on its own; only the pair can undo a whole template when one card was meant.
 */
const api = vi.hoisted(() => ({ delete: vi.fn(), post: vi.fn(), get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

const RESTORE = '/tasks/restore/';
const posted = () => api.post.mock.calls.map(([url]) => url as string);
const templateUndos = () => posted().filter((url) => url.includes('/template-applications/'));

function Banner() {
  return (
    <SeedBanner
      projectId="p"
      applicationId="app-1"
      tasks={[]}
      currentRole={ROLE_ADMIN}
      onDismiss={vi.fn()}
    />
  );
}

function DeleteKey() {
  const { deleteTasks, undo } = useTaskDelete('p');
  useDeleteUndoKey('p', undo);
  return <button onClick={() => deleteTasks([{ id: 't1', name: 'Lift' }])}>Delete</button>;
}

/** A page with the banner whose own undo is not this key: the Schedule, the v1 board. */
function ClaimOnly() {
  useClaimUndoForDeletes('p');
  return null;
}

/** Mounts in the order given, so their window listeners are attached in that order. */
async function mount(order: ('banner' | 'key' | 'claim')[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const parts = { banner: Banner, key: DeleteKey, claim: ClaimOnly };
  for (const name of order) {
    const Part = parts[name];
    render(
      <QueryClientProvider client={client}>
        <Part />
      </QueryClientProvider>,
    );
    if (name === 'banner') await screen.findByTestId('seed-banner');
    // A browser empties the microtask queue between two listeners of one keypress, and
    // React renders there. jsdom does not, so this listener does it.
    const settle = () => flushSync(() => {});
    window.addEventListener('keydown', settle);
    cleanups.push(() => window.removeEventListener('keydown', settle));
  }
}
const cleanups: (() => void)[] = [];

const press = (init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, ...init });
const settled = () => act(async () => new Promise((done) => setTimeout(done, 5)));

beforeEach(() => {
  vi.clearAllMocks();
  for (const undo of cleanups.splice(0)) undo();
  useDeleteSession.setState({ deletes: [], trashProjectId: null });
  api.get.mockImplementation((url: string) =>
    Promise.resolve({
      data: url.includes('/template-applications/')
        ? { id: 'app-1', status: 'success', template_name: 'Scrum', result_summary: {} }
        : {},
    }),
  );
  api.post.mockResolvedValue({ data: { restored: ['t1'], undo: { deleted: 1, kept: 0 } } });
});

describe('⌘Z with the template banner and the delete key on one page (#5650)', () => {
  it.each([
    ['the delete key listens first', ['key', 'banner'] as const],
    ['the banner listens first', ['banner', 'key'] as const],
  ])('one press restores the delete and keeps the template: %s', async (_, order) => {
    await mount([...order]);
    act(() =>
      useDeleteSession
        .getState()
        .remember({ projectId: 'p', receipt: makeReceipt([{ name: 'Lift' }]) }),
    );
    press();
    await settled();
    expect(posted()).toEqual([RESTORE]);

    // The claim ends with the delete, so the next press is the template's again.
    press();
    await waitFor(() => expect(templateUndos()).toHaveLength(1));
  });

  it('a held key does not go on to undo the template', async () => {
    await mount(['key', 'banner']);
    press({ repeat: true });
    await settled();
    expect(posted()).toEqual([]);
  });

  it('keeps the template while the delete is still being sent', async () => {
    api.delete.mockReturnValue(new Promise(() => {}));
    await mount(['key', 'banner']);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await settled();
    press();
    await settled();
    expect(posted()).toEqual([]);
  });

  it('keeps the template on a page that only claims', async () => {
    await mount(['claim', 'banner']);
    act(() =>
      useDeleteSession
        .getState()
        .remember({ projectId: 'p', receipt: makeReceipt([{ name: 'Lift' }]) }),
    );
    press();
    await settled();
    expect(posted()).toEqual([]);
  });

  it('a delete on another project leaves ⌘Z with the banner', async () => {
    await mount(['key', 'banner']);
    act(() =>
      useDeleteSession
        .getState()
        .remember({ projectId: 'other', receipt: makeReceipt([{ name: 'Lift' }]) }),
    );
    expect(isActUndoClaimed()).toBe(false);
    press();
    await waitFor(() => expect(templateUndos()).toHaveLength(1));
  });
});
