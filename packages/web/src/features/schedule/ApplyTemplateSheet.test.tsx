import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, type AxiosResponse } from 'axios';
import { renderWithProviders } from '@/test/utils';
import { ApplyTemplateSheet } from './ApplyTemplateSheet';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get, post } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { display_name: 'Ana' }, isLoading: false }),
}));

const row = (id: string, name: string) => ({
  id,
  name,
  description: '',
  source_kind: 'workspace',
  provenance: 'Workspace',
  carries: ['structure', 'dependencies'],
  methodology: 'WATERFALL',
  task_count: 4,
  version: 1,
  program: null,
  published_at: '2026-08-01T00:00:00Z',
});

function refusal(status: number, data: unknown) {
  return new AxiosError('refused', undefined, undefined, undefined, {
    status,
    data,
  } as AxiosResponse);
}

function renderSheet() {
  const onApplied = vi.fn();
  const onClose = vi.fn();
  renderWithProviders(
    <ApplyTemplateSheet
      projectId="p1"
      projectName="Riverside"
      programId="prog-1"
      onApplied={onApplied}
      onClose={onClose}
    />,
  );
  return { onApplied, onClose };
}

const applyButton = () => screen.getByRole('button', { name: 'Apply template' });

describe('ApplyTemplateSheet (#3423)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    get.mockResolvedValue({ data: { results: [row('t1', 'House shape'), row('t2', 'Fit-out')] } });
    post.mockResolvedValue({ data: { queued: true, application: 'app-9' } });
  });

  it('applies the chosen template to this project and hands over the application', async () => {
    const user = userEvent.setup();
    const { onApplied } = renderSheet();
    expect(applyButton()).toBeDisabled();
    await user.click(await screen.findByRole('radio', { name: /fit-out/i }));
    await user.click(applyButton());
    expect(post).toHaveBeenCalledWith('/project-templates/t2/apply/', { project: 'p1' });
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith('app-9'));
  });

  it("scopes the gallery to the project's program", async () => {
    renderSheet();
    await screen.findByRole('radio', { name: /house shape/i });
    expect(get.mock.calls[0]).toEqual([
      '/project-templates/',
      expect.objectContaining({ params: expect.objectContaining({ program: 'prog-1' }) as unknown }),
    ]);
  });

  it("shows the server's words when the template was retired, and reads the list again", async () => {
    const user = userEvent.setup();
    post.mockRejectedValue(
      refusal(409, { code: 'template_retired', detail: '"House shape" has been retired.' }),
    );
    const { onApplied } = renderSheet();
    await user.click(await screen.findByRole('radio', { name: /house shape/i }));
    const before = get.mock.calls.length;
    await user.click(applyButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('"House shape" has been retired.');
    expect(onApplied).not.toHaveBeenCalled();
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(before));
    expect(applyButton()).toBeDisabled();
    // Picking another one clears a refusal that was not about it.
    await user.click(screen.getByRole('radio', { name: /fit-out/i }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the choice when the failure is one a retry can fix', async () => {
    const user = userEvent.setup();
    post.mockRejectedValue(refusal(503, {}));
    renderSheet();
    await user.click(await screen.findByRole('radio', { name: /house shape/i }));
    await user.click(applyButton());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(applyButton()).toBeEnabled();
  });

  it('sends the phases left out (#3087)', async () => {
    const user = userEvent.setup();
    renderSheet();
    await user.click(await screen.findByRole('radio', { name: /house shape/i }));
    get.mockResolvedValue({
      data: {
        outline: [
          { name: 'Plan', kind: 'phase', depth: 0, wbs_path: '1' },
          { name: 'Scope', kind: 'task', depth: 1, wbs_path: '1.1' },
          { name: 'Close', kind: 'phase', depth: 0, wbs_path: '2' },
        ],
      },
    });
    await user.click(screen.getByRole('button', { name: /leave phases out/i }));
    await user.click(await screen.findByRole('checkbox', { name: 'Close' }));
    await user.click(applyButton());
    expect(post).toHaveBeenCalledWith('/project-templates/t1/apply/', {
      project: 'p1',
      exclude_phases: ['2'],
    });
  });

  it('closes on Escape without applying', async () => {
    const user = userEvent.setup();
    const { onClose } = renderSheet();
    await screen.findByRole('radio', { name: /house shape/i });
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  });
});
