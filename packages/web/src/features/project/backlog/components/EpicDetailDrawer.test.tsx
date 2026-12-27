import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { useFieldWriteStore } from '@/stores/fieldWriteStore';
import { axiosRefusal } from '@/test/axiosError';
import { renderWithProviders } from '@/test/utils';
import type { Task } from '@/types';
import { EpicDetailDrawer } from './EpicDetailDrawer';

// The write goes through the real `useUpdateTask`, so what is asserted is the request.
const api = vi.hoisted(() => ({ patch: vi.fn(), get: vi.fn(), delete: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

function makeEpic(overrides: Partial<Task> = {}): Task {
  return {
    id: 'EP1',
    name: 'Platform Core',
    notes: 'Foundational platform work.',
    // A real 8-hex-digit value, never a pretty fake like 'PROJ-EP1' — that
    // shape is exactly what hid the #2671 raw-hex leak (it already looks like
    // a nice identifier, so a render bug dumping the raw field passed silently).
    shortId: '00000005',
    shortIdDisplay: 'T-5',
    qualifiedId: 'PROJ-T-5',
    taskType: 'epic',
    canEdit: true,
    ...overrides,
  } as unknown as Task;
}

function renderDrawer(epic: Task, onClose = vi.fn()) {
  return renderWithProviders(<EpicDetailDrawer projectId="p1" epic={epic} onClose={onClose} />);
}

/** Type a value and leave the field. */
function fill(label: string, value: string) {
  const el = screen.getByLabelText(label);
  fireEvent.change(el, { target: { value } });
  fireEvent.blur(el);
}

const patched = () => api.patch.mock.calls.map((c) => (c as unknown[])[1]);

beforeEach(() => {
  useFieldWriteStore.setState({ writes: {} });
  api.patch.mockReset().mockResolvedValue({ data: { server_version: 2 } });
});

describe('EpicDetailDrawer', () => {
  it('renders the name and description, and never a Save button', () => {
    renderDrawer(makeEpic());
    expect(screen.getByLabelText('Epic name')).toHaveValue('Platform Core');
    expect(screen.getByLabelText('Epic description')).toHaveValue('Foundational platform work.');
    fireEvent.change(screen.getByLabelText('Epic name'), { target: { value: 'x' } });
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('renders the server-decoded reference in the header, never the raw hex short_id (#2671)', () => {
    renderDrawer(makeEpic());
    expect(screen.getByText('PROJ-T-5')).toBeInTheDocument();
    expect(screen.queryByText('00000005')).not.toBeInTheDocument();
  });

  it('saves each field on its own as the user leaves it', async () => {
    renderDrawer(makeEpic());
    fill('Epic description', 'Now with SSO.');
    fill('Epic name', 'Platform Core & SSO');
    await waitFor(() =>
      expect(patched()).toEqual([{ notes: 'Now with SSO.' }, { name: 'Platform Core & SSO' }]),
    );
  });

  it('sends nothing for a field left unchanged', () => {
    renderDrawer(makeEpic());
    fill('Epic name', 'Platform Core');
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('never sends a blank name, and puts the saved one back', () => {
    renderDrawer(makeEpic());
    const name = screen.getByLabelText('Epic name');
    fireEvent.change(name, { target: { value: '   ' } });
    expect(screen.getByText(/Name can’t be blank/)).toBeInTheDocument();
    fireEvent.blur(name);
    expect(name).toHaveValue('Platform Core');
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('keeps a refused name in the field with the server’s reason', async () => {
    api.patch.mockRejectedValue(axiosRefusal(403, { detail: 'Only the PO can rename an epic.' }));
    renderDrawer(makeEpic());
    fill('Epic name', 'Renamed');
    expect(await screen.findByText(/Only the PO can rename an epic\./)).toBeInTheDocument();
    expect(screen.getByLabelText('Epic name')).toHaveValue('Renamed');
  });

  it('closing with typed text asks nothing and still saves it', async () => {
    const onClose = vi.fn();
    const { unmount } = renderDrawer(makeEpic(), onClose);
    fireEvent.change(screen.getByLabelText('Epic description'), { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close epic detail' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    await waitFor(() => expect(patched()).toEqual([{ notes: 'edited' }]));
  });
});
