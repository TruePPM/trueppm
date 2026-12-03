import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OnboardingPage } from './OnboardingPage';
import { filledInviteRows, newInviteRow } from './InviteTeamStep';
import { joinLinkUrl } from './useInviteTeam';

const get = vi.fn();
const patch = vi.fn();
const post = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...a: unknown[]) => get(...a) as unknown,
    patch: (...a: unknown[]) => patch(...a) as unknown,
    post: (...a: unknown[]) => post(...a) as unknown,
  },
}));

let isOwner: boolean | null = true;
vi.mock('@/hooks/useIsWorkspaceOwner', () => ({
  useIsWorkspaceOwner: () => isOwner,
}));

const mockNavigate = vi.fn();
vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  return { ...actual, useNavigate: () => mockNavigate };
});

const NO_LINK = {
  active: false,
  role: 'Member',
  created_at: null,
  expires_at: null,
  redemption_count: 0,
  max_redemptions: 0,
};

let onboarding: { state: string; stage: string; completed_at: string | null };

function setup(opts: { link?: typeof NO_LINK; bulkStatus?: number } = {}) {
  onboarding = { state: 'pending', stage: 'invite', completed_at: null };
  get.mockImplementation((url: string) => {
    if (url === '/workspace/onboarding/') return Promise.resolve({ data: onboarding });
    if (url === '/workspace/invite-link/') return Promise.resolve({ data: opts.link ?? NO_LINK });
    return Promise.resolve({ data: { name: 'Acme', methodology: 'AGILE' } });
  });
  patch.mockImplementation((_url: string, body: Record<string, string>) => {
    onboarding = { ...onboarding, ...body };
    return Promise.resolve({ data: onboarding });
  });
  post.mockImplementation((url: string, body?: { invites: Array<{ email: string }> }) => {
    if (url === '/workspace/invite-link/') {
      return Promise.resolve({ data: { ...NO_LINK, active: true, token: 'tok_abc' } });
    }
    if (opts.bulkStatus) {
      return Promise.reject(
        Object.assign(new Error('x'), {
          isAxiosError: true,
          response: { status: opts.bulkStatus, data: {} },
        }),
      );
    }
    const results = (body?.invites ?? []).map((r) => ({
      email: r.email,
      outcome: 'invited',
      invite: null,
    }));
    return Promise.resolve({ data: { results } });
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <OnboardingPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('InviteTeamStep (onboarding step 3)', () => {
  it('sends the filled rows, then completes setup on Open my workspace', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(await screen.findByRole('textbox', { name: 'Email 1' }), 'ana@x.io');
    await user.click(screen.getByRole('button', { name: '+ Add another' }));
    await user.type(screen.getByRole('textbox', { name: 'Email 2' }), 'raj@x.io');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Role 2' }), '300');
    await user.type(screen.getByRole('textbox', { name: 'Email 2' }), ' ');
    await user.click(screen.getByRole('button', { name: '+ Add another' }));
    await user.click(screen.getByRole('button', { name: 'Open my workspace' }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true }));
    expect(post).toHaveBeenCalledWith('/workspace/invites/bulk/', {
      invites: [
        { email: 'ana@x.io', role: 100 },
        { email: 'raj@x.io', role: 300 },
      ],
    });
    expect(patch).toHaveBeenCalledWith('/workspace/onboarding/', { state: 'completed' });
  });

  it('completes with zero invites when nothing was typed', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(await screen.findByRole('button', { name: 'Open my workspace' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/workspace/onboarding/', { state: 'completed' }),
    );
    expect(post).not.toHaveBeenCalled();
  });

  it('Skip for now completes without sending typed rows', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(await screen.findByRole('textbox', { name: 'Email 1' }), 'ana@x.io');
    await user.click(screen.getByRole('button', { name: 'Skip for now' }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true }));
    expect(post).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledWith('/workspace/onboarding/', { state: 'completed' });
  });

  it('a refused batch shows an alert and does not complete setup', async () => {
    const user = userEvent.setup();
    setup({ bulkStatus: 403 });
    await user.type(await screen.findByRole('textbox', { name: 'Email 1' }), 'ana@x.io');
    await user.click(screen.getByRole('button', { name: 'Open my workspace' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('role below your own');
    expect(patch).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('creates a link on request and shows it with the token in the fragment', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(await screen.findByRole('button', { name: 'Create invite link' }));
    const field = await screen.findByRole('textbox', { name: 'Invite link' });
    expect(field).toHaveValue(`${window.location.origin}/join#tok_abc`);
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
  });

  it('warns that a new link replaces a live one', async () => {
    setup({ link: { ...NO_LINK, active: true } });
    expect(await screen.findByRole('button', { name: 'Create a new link' })).toBeInTheDocument();
    expect(screen.getByText(/turns the old one off/)).toBeInTheDocument();
  });
});

describe('invite helpers', () => {
  it('offers Admin to the Owner', async () => {
    isOwner = true;
    setup();
    const role = (await screen.findAllByLabelText(/Role/))[0];
    expect(Array.from((role as HTMLSelectElement).options).map((o) => o.text)).toEqual([
      'Member',
      'Admin',
    ]);
  });

  it.each([false, null])('offers Member only when the owner verdict is %s', async (verdict) => {
    isOwner = verdict;
    try {
      setup();
      const role = (await screen.findAllByLabelText(/Role/))[0];
      expect(Array.from((role as HTMLSelectElement).options).map((o) => o.text)).toEqual([
        'Member',
      ]);
    } finally {
      isOwner = true;
    }
  });

  it('filledInviteRows trims and drops blank rows', () => {
    const rows = [
      { ...newInviteRow(), email: '  a@x.io ' },
      { ...newInviteRow(), email: '   ' },
    ];
    expect(filledInviteRows(rows)).toEqual([{ email: 'a@x.io', role: 100 }]);
  });

  it('joinLinkUrl puts the token in the fragment', () => {
    expect(joinLinkUrl('t1', 'https://pm.example')).toBe('https://pm.example/join#t1');
  });
});
