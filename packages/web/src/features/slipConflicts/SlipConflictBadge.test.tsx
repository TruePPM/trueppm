import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SlipConflictBadge } from './SlipConflictBadge';
import type { CrossProjectSlipConflict } from '@/hooks/useSlipConflicts';

const get = vi.fn();
const post = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...args: unknown[]) => get(...args) as unknown,
    post: (...args: unknown[]) => post(...args) as unknown,
  },
}));

const canManage = vi.fn<(projectId: string) => boolean>();
vi.mock('@/hooks/useCanManageScope', () => ({
  useCanManageScope: (projectId: string) => canManage(projectId),
}));

const CONFLICT: CrossProjectSlipConflict = {
  id: 'c1',
  sprint: 's1',
  sprint_name: 'Sprint 4',
  sprint_finish_date: '2026-05-08',
  task: 't1',
  task_name: 'Launch page',
  task_hex_id: 'T-12',
  project_id: 'p-mkt',
  upstream_task: {
    id: 'u1',
    hex_id: 'T-3',
    title: 'Security sign-off',
    project_id: 'p-sec',
    project_name: 'Security',
    is_milestone: true,
    early_start: '2026-05-12',
    early_finish: '2026-05-12',
    is_critical: true,
  },
  pushed_to: '2026-05-13',
  re_slip_count: 0,
};

function page(results: CrossProjectSlipConflict[]) {
  return { data: { results, next: null, count: results.length } };
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SlipConflictBadge scope={{ sprint: 's1' }} />
    </QueryClientProvider>,
  );
}

const badge = () => screen.findByRole('button', { name: '1 cross-project slip' });

describe('SlipConflictBadge', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    canManage.mockReset().mockReturnValue(true);
  });

  it('asks for the open conflicts of the sprint and announces the count', async () => {
    get.mockResolvedValue(page([CONFLICT]));
    mount();

    await badge();
    expect(get.mock.calls[0]).toEqual([
      '/slip-conflicts/',
      { params: expect.objectContaining({ sprint: 's1', open: true }) as unknown },
    ]);
    expect(screen.getByRole('status')).toHaveTextContent('1 cross-project slip awaiting');
  });

  it('renders no control when nothing is open', async () => {
    get.mockResolvedValue(page([]));
    mount();

    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('acknowledges from the panel and clears the badge from the refetched list', async () => {
    get.mockResolvedValueOnce(page([CONFLICT])).mockResolvedValue(page([]));
    post.mockResolvedValue({ data: {} });
    const user = userEvent.setup();
    mount();

    await user.click(await badge());
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Pushed by “Security sign-off” in Security.',
    );
    await user.click(screen.getByRole('button', { name: 'Acknowledge slip of Launch page' }));

    expect(post).toHaveBeenCalledWith('/slip-conflicts/c1/acknowledge/');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /cross-project slip/ })).not.toBeInTheDocument();
  });

  it('offers no Acknowledge to a member who cannot manage scope on that project', async () => {
    get.mockResolvedValue(page([CONFLICT]));
    canManage.mockReturnValue(false);
    const user = userEvent.setup();
    mount();

    await user.click(await badge());

    expect(canManage).toHaveBeenCalledWith('p-mkt');
    expect(screen.queryByRole('button', { name: /^Acknowledge/ })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent(/Only a project Admin, Scrum Master/);
  });

  it('says so when the link that caused the slip is gone, and when it came back worse', async () => {
    get.mockResolvedValue(page([{ ...CONFLICT, upstream_task: null, re_slip_count: 1 }]));
    const user = userEvent.setup();
    mount();

    await user.click(await badge());

    expect(screen.getByRole('dialog')).toHaveTextContent('has since been removed');
    expect(screen.getByRole('dialog')).toHaveTextContent('Slipped further');
  });

  it('shows a retry rather than an all-clear when the read fails', async () => {
    get.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(page([CONFLICT]));
    const user = userEvent.setup();
    mount();

    await user.click(await screen.findByRole('button', { name: 'Retry' }));

    expect(await badge()).toBeInTheDocument();
  });
});
