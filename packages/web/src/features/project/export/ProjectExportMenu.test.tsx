import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectExportMenu } from './ProjectExportMenu';

const h = vi.hoisted(() => ({
  role: 0 as number | null,
  get: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  save: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: h.role, isLoading: false }),
}));
vi.mock('@/api/client', () => ({ apiClient: { get: (...a: unknown[]) => h.get(...a) } }));
vi.mock('@/lib/saveBlob', () => ({ saveBlob: h.save }));
vi.mock('@/components/Toast', () => ({ toast: { error: h.error } }));

const trigger = () => screen.getByRole('button', { name: /^Export/ });

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 0;
  h.get.mockResolvedValue({ data: new Blob(['%PDF']), headers: {} });
});

describe('ProjectExportMenu', () => {
  it.each([0, 100, 200, 300, 400])('is offered to a member with role %i', (role) => {
    h.role = role;
    render(<ProjectExportMenu projectId="p1" look="chrome" />);
    expect(trigger()).toBeInTheDocument();
  });

  it('is absent for someone with no role on the project', () => {
    h.role = null;
    render(<ProjectExportMenu projectId="p1" look="shell2" />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('downloads the chosen size under the name the server gives', async () => {
    h.get.mockResolvedValue({
      data: new Blob(['%PDF']),
      headers: { 'content-disposition': 'attachment; filename="RIV-status-update-4-a4.pdf"' },
    });
    render(<ProjectExportMenu projectId="p1" look="shell2" />);
    await userEvent.click(trigger());
    await userEvent.click(screen.getByRole('menuitem', { name: 'Project summary (A4)' }));
    expect(h.get).toHaveBeenCalledWith('/projects/p1/summary/pdf/', {
      params: { size: 'a4' },
      responseType: 'blob',
    });
    await waitFor(() =>
      expect(h.save).toHaveBeenCalledWith(expect.any(Blob), 'RIV-status-update-4-a4.pdf'),
    );
    expect(await screen.findByText('Project summary downloaded.')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('is a keyboard menu: focus enters, arrows wrap, Escape returns it', async () => {
    render(<ProjectExportMenu projectId="p1" look="shell2" />);
    trigger().focus();
    await userEvent.keyboard('{Enter}');
    const [letter, a4] = screen.getAllByRole('menuitem');
    expect(letter).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    expect(a4).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(letter).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('starts one export at a time', async () => {
    h.get.mockReturnValue(new Promise(() => undefined));
    render(<ProjectExportMenu projectId="p1" look="shell2" />);
    await userEvent.click(trigger());
    await userEvent.click(screen.getByRole('menuitem', { name: 'Project summary (Letter)' }));
    expect(trigger()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(trigger());
    expect(screen.queryByRole('menu')).toBeNull();
    expect(h.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, /no longer matches its record/],
    [500, /didn’t download/],
  ])('says why a %i failed and saves nothing', async (status, message) => {
    h.get.mockRejectedValue(
      new AxiosError('x', undefined, undefined, undefined, {
        status,
        data: null,
        statusText: '',
        headers: {},
        config: { headers: new AxiosHeaders() },
      }),
    );
    render(<ProjectExportMenu projectId="p1" look="chrome" />);
    await userEvent.click(trigger());
    await userEvent.click(screen.getByRole('menuitem', { name: 'Project summary (Letter)' }));
    await waitFor(() => expect(h.error).toHaveBeenCalledWith(expect.stringMatching(message)));
    expect(h.save).not.toHaveBeenCalled();
  });
});
