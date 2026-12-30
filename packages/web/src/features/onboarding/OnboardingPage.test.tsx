import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OnboardingPage } from './OnboardingPage';

const get = vi.fn();
const patch = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...a: unknown[]) => get(...a) as unknown,
    patch: (...a: unknown[]) => patch(...a) as unknown,
  },
}));

let pathname = '';
function LocationProbe() {
  pathname = useLocation().pathname;
  return null;
}

const WORKSPACE = {
  name: 'Acme',
  subdomain: 'acme',
  timezone: 'UTC',
  fiscal_year_start_month: 1,
  fiscal_year_start_day: 1,
  fiscal_year_start_display: 'Jan 1',
  work_week: [true, true, true, true, true, false, false],
  default_project_view: 'schedule',
  methodology: 'AGILE',
};

let onboarding: { state: string; stage: string; completed_at: string | null };

function setup(stage: string, state = 'pending') {
  onboarding = { state, stage, completed_at: null };
  get.mockImplementation((url: string) =>
    Promise.resolve({ data: url === '/workspace/onboarding/' ? onboarding : WORKSPACE }),
  );
  patch.mockImplementation((url: string, body: Record<string, string>) => {
    if (url === '/workspace/onboarding/') onboarding = { ...onboarding, ...body };
    return Promise.resolve({ data: url === '/workspace/onboarding/' ? onboarding : WORKSPACE });
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/onboarding']}>
        <LocationProbe />
        <OnboardingPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('OnboardingPage', () => {
  it('resumes on the stage the server reports, with rail states and progress', async () => {
    setup('first_project');
    expect(
      await screen.findByRole('heading', { name: 'Start your first project' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Setup progress' })).toHaveAttribute(
      'aria-valuenow',
      '67',
    );
    // Once in the footer and once in the narrow-screen strip; CSS shows one of them.
    expect(screen.getAllByText('Step 2 of 3')).toHaveLength(2);
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-state'))).toEqual([
      'done',
      'active',
      'upcoming',
    ]);
  });

  it('Continue without picking a methodology saves only the name (ADR-1721)', async () => {
    const user = userEvent.setup();
    setup('workspace');
    const name = await screen.findByLabelText('Workspace name');
    await waitFor(() => expect(name).toHaveValue('Acme'));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/workspace/', { name: 'Acme' }));
  });

  it('Continue on stage 1 saves name + methodology, then advances the stage', async () => {
    const user = userEvent.setup();
    setup('workspace');
    const name = await screen.findByLabelText('Workspace name');
    await waitFor(() => expect(name).toHaveValue('Acme'));
    await user.clear(name);
    await user.type(name, 'Globex');
    await user.click(screen.getByRole('radio', { name: /Hybrid/ }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/workspace/', { name: 'Globex', methodology: 'HYBRID' }),
    );
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/workspace/onboarding/', { stage: 'first_project' }),
    );
    expect(
      await screen.findByRole('heading', { name: 'Start your first project' }),
    ).toBeInTheDocument();
  });

  it('keeps Continue disabled for a blank name', async () => {
    const user = userEvent.setup();
    setup('workspace');
    const name = await screen.findByLabelText('Workspace name');
    await waitFor(() => expect(name).toHaveValue('Acme'));
    await user.clear(name);
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('shows an alert and does not advance when the save fails', async () => {
    const user = userEvent.setup();
    setup('workspace');
    const name = await screen.findByLabelText('Workspace name');
    await waitFor(() => expect(name).toHaveValue('Acme'));
    patch.mockRejectedValueOnce(new Error('boom'));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t save/i);
    expect(patch).not.toHaveBeenCalledWith('/workspace/onboarding/', expect.anything());
    expect(screen.getByLabelText('Workspace name')).toHaveValue('Acme');
  });

  it('last stage: Skip for now and Open my workspace complete setup and leave', async () => {
    const user = userEvent.setup();
    setup('invite');
    expect(await screen.findByRole('button', { name: 'Skip for now' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open my workspace' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/workspace/onboarding/', { state: 'completed' }),
    );
    await waitFor(() => expect(pathname).toBe('/'));
  });

  it('hands focus to the heading when the invite stage replaces the one before it', async () => {
    const user = userEvent.setup();
    setup('first_project');
    await user.click(await screen.findByRole('button', { name: 'Skip for now' }));
    expect(await screen.findByRole('heading', { name: 'Invite your team' })).toHaveFocus();
  });

  it('says setup needs a connection while the browser is offline', async () => {
    setup('workspace');
    await screen.findByLabelText('Workspace name');
    expect(screen.queryByText(/You’re offline/)).not.toBeInTheDocument();
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event('offline')));
    expect(screen.getByText(/You’re offline. Setup needs a connection/)).toBeInTheDocument();
    onLine.mockRestore();
    act(() => void window.dispatchEvent(new Event('online')));
    expect(screen.queryByText(/You’re offline/)).not.toBeInTheDocument();
  });

  it('Back moves the stage back; it is disabled on the first stage', async () => {
    const user = userEvent.setup();
    setup('first_project');
    await user.click(await screen.findByRole('button', { name: '← Back' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/workspace/onboarding/', { stage: 'workspace' }),
    );
    expect(await screen.findByRole('button', { name: '← Back' })).toBeDisabled();
  });

  it('Set up later dismisses and leaves', async () => {
    const user = userEvent.setup();
    setup('workspace');
    await user.click(await screen.findByRole('button', { name: 'Set up later' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/workspace/onboarding/', { state: 'dismissed' }),
    );
    await waitFor(() => expect(pathname).toBe('/'));
  });

  it('renders nothing of setup for a dismissed workspace', async () => {
    setup('workspace', 'dismissed');
    await waitFor(() => expect(get).toHaveBeenCalledWith('/workspace/onboarding/'));
    expect(
      screen.queryByRole('heading', { name: 'Set up your workspace' }),
    ).not.toBeInTheDocument();
  });
});
