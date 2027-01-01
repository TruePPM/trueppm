import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { BoardSeed } from './BoardSeed';

const state = vi.hoisted(() => ({
  application: { status: 'pending' } as Record<string, unknown>,
  tasks: [] as { id: string }[],
}));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useCurrentUserRole', () => ({ useCurrentUserRole: () => ({ role: 400 }) }));
vi.mock('@/hooks/useScheduleTasks', () => ({ useScheduleTasks: () => ({ tasks: state.tasks }) }));
vi.mock('@/hooks/useProjectTemplates', () => ({
  useTemplateApplication: (id: string | null) => ({
    data: id ? state.application : undefined,
    isPending: !id,
  }),
}));
vi.mock('@/features/schedule/SeedBanner', () => ({
  SeedBanner: ({ applicationId }: { applicationId: string }) =>
    state.application.status === 'success' ? <p>wrote {applicationId}</p> : null,
}));
vi.mock('@/features/schedule/SeedFailureBanner', () => ({
  SeedFailureBanner: ({ applicationId }: { applicationId: string }) =>
    state.application.status === 'failed' ? <p>failed {applicationId}</p> : null,
}));

function open(path: string) {
  return renderWithRouter(
    <BoardSeed fill={false}>
      <p>the board</p>
    </BoardSeed>,
    { initialEntries: [path] },
  );
}

describe('BoardSeed (#5650)', () => {
  beforeEach(() => {
    state.application = { status: 'pending' };
    state.tasks = [];
  });

  it('is the board alone when no template brought the person here', () => {
    open('/projects/p1/board');
    expect(screen.getByText('the board')).toBeInTheDocument();
    expect(screen.queryByText('Setting up your board…')).not.toBeInTheDocument();
  });

  it('says the board is being set up while the template is still writing', async () => {
    open('/projects/p1/board?templateApplication=app-1');
    expect(
      await screen.findByRole('status', { name: 'Setting up your board' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('the board')).not.toBeInTheDocument();
  });

  it('shows the board and what was written once it succeeds', async () => {
    state.application = { status: 'success' };
    state.tasks = [{ id: 't1' }];
    open('/projects/p1/board?templateApplication=app-1');
    expect(await screen.findByText('wrote app-1')).toBeInTheDocument();
    expect(screen.getByText('the board')).toBeInTheDocument();
  });

  it('says so above an empty board when the apply failed', async () => {
    state.application = { status: 'failed' };
    open('/projects/p1/board?templateApplication=app-1');
    await waitFor(() => expect(screen.getByText('failed app-1')).toBeInTheDocument());
    expect(screen.getByText('the board')).toBeInTheDocument();
  });
});
