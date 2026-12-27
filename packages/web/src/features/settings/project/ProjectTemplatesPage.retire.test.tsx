import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTemplate } from '@/hooks/useProjectTemplates';
import { renderWithProviders } from '@/test/utils';
import { ProjectTemplatesPage } from './ProjectTemplatesPage';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('@/api/client', () => ({ apiClient: { get: h.get, post: h.post } }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useProject', () => ({ useProject: () => ({ data: { name: 'Vega' } }) }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: 100, isLoading: false, isError: false }),
}));

function version(over: Partial<ProjectTemplate>): ProjectTemplate {
  return {
    id: 'v2',
    name: 'Rollout',
    description: '',
    source_kind: 'workspace',
    provenance: 'Workspace',
    carries: ['structure'],
    methodology: 'WATERFALL',
    task_count: 4,
    version: 2,
    program: null,
    published_at: '2026-12-01T00:00:00Z',
    can_retire: true,
    ...over,
  };
}

let rows: ProjectTemplate[];

beforeEach(() => {
  rows = [version({}), version({ id: 'v1', version: 1, is_superseded: true })];
  h.get.mockReset().mockImplementation(() => Promise.resolve({ data: { results: rows } }));
  h.post.mockReset().mockImplementation(() => {
    rows = rows.map((r) => ({ ...r, retired_at: '2026-12-27T00:00:00Z', can_retire: false }));
    return Promise.resolve({ data: rows[0] });
  });
});

describe('ProjectTemplatesPage — retiring a template (#3039)', () => {
  it('asks for the whole history, not the gallery view of it', async () => {
    renderWithProviders(<ProjectTemplatesPage />);
    await screen.findByText(/superseded/);
    expect(h.get).toHaveBeenCalledWith('/project-templates/', {
      params: { source_project: 'p1', all_versions: true },
    });
  });

  it('offers Retire once, on the version the gallery lists', async () => {
    renderWithProviders(<ProjectTemplatesPage />);
    expect(await screen.findAllByRole('button', { name: /^Retire/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Retire Rollout v2…' })).toBeInTheDocument();
  });

  it('writes nothing until it is confirmed, and Keep it gives focus back', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ProjectTemplatesPage />);
    await user.click(await screen.findByRole('button', { name: 'Retire Rollout v2…' }));

    const group = screen.getByRole('group', { name: 'Retire Rollout' });
    expect(within(group).getByText(/already created from it don’t change/)).toBeInTheDocument();
    // The safe answer has focus, so a stray Enter withdraws nothing.
    expect(within(group).getByRole('button', { name: 'Keep it' })).toHaveFocus();
    await user.click(within(group).getByRole('button', { name: 'Keep it' }));

    expect(h.post).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Retire Rollout v2…' })).toHaveFocus(),
    );
  });

  it('retires, re-reads the list, and moves focus off the control that is gone', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ProjectTemplatesPage />);
    await user.click(await screen.findByRole('button', { name: 'Retire Rollout v2…' }));
    await user.click(screen.getByRole('button', { name: 'Retire template' }));

    expect(h.post).toHaveBeenCalledWith('/project-templates/v2/retire/');
    expect(await screen.findAllByText(/· retired/)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Retire/ })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Published from this project' })).toHaveFocus();
  });

  it('shows no control to a reader the server would refuse', async () => {
    rows = [version({ can_retire: false })];
    renderWithProviders(<ProjectTemplatesPage />);
    await screen.findByText('Rollout');
    expect(screen.queryByRole('button', { name: /^Retire/ })).not.toBeInTheDocument();
  });
});
