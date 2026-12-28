import { useState } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PinnedItem } from '@/api/types';
import { usePinned } from '@/hooks/usePins';
import { renderWithRouter } from '@/test/utils';
import { PinnedSection } from './PinnedSection';
import { workRows } from './workModel';

const getMock = vi.fn();
const postMock = vi.fn();
const toastInfo = vi.fn();
const toastError = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...a: unknown[]) => getMock(...a) as Promise<unknown>,
    post: (...a: unknown[]) => postMock(...a) as Promise<unknown>,
  },
}));
vi.mock('@/components/Toast', () => ({
  toast: {
    info: (...a: unknown[]) => void toastInfo(...a),
    error: (...a: unknown[]) => void toastError(...a),
  },
}));

const pin = (id: string, name: string, kind: PinnedItem['kind'] = 'project'): PinnedItem => ({
  kind,
  id,
  name,
  code: null,
  program_id: null,
  program_name: null,
  pinned_at: '2026-01-01T00:00:00Z',
  position: null,
});

/** The real pins cache behind the section, so a move goes through the optimistic path. */
function Harness({ searching = false }: { searching?: boolean }) {
  const { data } = usePinned();
  const [arranging, setArranging] = useState(false);
  const { pinned } = workRows({ q: '', pins: data ?? [], programs: [], projects: [] });
  return (
    <PinnedSection
      rows={pinned}
      searching={searching}
      arranging={arranging}
      onArrangingChange={setArranging}
    />
  );
}

const names = () =>
  within(screen.getByRole('list'))
    .getAllByRole('listitem')
    .map((li) => li.textContent);

async function arrange() {
  renderWithRouter(<Harness />);
  await userEvent.click(await screen.findByRole('button', { name: 'Arrange pins' }));
}

describe('PinnedSection', () => {
  let server: PinnedItem[];
  beforeEach(() => {
    vi.clearAllMocks();
    postMock.mockReset();
    server = [pin('g', 'Atlas program', 'program'), pin('b', 'Beacon'), pin('c', 'Cobalt')];
    getMock.mockImplementation(() => Promise.resolve({ data: server }));
    postMock.mockImplementation((_url: string, body: { id: string; before_id?: string }) => {
      const moved = server.find((p) => p.id === body.id)!;
      const rest = server.filter((p) => p !== moved);
      const at = body.before_id
        ? rest.findIndex((p) => p.id === body.before_id)
        : rest.findIndex((p) => p.id === (body as { after_id?: string }).after_id) + 1;
      server = [...rest.slice(0, at), moved, ...rest.slice(at)];
      return Promise.resolve({ data: server });
    });
  });

  it('links each pin, in the server order, until arranging starts', async () => {
    renderWithRouter(<Harness />);
    expect(await screen.findByRole('link', { name: 'Atlas program' })).toBeInTheDocument();
    expect(names()).toEqual(['Atlas program', 'Beacon', 'Cobalt']);
    expect(screen.queryByRole('button', { name: /^Move/ })).toBeNull();
  });

  it('moves a project above a program by keyboard, keeps focus and announces each step', async () => {
    const user = userEvent.setup();
    await arrange();
    const up = () => screen.getByRole('button', { name: 'Move Cobalt up' });
    up().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(names()).toEqual(['Atlas program', 'Cobalt', 'Beacon']));
    expect(screen.getByRole('status')).toHaveTextContent('Cobalt moved to position 2 of 3.');
    expect(up()).toHaveFocus();
    await user.keyboard(' ');
    await waitFor(() => expect(names()).toEqual(['Cobalt', 'Atlas program', 'Beacon']));
    expect(screen.getByRole('status')).toHaveTextContent('Cobalt moved to position 1 of 3.');
    expect(up()).toHaveFocus();
    expect(postMock).toHaveBeenNthCalledWith(1, '/me/pinned/reorder/', { id: 'c', before_id: 'b' });
    expect(postMock).toHaveBeenNthCalledWith(2, '/me/pinned/reorder/', { id: 'c', before_id: 'g' });
  });

  // Two presses inside one `act`, so no render happens between them.
  const pressTwice = (first: string, second: string) =>
    act(() => {
      screen.getByRole('button', { name: first }).click();
      screen.getByRole('button', { name: second }).click();
    });

  it('counts two quick presses as two moves', async () => {
    await arrange();
    pressTwice('Move Cobalt up', 'Move Cobalt up');
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    expect(postMock).toHaveBeenNthCalledWith(1, '/me/pinned/reorder/', { id: 'c', before_id: 'b' });
    expect(postMock).toHaveBeenNthCalledWith(2, '/me/pinned/reorder/', { id: 'c', before_id: 'g' });
    await waitFor(() => expect(names()).toEqual(['Cobalt', 'Atlas program', 'Beacon']));
    expect(screen.getByRole('status')).toHaveTextContent('Cobalt moved to position 1 of 3.');
  });

  it('takes a quick up then down back to where it started', async () => {
    await arrange();
    pressTwice('Move Beacon up', 'Move Beacon down');
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    expect(postMock).toHaveBeenNthCalledWith(1, '/me/pinned/reorder/', { id: 'b', before_id: 'g' });
    expect(postMock).toHaveBeenNthCalledWith(2, '/me/pinned/reorder/', { id: 'b', after_id: 'g' });
    await waitFor(() => expect(names()).toEqual(['Atlas program', 'Beacon', 'Cobalt']));
    expect(screen.getByRole('status')).toHaveTextContent('Beacon moved to position 2 of 3.');
  });

  it('withdraws "moved" when the first of two queued moves fails', async () => {
    let refuse!: (e: Error) => void;
    postMock
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (refuse = reject)))
      .mockImplementationOnce(() => new Promise(() => {}));
    await arrange();
    pressTwice('Move Cobalt up', 'Move Cobalt up');
    expect(screen.getByRole('status')).toHaveTextContent('Cobalt moved to position 1 of 3.');
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    act(() => refuse(new Error('boom')));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    // The second move still waits, so the first one's snapshot is not put back over it.
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
  });

  it('at the end the button stays focusable, says so and sends nothing', async () => {
    const user = userEvent.setup();
    await arrange();
    const down = screen.getByRole('button', { name: 'Move Cobalt down' });
    expect(down).toHaveAttribute('aria-disabled', 'true');
    down.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('status')).toHaveTextContent('Cobalt is already last.');
    expect(down).toHaveFocus();
    expect(postMock).not.toHaveBeenCalled();
  });

  it('withdraws the announcement and restores the order when the move fails', async () => {
    postMock.mockRejectedValue(new Error('boom'));
    await arrange();
    fireEvent.click(screen.getByRole('button', { name: 'Move Beacon down' }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(names()).toEqual(['Atlas program', 'Beacon', 'Cobalt']);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('offline: explains and does not move', async () => {
    await arrange();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Move Beacon down' }));
    expect(toastInfo).toHaveBeenCalled();
    expect(postMock).not.toHaveBeenCalled();
    expect(names()).toEqual(['Atlas program', 'Beacon', 'Cobalt']);
    online.mockRestore();
  });

  it('offers no arranging for one pin or while searching', async () => {
    const { unmount } = renderWithRouter(<Harness searching />);
    await screen.findByRole('link', { name: 'Beacon' });
    expect(screen.queryByRole('button', { name: 'Arrange pins' })).toBeNull();
    unmount();
    server = [pin('b', 'Beacon')];
    renderWithRouter(<Harness />);
    await screen.findByRole('link', { name: 'Beacon' });
    expect(screen.queryByRole('button', { name: 'Arrange pins' })).toBeNull();
  });
});
