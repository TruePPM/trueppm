/**
 * Batch pull (#1993) through the real controller, on both shells: ticking a row,
 * the selection bar, the confirm surface, and how it shares the desktop pane with
 * the create form.
 */

import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROLE_ADMIN } from '@/lib/roles';
import { renderWithProvidersAndRouter } from '@/test/utils';
import type { ApiBacklogItem } from '../api';
import { useBacklogController } from '../hooks/useBacklogController';
import { BacklogDesktop } from './BacklogDesktop';
import { MobileBacklogPage } from './mobile/MobileBacklogPage';
import { expectNoAxeViolations } from '@/test/a11y';

const getMock = vi.hoisted(() => vi.fn());
const postMock = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get: getMock, post: postMock } }));
vi.mock('@/hooks/useProgram', () => ({
  useProgram: () => ({
    data: { id: 'p1', name: 'Polaris', code: 'PLR', color: '#123', my_role: ROLE_ADMIN },
    isLoading: false,
    isError: false,
  }),
}));
vi.mock('@/hooks/useProgramProjects', () => ({
  useProgramProjects: () => ({ data: [{ id: 'pr-1', name: 'Avionics', colorDot: '#abc' }] }),
}));

const ITEM: ApiBacklogItem = {
  id: 'BI-1',
  server_version: 1,
  program: 'p1',
  title: 'Alpha radio',
  description: '',
  item_type: 'story',
  status: 'proposed',
  tags: [],
  priority_rank: 1,
  story_points: null,
  pulled_task: null,
  pulled_task_project_id: null,
  pulled_task_project_name: null,
  pulled_at: null,
  pulled_by: null,
  created_by: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function Desktop() {
  return <BacklogDesktop controller={useBacklogController('p1')} />;
}

function Mobile() {
  return <MobileBacklogPage controller={useBacklogController('p1')} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  getMock.mockResolvedValue({ data: [ITEM] });
  postMock.mockResolvedValue({ data: {} });
});

async function tickRow(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('checkbox', { name: 'Select Alpha radio' }));
}

/** The header action; the empty detail pane offers a second one. */
function newItemButton() {
  return screen.getAllByRole('button', { name: 'New item' })[0];
}

describe('batch pull, mobile shell', () => {
  it('ticks a card, opens the confirm sheet from the bar, and posts the selection', async () => {
    const user = userEvent.setup();
    renderWithProvidersAndRouter(<Mobile />);
    await tickRow(user);
    await user.click(screen.getByRole('button', { name: 'Pull 1 to project' }));

    const sheet = await screen.findByRole('dialog', { name: 'Pull selected items' });
    await expectNoAxeViolations();
    await user.click(within(sheet).getByRole('button', { name: 'Pull 1 to Avionics' }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/programs/p1/backlog-items/pull-batch/', {
        project_id: 'pr-1',
        item_ids: ['BI-1'],
      }),
    );
  });
});

describe('batch pull vs. the create form, desktop', () => {
  const confirmHeading = { name: 'Pull 1 item' };

  it('blocks the pull action while creating, keeping the typed draft', async () => {
    const user = userEvent.setup();
    renderWithProvidersAndRouter(<Desktop />);
    await screen.findByRole('checkbox', { name: 'Select Alpha radio' });
    await user.click(newItemButton());
    await user.keyboard('Half-written idea');
    await tickRow(user);

    expect(screen.getByRole('button', { name: 'Pull 1 to project' })).toBeDisabled();
    expect(screen.getByDisplayValue('Half-written idea')).toBeInTheDocument();
  });

  it('closes the batch pane for good when "New item" takes over', async () => {
    const user = userEvent.setup();
    renderWithProvidersAndRouter(<Desktop />);
    await tickRow(user);
    await user.click(screen.getByRole('button', { name: 'Pull 1 to project' }));
    expect(screen.getByRole('heading', confirmHeading)).toBeInTheDocument();

    await user.click(newItemButton());
    await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);

    expect(screen.queryByRole('heading', confirmHeading)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pull 1 to project' })).toBeEnabled();
  });
});
