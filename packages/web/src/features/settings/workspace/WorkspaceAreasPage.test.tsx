import { act, fireEvent, render, screen } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceAreasPage } from './WorkspaceAreasPage';

const mutateAsync = vi.fn();
vi.mock('../hooks/useWorkspaceSettings', () => ({
  useWorkspaceSettings: () => ({ data: { name: 'Acme', capabilities: [] } }),
}));
vi.mock('../hooks/useUpdateWorkspaceSettings', () => ({
  useUpdateWorkspaceSettings: () => ({ mutateAsync, isPending: false }),
}));

const refusal = () => {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('bad', '400', config, null, {
    status: 400,
    statusText: 'Bad Request',
    headers: {},
    config,
    data: { code: 'confirm_required', active_sprint_count: 2 },
  });
};

describe('WorkspaceAreasPage', () => {
  beforeEach(() => {
    mutateAsync.mockReset();
  });

  it('saves one area per switch', async () => {
    mutateAsync.mockResolvedValue({});
    render(<WorkspaceAreasPage />);
    await act(async () => {
      await Promise.resolve();
      fireEvent.click(screen.getByRole('switch', { name: 'Time & cost area' }));
      await Promise.resolve();
    });
    expect(mutateAsync).toHaveBeenCalledWith({ timeCostEnabled: false });
  });

  it('asks for the workspace name before turning Agile off mid-sprint', async () => {
    mutateAsync.mockRejectedValueOnce(refusal()).mockResolvedValue({});
    render(<WorkspaceAreasPage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Agile area' }));
    const input = await screen.findByLabelText(/2 sprints are active/);
    const confirm = screen.getByRole('button', { name: 'Turn Agile off' });
    expect(confirm).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Acme' } });
    await act(async () => {
      await Promise.resolve();
      fireEvent.click(confirm);
      await Promise.resolve();
    });
    expect(mutateAsync).toHaveBeenLastCalledWith({ agileEnabled: false, confirmText: 'Acme' });
  });

  it.each(['Cancel', 'Turn Agile off'])(
    'returns focus to the Agile switch after %s',
    async (action) => {
      mutateAsync.mockRejectedValueOnce(refusal()).mockResolvedValue({});
      render(<WorkspaceAreasPage />);
      const agile = screen.getByRole('switch', { name: 'Agile area' });
      fireEvent.click(agile);
      const input = await screen.findByRole('textbox');
      fireEvent.change(input, { target: { value: 'Acme' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: action }));
        await Promise.resolve();
      });
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(agile).toHaveFocus();
    },
  );

  it('says so when a change fails for another reason', async () => {
    mutateAsync.mockImplementation(() => Promise.reject(new Error('offline')));
    render(<WorkspaceAreasPage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Resources area' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("couldn't be saved");
  });
});

describe('WorkspaceAreasPage counts echo', () => {
  beforeEach(() => {
    mutateAsync.mockReset();
  });

  it('echoes the counts stamp and names who was notified', async () => {
    const config = { headers: new AxiosHeaders() };
    mutateAsync
      .mockRejectedValueOnce(
        new AxiosError('bad', '400', config, null, {
          status: 400,
          statusText: 'Bad Request',
          headers: {},
          config,
          data: {
            code: 'counts_required',
            counts_as_of: 'stamp-1',
            counts: { agile: { sprints: 3, backlog_items: 0 } },
          },
        }),
      )
      .mockResolvedValue({ notified: [{ name: 'Pat', roles: ['product_owner'] }] });
    render(<WorkspaceAreasPage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Agile area' }));
    expect(await screen.findByText(/sprints: 3/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Turn Agile off' }));
      await Promise.resolve();
    });
    expect(mutateAsync).toHaveBeenLastCalledWith({ agileEnabled: false, countsAsOf: 'stamp-1' });
    expect(screen.getByRole('status')).toHaveTextContent('Pat (Product Owner)');
  });
});
