import { act, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import { renderWithRouter } from '@/test/utils';
import { useAuthStore } from '@/stores/authStore';
import { queryClient } from '@/lib/queryClient';
import type { CurrentUser } from '@/hooks/useCurrentUser';
import { setFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { LoginPage, loginRedirectDest, postLoginLanding } from './LoginPage';

vi.mock('axios');
const mockedAxios = vi.mocked(axios, true);

// Stub useNavigate so the success-path tests can assert the post-login
// destination without depending on the MemoryRouter actually swapping routes
// (renderWithRouter's single catch-all "*" route renders the same element
// regardless of where navigate() sends it).
const mockNavigate = vi.fn();
vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();
  return { ...actual, useNavigate: () => mockNavigate };
});

function makeCurrentUser(overrides: Partial<CurrentUser> = {}): CurrentUser {
  return {
    id: 'user-1',
    username: 'anna@example.com',
    display_name: 'Anna Khoury',
    initials: 'AK',
    email: 'anna@example.com',
    max_project_role: 300,
    workspace_role: 100,
    can_access_admin_settings: false,
    is_workspace_operator: false,
    default_landing: 'auto',
    landing: { intent: 'my_work', path: '/me/work', resolved_by: 'role_policy' },
    hidden_views: [],
    role_context: 'unified',
    dnd_enabled: false,
    timezone: 'auto',
    date_format: 'auto',
    token: null,
    ...overrides,
  };
}

// LoginPage makes two kinds of GET via bare axios: a mount-time SSO discovery
// (`/auth/oidc/discover/`) and, during sign-in, the `me` fetch. Route by URL so
// the mount discovery never steals a `mockResolvedValueOnce` meant for `me`.
let ssoProviders: { slug: string; display_name: string }[] = [];
let meHandler: () => Promise<{ data: CurrentUser }> = () =>
  Promise.reject(new Error('no me handler set'));
// The login screen also reads the public `/edition/` endpoint to learn whether this
// deployment is a read-only demo (#3926). Default: a normal install.
let editionPayload: Record<string, unknown> = { edition: 'community', demo_read_only: false };
// The page polls the public liveness probe. Default: the API is answering.
let healthHandler: () => Promise<{ data: unknown }> = () =>
  Promise.resolve({ data: { status: 'ok' } });

// useNavigate and useSearchParams come from the MemoryRouter in renderWithRouter.
describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNavigate.mockClear();
    ssoProviders = [];
    editionPayload = { edition: 'community', demo_read_only: false };
    meHandler = () => Promise.reject(new Error('no me handler set'));
    healthHandler = () => Promise.resolve({ data: { status: 'ok' } });
    mockedAxios.get.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/auth/oidc/discover/')) {
        return Promise.resolve({
          data: { provider_present: ssoProviders.length > 0, providers: ssoProviders },
        });
      }
      if (typeof url === 'string' && url.endsWith('/v1/health/')) {
        return healthHandler();
      }
      if (typeof url === 'string' && url.includes('/auth/me/')) {
        return meHandler();
      }
      if (typeof url === 'string' && url.includes('/edition/')) {
        return Promise.resolve({ data: editionPayload });
      }
      return Promise.reject(new Error(`unmocked GET ${String(url)}`));
    });
    useAuthStore.setState({
      accessToken: null,
      isAuthenticated: false,
      sessionExpired: false,
      _hasHydrated: true,
    });
    queryClient.clear();
  });

  // SSO discovery resolves after a synchronous test body ends; flush it inside
  // act() while LoginPage is still mounted instead of warning (#3443).
  afterEach(async () => {
    await act(async () => {});
  });

  it('renders the brand, email field, password field, and sign-in button', () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    // Two-color wordmark splits "True"/"PPM" across spans; assert accessible name.
    expect(screen.getByRole('img', { name: 'TruePPM' })).toBeInTheDocument();
    expect(screen.getByText('Welcome back')).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  describe('API reachability (#5652)', () => {
    beforeEach(() => {
      mockedAxios.isAxiosError.mockReturnValue(false);
    });
    afterEach(() => {
      vi.useRealTimers();
      mockedAxios.isAxiosError.mockReset();
    });

    const notice = () => screen.getByTestId('api-status');

    it('makes no claim until the API has answered, then says operational', async () => {
      let answer: (v: { data: unknown }) => void = () => {};
      healthHandler = () => new Promise((resolve) => (answer = resolve));
      renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

      expect(screen.queryByText(/status:/)).not.toBeInTheDocument();
      expect(notice()).toBeEmptyDOMElement();
      act(() => answer({ data: { status: 'ok' } }));
      expect(await screen.findByText(/status: operational/)).toBeInTheDocument();
      expect(notice()).toBeEmptyDOMElement();
    });

    it.each([
      ['a gateway error', () => Promise.reject(new Error('502'))],
      ['the app shell served for an API path', () => Promise.resolve({ data: '<!doctype html>' })],
    ])('says the server is starting on %s', async (_name, handler) => {
      healthHandler = handler;
      renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

      // The region is mounted empty first: one inserted with its text may not be read out.
      expect(notice()).toHaveAttribute('role', 'status');
      expect(notice()).toBeEmptyDOMElement();
      expect(notice()).toHaveClass('empty:sr-only');
      await waitFor(() => expect(notice()).toHaveTextContent(/TruePPM is still starting/));
      expect(screen.queryByText(/operational/)).not.toBeInTheDocument();
      // Not inside the panel that `hidden md:flex` removes on a phone.
      expect(notice().closest('.hidden')).toBeNull();
    });

    it('counts a throttled probe as an API that is up', async () => {
      mockedAxios.isAxiosError.mockReturnValue(true);
      healthHandler = () =>
        Promise.reject(Object.assign(new Error('429'), { response: { status: 429 } }));
      renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
      expect(await screen.findByText(/status: operational/)).toBeInTheDocument();
    });

    it('recovers by itself, and loads the sign-in options that failed with the API', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      healthHandler = () => Promise.reject(new Error('502'));
      renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
      await waitFor(() => expect(notice()).toHaveTextContent(/still starting/));

      ssoProviders = [{ slug: 'keycloak', display_name: 'Keycloak' }];
      healthHandler = () => Promise.resolve({ data: { status: 'ok' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(await screen.findByText(/status: operational/)).toBeInTheDocument();
      expect(notice()).toBeEmptyDOMElement();
      expect(
        await screen.findByRole('button', { name: 'Continue with Keycloak' }),
      ).toBeInTheDocument();
    });

    it('drops the claim when an API that answered stops, without calling it a first start', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
      await screen.findByText(/status: operational/);

      healthHandler = () => Promise.reject(new Error('network'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await waitFor(() => expect(notice()).toHaveTextContent(/server is not answering/));
      expect(screen.queryByText(/operational/)).not.toBeInTheDocument();
    });
  });

  it('renders the remember-me checkbox', () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    expect(screen.getByLabelText('Keep me signed in for 30 days')).toBeInTheDocument();
  });

  it('explains the session-only (shared-device) behavior beneath the checkbox', () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    // #2246: makes the unchecked (session cookie, dies on browser close) default
    // explicit so "don't remember me" on a shared machine is understood.
    expect(screen.getByText(/Leave off on shared devices/i)).toBeInTheDocument();
  });

  it('sign-in button is disabled when both fields are empty', () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled();
  });

  it('sign-in button is disabled when only email is filled', async () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled();
  });

  it('sign-in button is enabled when both email and password are filled', async () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'secret');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
  });

  it('shows error message on 401 response', async () => {
    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), {
        isAxiosError: true,
        response: { status: 401 },
      }),
    );
    vi.spyOn(axios, 'isAxiosError').mockReturnValue(true);

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Invalid email or password');
    });
  });

  it('the 401 copy names the username path too, because the server checks it (#3468)', async () => {
    // The field is labeled Email, but the token endpoint matches the *username*
    // first and only falls back to the email. A refusal naming only "email" sends
    // the one user who signs in with a username away from the identifier that
    // would have worked — which is precisely the invited user this issue is about.
    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), {
        isAxiosError: true,
        response: { status: 401 },
      }),
    );
    vi.spyOn(axios, 'isAxiosError').mockReturnValue(true);

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'You can also sign in with your username',
      );
    });
  });

  it('the identifier field accepts a username, not only an email (#3468)', () => {
    // `type="email"` would raise a browser validation bubble and a red invalid
    // state on a perfectly good username; `autoComplete="email"` would stop a
    // password manager offering a saved username. `username` is the standard
    // token for an identifier field whatever the stored value looks like.
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    const field = screen.getByLabelText('Email');
    expect(field).toHaveAttribute('type', 'text');
    expect(field).toHaveAttribute('autocomplete', 'username');
  });

  it('associates the sign-in error with both inputs via aria-invalid + aria-describedby (#2183)', async () => {
    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), {
        isAxiosError: true,
        response: { status: 401 },
      }),
    );
    vi.spyOn(axios, 'isAxiosError').mockReturnValue(true);

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    const email = screen.getByLabelText('Email');
    const password = screen.getByLabelText('Password');

    // No error yet → no invalid state.
    expect(email).toHaveAttribute('aria-invalid', 'false');
    expect(password).toHaveAttribute('aria-invalid', 'false');

    await user.type(email, 'anna@example.com');
    await user.type(password, 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(email).toHaveAttribute('aria-invalid', 'true');
    });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('id');
    const errorId = alert.getAttribute('id');
    expect(email).toHaveAttribute('aria-describedby', errorId);
    expect(password).toHaveAttribute('aria-invalid', 'true');
    expect(password).toHaveAttribute('aria-describedby', errorId);
  });

  it.each([
    {
      body: 'a detail message',
      data: { detail: 'Cross-site request refused.' },
      expected: 'Cross-site request refused.',
    },
    {
      body: 'an HTML page from a proxy',
      data: '<html><body>403 Forbidden</body></html>',
      expected: 'An unexpected error occurred. Please try again.',
    },
  ])('a 403 carrying $body shows the right message', async ({ data, expected }) => {
    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Forbidden'), {
        isAxiosError: true,
        response: { status: 403, data },
      }),
    );
    vi.spyOn(axios, 'isAxiosError').mockReturnValue(true);

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'secret');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(expected);
    });
  });

  it('explains a 429 with the Retry-After wait and holds the form (#3563)', async () => {
    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Too Many Requests'), {
        isAxiosError: true,
        response: { status: 429, headers: { 'retry-after': '23' }, data: {} },
      }),
    );
    vi.spyOn(axios, 'isAxiosError').mockReturnValue(true);

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'pw');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again in 23 seconds.',
    );
    expect(screen.queryByText(/unexpected error/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled();
  });

  it('shows generic error on unexpected failure', async () => {
    mockedAxios.post.mockRejectedValueOnce(new Error('Network error'));
    vi.spyOn(axios, 'isAxiosError').mockReturnValue(false);

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'any');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('unexpected error');
    });
  });

  it('completes sign-in: stores the token, seeds the me cache, and navigates to the role home', async () => {
    const currentUser = makeCurrentUser({
      landing: {
        intent: 'project_overview',
        path: '/projects/abc/overview',
        resolved_by: 'role_policy',
      },
    });
    mockedAxios.post.mockResolvedValueOnce({ data: { access: 'minted-token' } });
    meHandler = () => Promise.resolve({ data: currentUser });

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'correct-horse');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/home', { replace: true });
    });

    // eslint-disable-next-line @typescript-eslint/unbound-method -- mockedAxios.post is a vi.mocked mock, not a bound method
    expect(mockedAxios.post).toHaveBeenCalledWith('/api/v1/auth/token/', {
      username: 'anna@example.com',
      password: 'correct-horse',
      remember_me: false,
    });
    expect(useAuthStore.getState().accessToken).toBe('minted-token');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(queryClient.getQueryData(['current-user'])).toEqual(currentUser);
  });

  it('in the v1 shell, sign-in lands on landing.path instead of /home', async () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    try {
      meHandler = () =>
        Promise.resolve({
          data: makeCurrentUser({
            landing: {
              intent: 'project_overview',
              path: '/projects/abc/overview',
              resolved_by: 'role_policy',
              home: 'pm',
              home_program: null,
            },
          }),
        });
      mockedAxios.post.mockResolvedValueOnce({ data: { access: 'minted-token' } });

      renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
      const user = userEvent.setup();
      await user.type(screen.getByLabelText('Email'), 'anna@example.com');
      await user.type(screen.getByLabelText('Password'), 'correct-horse');
      await user.click(screen.getByRole('button', { name: 'Sign in' }));

      await waitFor(() => {
        expect(mockNavigate).toHaveBeenCalledWith('/projects/abc/overview', { replace: true });
      });
    } finally {
      act(() => localStorage.removeItem('trueppm.featureFlags'));
    }
  });

  it('sends an admin of a workspace still in first-run setup to /onboarding', async () => {
    meHandler = () => Promise.resolve({ data: makeCurrentUser({ onboarding_required: true }) });
    mockedAxios.post.mockResolvedValueOnce({ data: { access: 'minted-token' } });

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'correct-horse');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/onboarding', { replace: true });
    });
  });

  it('first-run setup sends v1 shell users to /onboarding too, not landing.path', async () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    try {
      meHandler = () => Promise.resolve({ data: makeCurrentUser({ onboarding_required: true }) });
      mockedAxios.post.mockResolvedValueOnce({ data: { access: 'minted-token' } });

      renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
      const user = userEvent.setup();
      await user.type(screen.getByLabelText('Email'), 'anna@example.com');
      await user.type(screen.getByLabelText('Password'), 'correct-horse');
      await user.click(screen.getByRole('button', { name: 'Sign in' }));

      await waitFor(() => {
        expect(mockNavigate).toHaveBeenCalledWith('/onboarding', { replace: true });
      });
    } finally {
      act(() => localStorage.removeItem('trueppm.featureFlags'));
    }
  });

  it('a safe next deep link wins over first-run setup', async () => {
    meHandler = () => Promise.resolve({ data: makeCurrentUser({ onboarding_required: true }) });
    mockedAxios.post.mockResolvedValueOnce({ data: { access: 'minted-token' } });

    renderWithRouter(<LoginPage />, {
      initialEntries: ['/login?next=%2Fprojects%2Fabc%2Frisk'],
    });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'correct-horse');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/projects/abc/risk', { replace: true });
    });
  });

  it('onboarding_required false goes to the role home', async () => {
    meHandler = () =>
      Promise.resolve({
        data: makeCurrentUser({
          onboarding_required: false,
          landing: { intent: 'my_work', path: '/me/work', resolved_by: 'role_policy' },
        }),
      });
    mockedAxios.post.mockResolvedValueOnce({ data: { access: 'minted-token' } });

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'correct-horse');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/home', { replace: true });
    });
  });

  it('completes sign-in and falls back to the root path when the me fetch fails', async () => {
    mockedAxios.post.mockResolvedValueOnce({ data: { access: 'minted-token' } });
    meHandler = () => Promise.reject(new Error('me fetch failed'));

    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'correct-horse');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    // Sign-in still completes — a failed `me` fetch must not block login. There
    // is no landing path to defer to, so navigation falls through to `/`
    // (RootRedirect resolves the real landing once `me` lands in the cache).
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true });
    });

    expect(useAuthStore.getState().accessToken).toBe('minted-token');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(queryClient.getQueryData(['current-user'])).toBeUndefined();
  });

  it('renders one sign-in button per enabled provider, discovered on mount', async () => {
    ssoProviders = [
      { slug: 'keycloak', display_name: 'Keycloak' },
      { slug: 'github', display_name: 'GitHub' },
    ];
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    expect(
      await screen.findByRole('button', { name: 'Continue with Keycloak' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument();
  });

  it('hands off to the provider-scoped RP login endpoint on click', async () => {
    // jsdom's window.location.assign isn't spyable, so replace location for this test.
    const originalLocation = window.location;
    const assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign },
    });
    ssoProviders = [{ slug: 'keycloak', display_name: 'Keycloak' }];
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Continue with Keycloak' }));

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('/api/v1/auth/oidc/login?provider=keycloak'),
    );
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  });

  it('parks a safe ?next= for the SSO round-trip and drops an unsafe one (#3563)', async () => {
    const originalLocation = window.location;
    const assign = vi.fn();
    // `origin` is a prototype getter, so spreading Location drops it and
    // loginRedirectDest's same-origin check would reject every target. Carry it over.
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, origin: originalLocation.origin, assign },
    });
    try {
      ssoProviders = [{ slug: 'keycloak', display_name: 'Keycloak' }];
      sessionStorage.clear();

      const { unmount } = renderWithRouter(<LoginPage />, {
        initialEntries: ['/login?next=%2Fprojects%2Fp1%2Frisk%23r-7'],
      });
      await userEvent.click(await screen.findByRole('button', { name: 'Continue with Keycloak' }));
      expect(
        (JSON.parse(sessionStorage.getItem('tppm.sso.next') ?? '{}') as { next?: string }).next,
      ).toBe('/projects/p1/risk#r-7');
      unmount();

      renderWithRouter(<LoginPage />, { initialEntries: ['/login?next=%2F%2Fevil.example'] });
      await userEvent.click(await screen.findByRole('button', { name: 'Continue with Keycloak' }));
      expect(sessionStorage.getItem('tppm.sso.next')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('shows no SSO section when no provider is configured (password-only install)', async () => {
    ssoProviders = [];
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    // The mount discovery resolves to an empty list, so no provider buttons and
    // no dangling OR divider — just the password form.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- mockedAxios.get is a vi.mocked mock, not a bound method
    await waitFor(() => expect(mockedAxios.get).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Continue with/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('shows no SSO docs link on a non-demo password-only install (#3972)', async () => {
    ssoProviders = [];
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- mockedAxios.get is a vi.mocked mock, not a bound method
    await waitFor(() => expect(mockedAxios.get).toHaveBeenCalled());
    await screen.findByRole('button', { name: 'Sign in' });
    expect(screen.queryByText(/SSO\/OIDC login is supported/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /see the docs/i })).not.toBeInTheDocument();
  });

  it('links Forgot? to the self-service password reset flow (issue 765)', () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    // The control is now a real link into the /forgot-password flow, not a
    // "coming soon" tooltip — self-service reset shipped in issue 765.
    const forgot = screen.getByRole('link', { name: 'Forgot password?' });
    expect(forgot).toHaveAttribute('href', '/forgot-password');
  });

  it('directs new users to their admin instead of a dead signup link', () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    // TruePPM is invite-based; there is no self-service signup, so the footer
    // is honest static copy — not a link to a nonexistent /signup route.
    expect(
      screen.getByText('Need access? Ask your workspace admin to invite you.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /request access/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /request access/i })).not.toBeInTheDocument();
  });

  it('remember-me checkbox toggles', () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const checkbox = screen.getByLabelText('Keep me signed in for 30 days');

    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();
  });

  it('renders the marketing panel with status pill and mini-Gantt on desktop', () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    // The "hidden md:flex" panel is in the DOM even on jsdom — just hidden via CSS.
    // We can still assert on its text content.
    expect(screen.getByText('Schedules that hold under pressure.')).toBeInTheDocument();
    expect(screen.getByText(/CPM v.*live/)).toBeInTheDocument();
  });
});

describe('loginRedirectDest — post-login destination transform', () => {
  it('keeps a board deep link, nested paths and query included (#2061)', () => {
    expect(loginRedirectDest('/projects/abc-123/board')).toBe('/projects/abc-123/board');
    expect(loginRedirectDest('/projects/abc-123/board/anything?view=foo')).toBe(
      '/projects/abc-123/board/anything?view=foo',
    );
  });

  it('passes through other project routes untouched (deep-link preservation)', () => {
    expect(loginRedirectDest('/projects/abc-123/risk')).toBe('/projects/abc-123/risk');
    expect(loginRedirectDest('/projects/abc-123/schedule')).toBe('/projects/abc-123/schedule');
    expect(loginRedirectDest('/projects/abc-123/sprints')).toBe('/projects/abc-123/sprints');
    expect(loginRedirectDest('/projects/abc-123/resources/roster')).toBe(
      '/projects/abc-123/resources/roster',
    );
  });

  it('passes through the root path untouched', () => {
    expect(loginRedirectDest('/')).toBe('/');
  });
});

describe('loginRedirectDest — open redirect hardening (#899)', () => {
  it('rejects a protocol-relative URL (//evil.com)', () => {
    expect(loginRedirectDest('//evil.com/')).toBe('/');
    expect(loginRedirectDest('//evil.com/projects/abc/board')).toBe('/');
  });

  it('rejects a backslash-smuggled URL (/\\evil.com)', () => {
    expect(loginRedirectDest('/\\evil.com')).toBe('/');
    expect(loginRedirectDest('/\\/evil.com')).toBe('/');
  });

  it('rejects an absolute off-origin URL', () => {
    expect(loginRedirectDest('https://evil.com')).toBe('/');
    expect(loginRedirectDest('http://evil.com/projects/abc/board')).toBe('/');
  });

  it('rejects a javascript: scheme', () => {
    expect(loginRedirectDest('javascript:alert(1)')).toBe('/');
  });

  it('passes a normal same-origin relative path through untouched', () => {
    expect(loginRedirectDest('/projects/x/tasks')).toBe('/projects/x/tasks');
  });
});

describe('loginRedirectDest — defers to the landing path (ADR-0129, #1181)', () => {
  it('returns the guarded landing path when there is no safe next', () => {
    expect(loginRedirectDest('', '/me/work')).toBe('/me/work');
    expect(loginRedirectDest('', '/projects/abc/overview')).toBe('/projects/abc/overview');
  });

  it('falls back to / when no landing path is given (legacy behavior)', () => {
    expect(loginRedirectDest('')).toBe('/');
  });

  it('a safe next deep link still wins over the landing path', () => {
    expect(loginRedirectDest('/projects/abc/risk', '/me/work')).toBe('/projects/abc/risk');
  });

  it('an unsafe next falls through to the guarded landing path, not the open redirect', () => {
    expect(loginRedirectDest('//evil.com', '/me/work')).toBe('/me/work');
    expect(loginRedirectDest('https://evil.com', '/projects/abc/overview')).toBe(
      '/projects/abc/overview',
    );
  });

  it('an off-allowlist landing path degrades to My Work', () => {
    expect(loginRedirectDest('', '/portfolio')).toBe('/me/work');
  });
});

describe('LoginPage — read-only demo (ADR-1197 D3, #3926)', () => {
  const HINT = { username: 'demo@trueppm.com', password: 'trueppm-demo' };

  beforeEach(() => {
    editionPayload = { edition: 'community', demo_read_only: true, demo_login_hint: HINT };
    // This block sits outside the main describe, so its beforeEach does not run here.
    mockNavigate.mockClear();
    mockedAxios.post.mockReset();
  });

  it('links to the SSO docs when the demo has no SSO provider (#3972)', async () => {
    ssoProviders = [];
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const link = await screen.findByRole('link', { name: /see the docs/i });
    expect(link).toHaveAttribute('href', 'https://docs.trueppm.com/administration/single-sign-on/');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(screen.queryByRole('button', { name: /Continue with/i })).not.toBeInTheDocument();
  });

  it('shows the provider button, not the docs link, when the demo has a provider (#3972)', async () => {
    ssoProviders = [{ slug: 'keycloak', display_name: 'Keycloak' }];
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    expect(
      await screen.findByRole('button', { name: 'Continue with Keycloak' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /see the docs/i })).not.toBeInTheDocument();
  });

  it('renders nothing demo-related on a server that emits a hint but is not a demo', async () => {
    // Belt-and-braces over the server's own emission gate: a client that printed a
    // credential for any server that emitted one would have no defense of its own.
    editionPayload = { edition: 'community', demo_read_only: false, demo_login_hint: HINT };
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible());
    expect(screen.queryByText(HINT.password)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Explore the demo' })).toBeNull();
  });

  it('renders nothing demo-related when there is no published credential', async () => {
    // Gated on the HINT, never on the mode alone: announcing a demo a visitor has no
    // way into would be worse than silence.
    editionPayload = { edition: 'community', demo_read_only: true, demo_login_hint: null };
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible());
    expect(screen.queryByText('Read-only demo')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Explore the demo' })).toBeNull();
  });

  it('renders the panel note and the credential block with their exact copy', async () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    await waitFor(() => expect(screen.getByText('Read-only demo')).toBeInTheDocument());
    expect(
      screen.getByText(
        'The Schedule is the only interactive part of this demo — drag a task to a new date, or resize its bar to change its duration, and watch the critical path recompute live in your browser. Nothing you do here is saved.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Everything else — boards, backlogs, sprints and resource plans — is real sample data to browse, not to try changes on. You can look, but nothing outside the Schedule responds to what you do.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Read-only demo — one click signs you in to the shared account below. Everyone uses the same account, and nothing you change is saved.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(HINT.username)).toBeInTheDocument();
    expect(screen.getByText(HINT.password)).toBeInTheDocument();
  });

  it('Explore the demo discloses the shared account in its description', async () => {
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });
    const explore = await screen.findByRole('button', { name: 'Explore the demo' });
    // The consent argument (ADR-1197 Amendment 2026-09-26): the click is the decision
    // to proceed only because the disclosure travels with the button.
    expect(explore).toHaveAccessibleDescription(
      'Read-only demo — one click signs you in to the shared account below. Everyone uses the same account, and nothing you change is saved.',
    );
    // The form's own Sign in stays available, and is no longer the primary action.
    expect(screen.getByRole('button', { name: 'Sign in' })).not.toHaveClass('bg-brand-primary');
    expect(explore).toHaveClass('bg-brand-primary');
  });

  it('one click signs in with the published credential and lands on me.landing.path', async () => {
    const user = userEvent.setup();
    mockedAxios.post.mockResolvedValueOnce({ data: { access: 'demo-access' } });
    meHandler = () =>
      Promise.resolve({
        data: makeCurrentUser({
          username: HINT.username,
          landing: {
            intent: 'project_overview',
            path: '/projects/p-1/schedule',
            resolved_by: 'role_policy',
          },
        }),
      });
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    await user.click(await screen.findByRole('button', { name: 'Explore the demo' }));

    // eslint-disable-next-line @typescript-eslint/unbound-method -- mockedAxios.post is a vi.mocked mock, not a bound method
    expect(mockedAxios.post).toHaveBeenCalledWith('/api/v1/auth/token/', {
      username: HINT.username,
      password: HINT.password,
      // Session-only: a shared account must not mint a 30-day cookie unasked.
      remember_me: false,
    });
    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith('/projects/p-1/schedule', { replace: true }),
    );
    expect(useAuthStore.getState().accessToken).toBe('demo-access');
  });

  it('a refused demo sign-in shows demo-specific copy, not the credential error (#4156)', async () => {
    const user = userEvent.setup();
    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), {
        isAxiosError: true,
        response: { status: 401 },
      }),
    );
    vi.spyOn(axios, 'isAxiosError').mockReturnValue(true);
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    const explore = await screen.findByRole('button', { name: 'Explore the demo' });
    await user.click(explore);

    // The visitor never typed a credential, so the copy must not blame one.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The demo is resetting. Wait a minute, then try Explore the demo again.',
    );
    expect(screen.queryByText(/Invalid email or password/)).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
    // Re-enabled, so the visitor can try again.
    expect(explore).toBeEnabled();
    expect(explore).toHaveTextContent('Explore the demo');
    // The (empty) email/password fields are not the visitor's fault here — a demo
    // refusal must not mark them aria-invalid the way a real credential refusal does.
    expect(screen.getByLabelText('Email')).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByLabelText('Password')).toHaveAttribute('aria-invalid', 'false');
  });

  it('a manual sign-in after a refused demo attempt shows the credential copy, not the demo message (#4156)', async () => {
    // Guards the trap this issue calls out by name: a shared mutation must not let
    // one attempt's refusal bleed into a differently-sourced attempt. First the
    // demo button fails (its own 401), then the visitor types their own credentials
    // and fails too — that second alert must read as a credential refusal, not a
    // stale "demo is resetting" left over from the first attempt.
    const user = userEvent.setup();
    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), {
        isAxiosError: true,
        response: { status: 401 },
      }),
    );
    vi.spyOn(axios, 'isAxiosError').mockReturnValue(true);
    renderWithRouter(<LoginPage />, { initialEntries: ['/login'] });

    const explore = await screen.findByRole('button', { name: 'Explore the demo' });
    await user.click(explore);
    expect(await screen.findByRole('alert')).toHaveTextContent('The demo is resetting');

    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), {
        isAxiosError: true,
        response: { status: 401 },
      }),
    );
    await user.type(screen.getByLabelText('Email'), 'anna@example.com');
    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Invalid email or password. You can also sign in with your username.',
      );
    });
    expect(screen.queryByText(/The demo is resetting/)).toBeNull();
  });
});

describe('postLoginLanding — shell v2 front door (#5326)', () => {
  const me = { onboarding_required: false, landing: { path: '/projects/p1/overview' } } as never;

  it('goes to /home under shell v2 on a normal install', () => {
    expect(postLoginLanding(me, true)).toBe('/home');
  });

  it("keeps the read-only demo's curated landing under shell v2", () => {
    expect(postLoginLanding(me, true, true)).toBe('/projects/p1/overview');
  });

  it('still sends a pending workspace to onboarding first, demo or not', () => {
    const pending = { onboarding_required: true, landing: { path: '/x' } } as never;
    expect(postLoginLanding(pending, true, true)).toBe('/onboarding');
  });
});
