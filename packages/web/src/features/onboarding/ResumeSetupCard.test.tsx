import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ResumeSetupCard } from './ResumeSetupCard';

const get = vi.fn();
const patch = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...a: unknown[]) => get(...a) as unknown,
    patch: (...a: unknown[]) => patch(...a) as unknown,
  },
}));
const mockNavigate = vi.fn();
vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  return { ...actual, useNavigate: () => mockNavigate };
});

function renderWith(result: Promise<unknown>) {
  get.mockReturnValue(result);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ResumeSetupCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const row = (state: string) => ({ data: { state, stage: 'invite', completed_at: null } });

beforeEach(() => vi.clearAllMocks());

describe('ResumeSetupCard', () => {
  it('reopens a dismissed setup and goes to /onboarding', async () => {
    const user = userEvent.setup();
    patch.mockResolvedValue(row('pending'));
    renderWith(Promise.resolve(row('dismissed')));
    await user.click(await screen.findByRole('button', { name: 'Resume setup' }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/onboarding'));
    expect(patch).toHaveBeenCalledWith('/workspace/onboarding/', { state: 'pending' });
  });

  it.each(['pending', 'completed'])('renders nothing when setup is %s', async (state) => {
    const { container } = renderWith(Promise.resolve(row(state)));
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing for a non-admin (the read 403s)', async () => {
    const { container } = renderWith(Promise.reject(new Error('403')));
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('a failed reopen shows an alert and stays', async () => {
    const user = userEvent.setup();
    patch.mockRejectedValue(new Error('x'));
    renderWith(Promise.resolve(row('dismissed')));
    await user.click(await screen.findByRole('button', { name: 'Resume setup' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('couldn’t reopen');
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});
