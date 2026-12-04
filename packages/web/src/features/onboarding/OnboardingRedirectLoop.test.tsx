import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RootRedirect } from '@/router';
import { OnboardingPage } from './OnboardingPage';

const get = vi.hoisted(() => vi.fn());
const patch = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get, patch } }));
vi.mock('@/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false }));

const trail: string[] = [];
function Spy() {
  const { pathname } = useLocation();
  trail.push(pathname);
  return null;
}

function setup(onboardingResponse: () => Promise<unknown>) {
  get.mockImplementation((url: string) => {
    if (url === '/auth/me/') {
      return Promise.resolve({
        data: { id: 1, onboarding_required: true, landing: { path: '/my-work' } },
      });
    }
    if (url === '/workspace/onboarding/') return onboardingResponse();
    return Promise.resolve({ data: {} });
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <Spy />
        <Routes>
          <Route path="/" element={<RootRedirect />} />
          <Route path="/onboarding" element={<OnboardingPage />} />
          <Route path="*" element={<div>landed</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  trail.length = 0;
  vi.clearAllMocks();
});

describe('onboarding vs the cached /auth/me/ flag', () => {
  it('settles on one route when setup was completed elsewhere', async () => {
    setup(() =>
      Promise.resolve({ data: { state: 'completed', stage: 'invite', completed_at: 'x' } }),
    );
    await waitFor(() => expect(trail.at(-1)).toBe('/me/work'));
    expect(trail.filter((p) => p === '/onboarding')).toHaveLength(1);
  });

  it('settles on one route when the admin was demoted (403)', async () => {
    setup(() =>
      Promise.reject(
        Object.assign(new Error('x'), { isAxiosError: true, response: { status: 403 } }),
      ),
    );
    await waitFor(() => expect(trail.at(-1)).toBe('/me/work'));
    expect(trail.filter((p) => p === '/onboarding')).toHaveLength(1);
  });
});

describe('leaving setup from its own buttons', () => {
  it.each([
    ['Skip for now', 'completed'],
    ['Open my workspace', 'completed'],
    ['Set up later', 'dismissed'],
  ])('%s passes through `/` once', async (button, state) => {
    // A second, later navigate to `/` can land after RootRedirect has already
    // redirected and strand the admin there, so there must be only one.
    patch.mockImplementation(() => {
      get.mockImplementation((url: string) =>
        url === '/auth/me/'
          ? // Slow on purpose: the mutation resolves only after this refetch.
            new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    data: { id: 1, onboarding_required: false, landing: { path: '/my-work' } },
                  }),
                20,
              ),
            )
          : Promise.resolve({ data: {} }),
      );
      return Promise.resolve({ data: { state, stage: 'invite', completed_at: null } });
    });
    setup(() =>
      Promise.resolve({ data: { state: 'pending', stage: 'invite', completed_at: null } }),
    );
    await userEvent.setup().click(await screen.findByRole('button', { name: button }));
    await waitFor(() => expect(trail.at(-1)).toBe('/me/work'));
    // Let the mutation settle: the late navigate ran after its refetch.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const leaving = trail.slice(trail.lastIndexOf('/onboarding') + 1);
    expect(leaving.filter((p, i) => p === '/' && leaving[i - 1] !== '/')).toHaveLength(1);
    expect(trail.at(-1)).toBe('/me/work');
  });
});
