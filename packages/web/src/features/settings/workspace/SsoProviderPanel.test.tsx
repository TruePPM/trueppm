import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { AxiosError, type AxiosResponse } from 'axios';
import { SsoProviderPanel } from './SsoProviderPanel';
import type { SsoProvider, SsoTestResult } from '@/hooks/useSso';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

/** A realistic DRF 400 rejection (a real `apiClient` write rejects with an AxiosError). */
function axios400(data: unknown): AxiosError {
  const err = new AxiosError('Request failed with status code 400');
  err.response = { status: 400, data } as AxiosResponse;
  return err;
}

// Controllable mutation handles shared across the mocked useSso hooks.
const h = vi.hoisted(() => ({
  createMutateAsync: vi.fn<(body: unknown) => Promise<unknown>>(),
  updateMutateAsync: vi.fn<(arg: unknown) => Promise<unknown>>(),
  testMutate: vi.fn<(slug: string) => void>(),
  createPending: false,
  updatePending: false,
  testPending: false,
  testData: undefined as SsoTestResult | undefined,
}));

let workspaceRole: number | null = 400;
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { workspace_role: workspaceRole }, isLoading: false }),
}));

vi.mock('@/hooks/useSso', () => ({
  useCreateSsoProvider: () => ({ mutateAsync: h.createMutateAsync, isPending: h.createPending }),
  useUpdateSsoProvider: () => ({ mutateAsync: h.updateMutateAsync, isPending: h.updatePending }),
  useTestSsoConnection: () => ({
    mutate: h.testMutate,
    isPending: h.testPending,
    data: h.testData,
  }),
}));

const KEYCLOAK: SsoProvider = {
  slug: 'keycloak',
  provider: 'openid_connect',
  kind: 'derived',
  display_name: 'Acme SSO',
  enabled: true,
  client_id: 'trueppm-web',
  server_url: 'https://id.acme.io/realms/main',
  github_org: '',
  scopes: ['openid', 'email', 'profile'],
  allowed_email_domains: ['acme.io'],
  auto_create_members: true,
  default_role: 100,
  allow_password_signin: true,
  allow_password_signin_enforced: false,
  secret_set: true,
  linked_account_count: 0,
  locked_out_account_count: 0,
  redirect_uri: 'https://app.acme.io/api/v1/auth/oidc/callback/',
  created_at: '2026-07-11T00:00:00Z',
  updated_at: '2026-07-11T00:00:00Z',
};

function renderPanel(props: Partial<ComponentProps<typeof SsoProviderPanel>> = {}) {
  const onClose = props.onClose ?? vi.fn();
  render(
    <SsoProviderPanel
      mode="add"
      sharedRedirectUri="https://app.example.com/api/v1/auth/oidc/callback/"
      onClose={onClose}
      {...props}
    />,
  );
  return { onClose };
}

beforeEach(() => {
  h.createMutateAsync.mockReset().mockResolvedValue({});
  h.updateMutateAsync.mockReset().mockResolvedValue({});
  h.testMutate.mockReset();
  h.createPending = false;
  h.updatePending = false;
  h.testPending = false;
  h.testData = undefined;
  // jsdom lacks a clipboard by default; the CopyButton writes to it.
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

describe('SsoProviderPanel — Add mode, provider-type switching', () => {
  it('defaults to Keycloak (derived, two fields) and composes the resolved issuer live', async () => {
    const user = userEvent.setup();
    renderPanel();

    expect(screen.getByRole('heading', { name: 'Add provider' })).toBeInTheDocument();
    // Keycloak is derived → Base URL + Realm inputs and a live resolved-issuer strip.
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    expect(screen.getByTestId('resolved-issuer')).toHaveTextContent(
      'https://id.example.com/realms/main',
    );
  });

  it('shows the placeholder strip before a derived issuer can be composed', () => {
    renderPanel();
    expect(screen.getByTestId('resolved-issuer')).toHaveTextContent(
      'Fill the fields above to compose the issuer…',
    );
  });

  it('switches to Generic OIDC (free) — a single Issuer URL field, no resolved strip', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.selectOptions(screen.getByLabelText('Provider type'), 'generic');

    expect(screen.getByLabelText('Issuer URL')).toBeInTheDocument();
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument();
    // free kind has no "Resolved issuer" strip (that is derived-only).
    expect(screen.queryByTestId('resolved-issuer')).not.toBeInTheDocument();
  });

  it('switches to Google (fixed) — a read-only auto-configured issuer, no inputs', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.selectOptions(screen.getByLabelText('Provider type'), 'google');

    expect(screen.getByText('https://accounts.google.com')).toBeInTheDocument();
    expect(screen.getByText('auto')).toBeInTheDocument();
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Issuer URL')).not.toBeInTheDocument();
  });

  it('switches to GitHub (oauth) — OAuth callout, org field, and OAuth scopes', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.selectOptions(screen.getByLabelText('Provider type'), 'github');

    expect(screen.getByText(/GitHub uses OAuth/)).toBeInTheDocument();
    expect(screen.getByLabelText('Organization')).toBeInTheDocument();
    // OAuth providers advertise the GitHub scopes, not the OIDC set.
    expect(screen.getByText('read:user')).toBeInTheDocument();
    expect(screen.getByText('user:email')).toBeInTheDocument();
    expect(screen.queryByText('openid')).not.toBeInTheDocument();
  });

  it('clears type-specific inputs when the provider type changes', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.selectOptions(screen.getByLabelText('Provider type'), 'entra');
    // Entra is derived on a single Tenant ID field; the old Base URL value is gone.
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Tenant ID')).toHaveValue('');
  });

  it('states that the allowed-domains gate does not revoke already-linked accounts, and that a blank list blocks everyone (#3949)', () => {
    renderPanel();
    // The old copy ("Only these domains may sign in via this provider") implied
    // an ongoing access gate; resolve_user's durable-identity path (services.py)
    // never re-checks the domain list once an account is linked, so that phrasing
    // overstated what removing a domain actually does.
    expect(
      screen.queryByText(/^Only these domains may sign in via this provider/),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Gates new account linking and auto-created members only/),
    ).toBeInTheDocument();
    expect(screen.getByText(/no effect on accounts already linked/)).toBeInTheDocument();
    expect(screen.getByText(/deactivate them or remove this provider/)).toBeInTheDocument();
    // Second-order: a blank list fails closed for everyone, stated up front
    // rather than only surfacing as a save-time field error.
    expect(
      screen.getByText(/Leaving this blank blocks everyone from signing in/),
    ).toBeInTheDocument();
  });
});

describe('SsoProviderPanel — save (create)', () => {
  it('creates an OIDC provider with the composed issuer and parsed domains, then closes', async () => {
    const user = userEvent.setup();
    const { onClose } = renderPanel();

    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.type(screen.getByLabelText('Display name'), 'Example SSO');
    await user.type(screen.getByLabelText('Client ID'), 'client-xyz');
    await user.type(screen.getByLabelText('Client secret'), 'sekret');
    await user.type(
      screen.getByLabelText('Allowed email domains'),
      '@Example.com, example.io  example.com',
    );

    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    expect(h.createMutateAsync).toHaveBeenCalledTimes(1);
    const body = h.createMutateAsync.mock.calls[0][0] as Record<string, unknown>;
    expect(body).toMatchObject({
      slug: 'keycloak',
      display_name: 'Example SSO',
      client_id: 'client-xyz',
      client_secret: 'sekret',
      server_url: 'https://id.example.com/realms/main',
      // deduped, lowercased, @-stripped.
      allowed_email_domains: ['example.com', 'example.io'],
    });
    expect(body).not.toHaveProperty('github_org');
    expect(onClose).toHaveBeenCalled();
  });

  it('omits client_secret from the body when left blank (keep the stored secret)', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    const body = h.createMutateAsync.mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty('client_secret');
  });

  it('omits default_role from the body when auto-create is off (#3950)', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    const body = h.createMutateAsync.mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty('default_role');
  });

  it('creates a GitHub OAuth provider with github_org and no server_url', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.selectOptions(screen.getByLabelText('Provider type'), 'github');
    await user.type(screen.getByLabelText('Organization'), '  acme-inc  ');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    const body = h.createMutateAsync.mock.calls[0][0] as Record<string, unknown>;
    expect(body.github_org).toBe('acme-inc');
    expect(body).not.toHaveProperty('server_url');
  });

  it('highlights the offending field inline and keeps the panel open on save failure', async () => {
    // server_url is the composed issuer — the composition inputs feed it, so
    // both the Base URL input and the resolved-issuer strip carry the error.
    h.createMutateAsync.mockRejectedValue(axios400({ server_url: ['Enter a valid URL.'] }));
    const user = userEvent.setup();
    const { onClose } = renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    expect(await screen.findByText('Enter a valid URL.')).toBeInTheDocument();
    expect(screen.getByLabelText('Base URL')).toHaveAttribute('aria-invalid', 'true');
    // The banner points the admin at the highlighted fields, and edits are kept.
    expect(screen.getByText('Please correct the highlighted fields below.')).toBeInTheDocument();
    expect(screen.getByText(/Your entries are kept/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('surfaces the enable-guard (enabled field) error inline on the toggle row', async () => {
    // The object-level serializer rejects enabling a half-configured provider
    // with a field-scoped `enabled` error — it must be shown, not swallowed.
    h.createMutateAsync.mockRejectedValue(
      axios400({ enabled: ['Cannot enable SSO until configured: missing client_id.'] }),
    );
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    expect(
      await screen.findByText('Cannot enable SSO until configured: missing client_id.'),
    ).toBeInTheDocument();
  });

  it('surfaces a server-level (non_field) message in the banner', async () => {
    h.createMutateAsync.mockRejectedValue(
      axios400({ non_field_errors: ['This provider is already configured.'] }),
    );
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    expect(await screen.findByText('This provider is already configured.')).toBeInTheDocument();
  });

  it('falls back to a generic message for an unrecognized error shape', async () => {
    h.createMutateAsync.mockRejectedValue(new Error('network down'));
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not save the provider. Please try again.',
    );
  });

  it('clears a field error as soon as that field is edited', async () => {
    h.createMutateAsync.mockRejectedValue(axios400({ display_name: ['This name is taken.'] }));
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));
    expect(await screen.findByText('This name is taken.')).toBeInTheDocument();
    expect(screen.getByLabelText('Display name')).toHaveAttribute('aria-invalid', 'true');

    await user.type(screen.getByLabelText('Display name'), 'x');
    expect(screen.queryByText('This name is taken.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Display name')).not.toHaveAttribute('aria-invalid');
  });

  it('shows a pending "Saving…" label and disables the primary action', () => {
    h.createPending = true;
    renderPanel();
    const save = screen.getByRole('button', { name: 'Saving…' });
    expect(save).toBeDisabled();
  });
});

describe('SsoProviderPanel — credentials & policy controls', () => {
  it('toggles client-secret visibility between password and text', async () => {
    const user = userEvent.setup();
    renderPanel();
    const secret = screen.getByLabelText('Client secret');
    expect(secret).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: 'Show client secret' }));
    expect(secret).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('button', { name: 'Hide client secret' }));
    expect(secret).toHaveAttribute('type', 'password');
  });

  it('keeps the default-role select visible but disabled while auto-create is off, enabling it when on (#3977)', async () => {
    const user = userEvent.setup();
    renderPanel();
    const select = screen.getByLabelText('Default role for auto-created members');
    expect(select).toBeDisabled();
    expect(select).toHaveAccessibleDescription(/applies only when auto-create members is on/i);
    await user.click(
      screen.getByRole('switch', { name: 'Auto-create members on first SSO sign-in' }),
    );
    expect(screen.getByLabelText('Default role for auto-created members')).toBeEnabled();
  });

  it('shows the stored role, not an unsaved draft, while auto-create is off; draft returns on re-enable (#3977)', async () => {
    const user = userEvent.setup();
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    const toggle = screen.getByRole('switch', { name: 'Auto-create members on first SSO sign-in' });
    const select = screen.getByLabelText('Default role for auto-created members');
    expect(select).toHaveValue('100');
    await user.selectOptions(select, '300');
    await user.click(toggle);
    expect(select).toBeDisabled();
    expect(select).toHaveValue('100');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const arg = h.updateMutateAsync.mock.calls[0][0] as { body: Record<string, unknown> };
    expect(arg.body).not.toHaveProperty('default_role');
    await user.click(toggle);
    expect(screen.getByLabelText('Default role for auto-created members')).toHaveValue('300');
  });

  it('create mode hint does not claim a stored role (#3977)', () => {
    renderPanel();
    expect(
      screen.getByLabelText('Default role for auto-created members'),
    ).toHaveAccessibleDescription(/New members default to Member/);
    expect(screen.queryByText(/Showing the stored role/)).not.toBeInTheDocument();
  });

  it('sends auto_create_members and the chosen default role on save', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(
      screen.getByRole('switch', { name: 'Auto-create members on first SSO sign-in' }),
    );
    await user.selectOptions(
      screen.getByLabelText('Default role for auto-created members'),
      'Admin',
    );
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    const body = h.createMutateAsync.mock.calls[0][0] as Record<string, unknown>;
    expect(body.auto_create_members).toBe(true);
    // ROLE_ADMIN is a number; the select emits Admin.
    expect(typeof body.default_role).toBe('number');
  });

  it('exposes the shared redirect URI read-only and copies it to the clipboard', async () => {
    const user = userEvent.setup();
    renderPanel();
    const uri = screen.getByLabelText('Redirect URI (read-only)');
    expect(uri).toHaveAttribute('readonly');
    expect(uri).toHaveValue('https://app.example.com/api/v1/auth/oidc/callback/');

    await user.click(screen.getByRole('button', { name: 'Copy' }));
    // The write resolves and the button flips to a "Copied" confirmation.
    expect(await screen.findByText('Copied')).toBeInTheDocument();
  });

  it('shows a loading placeholder while the redirect URI is still in flight', () => {
    renderPanel({ sharedRedirectUri: '' });
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByLabelText('Redirect URI (read-only)')).not.toBeInTheDocument();
  });

  it('renders nothing for enforced-SSO in the community edition (#4494)', () => {
    // Per the 2026-06-30 "render nothing" decision at the 0.4 SSO checkpoint:
    // no row, no Enterprise badge, no teaser copy — enforced-SSO is a pure
    // extension-point slot in OSS, not an informational affordance.
    renderPanel();
    expect(screen.queryByText(/Password and SSO sign-in are both allowed/)).not.toBeInTheDocument();
    expect(screen.queryByText('Password sign-in')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /Available in TruePPM Enterprise/i }),
    ).not.toBeInTheDocument();
  });

  it('closes without saving from the Cancel button and the header ✕', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPanel({ onClose });
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Close provider panel' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(h.createMutateAsync).not.toHaveBeenCalled();
  });
});

describe('SsoProviderPanel — Edit mode', () => {
  it('pre-fills the composition fields by decomposing the stored issuer', () => {
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByLabelText('Base URL')).toHaveValue('https://id.acme.io');
    expect(screen.getByLabelText('Realm')).toHaveValue('main');
    expect(screen.getByLabelText('Client ID')).toHaveValue('trueppm-web');
    // The provider type is immutable on edit — rendered as static text, not a select.
    expect(screen.queryByRole('combobox', { name: 'Provider type' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Edit Acme SSO' })).toBeInTheDocument();
  });

  it('falls back to a raw editable Issuer URL when the stored issuer cannot be decomposed', () => {
    renderPanel({
      mode: 'edit',
      existing: { ...KEYCLOAK, server_url: 'https://weird.example.com/no-realms-here' },
    });
    const raw = screen.getByLabelText('Issuer URL');
    expect(raw).toHaveValue('https://weird.example.com/no-realms-here');
    // The decomposed fields are NOT shown in raw mode.
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument();
  });

  it('updates by slug on save, sending the raw issuer edits through', async () => {
    const user = userEvent.setup();
    const { onClose } = renderPanel({ mode: 'edit', existing: KEYCLOAK });
    await user.clear(screen.getByLabelText('Realm'));
    await user.type(screen.getByLabelText('Realm'), 'staging');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(h.updateMutateAsync).toHaveBeenCalledTimes(1);
    const arg = h.updateMutateAsync.mock.calls[0][0] as {
      slug: string;
      body: Record<string, unknown>;
    };
    expect(arg.slug).toBe('keycloak');
    expect(arg.body.server_url).toBe('https://id.acme.io/realms/staging');
    expect(onClose).toHaveBeenCalled();
  });

  it('sends the stored issuer back unchanged when the issuer inputs were not edited', async () => {
    const stored = 'https://id.acme.io/';
    renderPanel({ mode: 'edit', existing: { ...KEYCLOAK, slug: 'generic', server_url: stored } });
    await userEvent.click(screen.getByRole('button', { name: /^save/i }));
    expect(h.updateMutateAsync).toHaveBeenCalledTimes(1);
    const arg = h.updateMutateAsync.mock.calls[0][0] as { body: Record<string, unknown> };
    expect(arg.body.server_url).toBe(stored);
  });

  it('sends the stored issuer when an edited issuer input is restored', async () => {
    const user = userEvent.setup();
    const stored = 'https://id.acme.io/';
    renderPanel({ mode: 'edit', existing: { ...KEYCLOAK, slug: 'generic', server_url: stored } });
    const issuer = screen.getByLabelText('Issuer URL');
    await user.type(issuer, 'x');
    await user.type(issuer, '{Backspace}');
    await user.click(screen.getByRole('button', { name: /^save/i }));
    expect(h.updateMutateAsync).toHaveBeenCalledTimes(1);
    const arg = h.updateMutateAsync.mock.calls[0][0] as { body: Record<string, unknown> };
    expect(arg.body.server_url).toBe(stored);
  });

  it('omits default_role on save when auto-create is off, even though a higher role is stored (#3950)', async () => {
    const user = userEvent.setup();
    // Stored by an Owner (or seed_sso_keycloak) at ADMIN — at/above what the
    // acting admin editing this form may set, and the control that would let
    // them change it is disabled while auto-create is off.
    const noAutoCreate: SsoProvider = {
      ...KEYCLOAK,
      auto_create_members: false,
      default_role: 300,
    };
    renderPanel({ mode: 'edit', existing: noAutoCreate });
    const roleSelect = screen.getByLabelText('Default role for auto-created members');
    expect(roleSelect).toBeDisabled();
    expect(roleSelect).toHaveValue('300');
    expect(
      screen.getByText(/The stored default role is kept but not changed while this is off\./),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(h.updateMutateAsync).toHaveBeenCalledTimes(1);
    const arg = h.updateMutateAsync.mock.calls[0][0] as {
      slug: string;
      body: Record<string, unknown>;
    };
    expect(arg.body).not.toHaveProperty('default_role');
  });

  it('sends default_role once auto-create is turned on during the same edit', async () => {
    const user = userEvent.setup();
    const noAutoCreate: SsoProvider = {
      ...KEYCLOAK,
      auto_create_members: false,
      default_role: 100,
    };
    renderPanel({ mode: 'edit', existing: noAutoCreate });
    await user.click(
      screen.getByRole('switch', { name: 'Auto-create members on first SSO sign-in' }),
    );
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    const arg = h.updateMutateAsync.mock.calls[0][0] as {
      slug: string;
      body: Record<string, unknown>;
    };
    expect(arg.body).toHaveProperty('default_role');
  });

  it('runs a connection test and reports a reachable issuer', async () => {
    h.testData = { ok: true };
    const user = userEvent.setup();
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(h.testMutate).toHaveBeenCalledWith('keycloak');
    expect(screen.getByText('Reachable.')).toBeInTheDocument();
  });

  it('says the client secret was accepted when the probe verified it (#2698)', () => {
    h.testData = { ok: true, client_auth: 'verified', client_auth_code: 'invalid_grant' };
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByText('Reachable.')).toBeInTheDocument();
    expect(screen.getByText(/Client secret accepted/)).toBeInTheDocument();
  });

  it('does not report green for a secret the probe could not verify (#2698)', () => {
    h.testData = { ok: true, client_auth: 'unverified', client_auth_code: 'unknown' };
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByText(/Client secret not verified/)).toBeInTheDocument();
    expect(screen.queryByText(/Client secret accepted/)).not.toBeInTheDocument();
  });

  it('shows a rejected client secret as a failure with the fix (#2698)', () => {
    h.testData = {
      ok: false,
      error: 'client_secret_rejected',
      client_auth: 'rejected',
      client_auth_code: 'invalid_client',
    };
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByText(/Client secret rejected by the identity provider/)).toBeInTheDocument();
    expect(screen.queryByText('Reachable.')).not.toBeInTheDocument();
  });

  it('reports a failed connection test with the server detail', () => {
    h.testData = { ok: false, detail: 'discovery 404' };
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByText('discovery 404')).toBeInTheDocument();
    // No egress-allowlist remedy for an ordinary failure.
    expect(screen.queryByText(/TRUEPPM_EGRESS_ALLOWLISTED_HOSTS/)).not.toBeInTheDocument();
  });

  it('surfaces the egress-allowlist remedy when the SSRF guard blocked the probe (#3947)', () => {
    h.testData = {
      ok: false,
      error: 'provider_unreachable',
      reason: 'egress_blocked',
      detail: "issuer URL blocked by SSRF guard: host 'keycloak.sso.svc.cluster.local'",
    };
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    // The original diagnosis is kept verbatim, not replaced.
    expect(screen.getByText(/blocked by SSRF guard/)).toBeInTheDocument();
    expect(screen.getByText(/TRUEPPM_EGRESS_ALLOWLISTED_HOSTS/)).toBeInTheDocument();
    // #3971: the remedy says this needs a Helm value change + redeploy, not a
    // toggle on this page, and names the other subsystems the allow-list affects.
    expect(screen.getByText(/Helm values/)).toBeInTheDocument();
    expect(screen.getByText(/API redeploy/)).toBeInTheDocument();
    expect(
      screen.getByText(/only after the API and Celery worker pods restart/),
    ).toBeInTheDocument();
    expect(screen.getByText(/personal-access-token verification/)).toBeInTheDocument();
    expect(screen.getByText(/git-link status refresh/)).toBeInTheDocument();
    expect(screen.getByText(/webhook delivery/)).toBeInTheDocument();
    expect(screen.getByText(/SMTP relay checks/)).toBeInTheDocument();
    const advancedLink = screen.getByRole('link', { name: /Advanced configuration reference/ });
    expect(advancedLink).toHaveAttribute(
      'href',
      expect.stringContaining('administration/configuration/advanced'),
    );
    const clusterLink = screen.getByRole('link', { name: /In-cluster identity provider setup/ });
    expect(clusterLink).toHaveAttribute(
      'href',
      expect.stringContaining(
        'administration/single-sign-on#running-the-identity-provider-inside-your-cluster',
      ),
    );
  });

  it('does not show the egress-allowlist remedy for a non-egress failure reason', () => {
    h.testData = { ok: false, error: 'jwks_empty' };
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.queryByText(/TRUEPPM_EGRESS_ALLOWLISTED_HOSTS/)).not.toBeInTheDocument();
  });

  it('exposes a FieldHelp ⓘ on the Test-connection card deep-linking to the SSO docs', async () => {
    const user = userEvent.setup();
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    await user.click(screen.getByRole('button', { name: 'About the Test connection options' }));
    const link = screen.getByRole('link', { name: /Learn more/ });
    expect(link).toHaveAttribute('href', expect.stringContaining('administration/single-sign-on'));
  });

  it('shows a testing-in-progress label and disables the test button while pending', () => {
    h.testPending = true;
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByRole('button', { name: 'Testing…' })).toBeDisabled();
  });

  it('describes the GitHub API probe for an OAuth provider under test', () => {
    const gh: SsoProvider = {
      ...KEYCLOAK,
      slug: 'github',
      provider: 'github',
      kind: 'oauth',
      display_name: 'Acme GitHub',
      server_url: '',
      github_org: 'acme-inc',
      scopes: ['read:user', 'user:email'],
    };
    renderPanel({ mode: 'edit', existing: gh });
    expect(screen.getByText(/Checks that GitHub's API is reachable/)).toBeInTheDocument();
    // The org field is pre-filled from the stored provider.
    expect(screen.getByLabelText('Organization')).toHaveValue('acme-inc');
  });

  it('hides the Test-connection section in Add mode (nothing saved to probe)', () => {
    renderPanel();
    expect(screen.queryByText('Test connection')).not.toBeInTheDocument();
  });

  it('exposes a FieldHelp ⓘ on the Provider type field deep-linking to the SSO docs (#2266)', async () => {
    const user = userEvent.setup();
    renderPanel();

    const trigger = screen.getByRole('button', { name: /About the Provider type options/i });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog', { name: /Provider type/i });
    const learnMore = within(dialog).getByRole('link', { name: /Learn more/i });
    expect(learnMore).toHaveAttribute('href', expect.stringContaining('single-sign-on'));
  });

  it('titles the panel from the provider type when the stored display name is blank', () => {
    renderPanel({ mode: 'edit', existing: { ...KEYCLOAK, display_name: '' } });
    expect(screen.getByRole('heading', { name: 'Edit Keycloak' })).toBeInTheDocument();
  });
});

describe('SsoProviderPanel — raw-issuer fallback editing', () => {
  const RAW: SsoProvider = { ...KEYCLOAK, server_url: 'https://weird.example.com/no-realms' };

  it('sends the edited raw issuer, trimmed of its trailing slashes', async () => {
    const user = userEvent.setup();
    renderPanel({ mode: 'edit', existing: RAW });
    const raw = screen.getByLabelText('Issuer URL');
    await user.clear(raw);
    await user.type(raw, '  https://id.acme.io/oidc//  ');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    const arg = h.updateMutateAsync.mock.calls[0][0] as {
      slug: string;
      body: Record<string, unknown>;
    };
    expect(arg.body.server_url).toBe('https://id.acme.io/oidc');
  });

  it('clears the server_url error as soon as the raw issuer is edited', async () => {
    h.updateMutateAsync.mockRejectedValue(axios400({ server_url: ['Enter a valid URL.'] }));
    const user = userEvent.setup();
    renderPanel({ mode: 'edit', existing: RAW });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByText('Enter a valid URL.')).toBeInTheDocument();
    expect(screen.getByLabelText('Issuer URL')).toHaveAttribute('aria-invalid', 'true');

    await user.type(screen.getByLabelText('Issuer URL'), 'x');
    expect(screen.queryByText('Enter a valid URL.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Issuer URL')).not.toHaveAttribute('aria-invalid');
  });
});

describe('SsoProviderPanel — GitHub org restriction', () => {
  it('sends an empty github_org when the optional org field is left blank', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.selectOptions(screen.getByLabelText('Provider type'), 'github');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    const body = h.createMutateAsync.mock.calls[0][0] as Record<string, unknown>;
    expect(body.github_org).toBe('');
  });

  it('highlights the Organization input when the server rejects github_org', async () => {
    h.createMutateAsync.mockRejectedValue(axios400({ github_org: ['No such organization.'] }));
    const user = userEvent.setup();
    renderPanel();
    await user.selectOptions(screen.getByLabelText('Provider type'), 'github');
    await user.type(screen.getByLabelText('Organization'), 'nope-inc');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    expect(await screen.findByText('No such organization.')).toBeInTheDocument();
    const org = screen.getByLabelText('Organization');
    expect(org).toHaveAttribute('aria-invalid', 'true');
    expect(org).toHaveAttribute('aria-describedby');
  });

  it('clears the github_org error when the Organization field is edited', async () => {
    h.createMutateAsync.mockRejectedValue(axios400({ github_org: ['No such organization.'] }));
    const user = userEvent.setup();
    renderPanel();
    await user.selectOptions(screen.getByLabelText('Provider type'), 'github');
    await user.type(screen.getByLabelText('Organization'), 'nope-inc');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));
    expect(await screen.findByText('No such organization.')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Organization'), '2');
    expect(screen.queryByText('No such organization.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Organization')).not.toHaveAttribute('aria-invalid');
  });
});

describe('SsoProviderPanel — enable toggle', () => {
  it('sends enabled:true once the provider is switched on', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('switch', { name: 'Enable this SSO provider' }));
    await user.click(screen.getByRole('button', { name: 'Add provider' }));

    const body = h.createMutateAsync.mock.calls[0][0] as Record<string, unknown>;
    expect(body.enabled).toBe(true);
  });

  it('clears the enable-guard error when the admin toggles the provider back off', async () => {
    h.createMutateAsync.mockRejectedValue(
      axios400({ enabled: ['Cannot enable SSO until configured: missing client_id.'] }),
    );
    const user = userEvent.setup();
    renderPanel();
    const toggle = screen.getByRole('switch', { name: 'Enable this SSO provider' });
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Add provider' }));
    expect(
      await screen.findByText('Cannot enable SSO until configured: missing client_id.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('switch', { name: 'Enable this SSO provider' }));
    expect(
      screen.queryByText('Cannot enable SSO until configured: missing client_id.'),
    ).not.toBeInTheDocument();
  });

  it('leaves an unrelated field error standing when a different field is edited', async () => {
    // clearError(key) is a no-op on the field map when that key carries no
    // message — only the banner goes away, the highlighted field stays flagged.
    h.createMutateAsync.mockRejectedValue(axios400({ server_url: ['Enter a valid URL.'] }));
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByLabelText('Base URL'), 'https://id.example.com');
    await user.type(screen.getByLabelText('Realm'), 'main');
    await user.click(screen.getByRole('button', { name: 'Add provider' }));
    expect(await screen.findByText('Enter a valid URL.')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Display name'), 'Acme');
    expect(screen.queryByRole('alert', { name: '' })).not.toHaveTextContent(
      'Please correct the highlighted fields below.',
    );
    expect(screen.getByText('Enter a valid URL.')).toBeInTheDocument();
    expect(screen.getByLabelText('Base URL')).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('SsoProviderPanel — connection-test result variants', () => {
  it('falls back to the error field when the server sends no detail', () => {
    h.testData = { ok: false, error: 'dns failure' };
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByText('dns failure')).toBeInTheDocument();
  });

  it('falls back to a generic "Not reachable." when neither detail nor error is set', () => {
    h.testData = { ok: false };
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByText('Not reachable.')).toBeInTheDocument();
  });

  it('reports nothing before a test has been run', () => {
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.queryByText('Reachable.')).not.toBeInTheDocument();
    expect(screen.queryByText('Not reachable.')).not.toBeInTheDocument();
  });
});

describe('SsoProviderPanel — copy confirmation lifetime', () => {
  it('reverts the Copy button from its confirmation after two seconds', async () => {
    vi.useFakeTimers();
    try {
      renderPanel();
      // fireEvent (not userEvent) so the click is synchronous under fake timers;
      // the clipboard write resolves on a microtask, which the act() flushes.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
        await Promise.resolve();
      });
      expect(screen.getByRole('button', { name: /Copied/ })).toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
      });
      expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
      expect(screen.queryByText('Copied')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SsoProviderPanel — default role ceiling (#3673)', () => {
  afterEach(() => {
    workspaceRole = 400;
  });

  it('offers Admin to a workspace Owner', () => {
    renderPanel({ mode: 'edit', existing: KEYCLOAK });
    expect(screen.getByRole('option', { name: 'Admin' })).toBeEnabled();
  });

  it('disables Admin for an Admin, and does not resubmit a stored Admin', async () => {
    workspaceRole = 300;
    const user = userEvent.setup();
    renderPanel({
      mode: 'edit',
      existing: { ...KEYCLOAK, auto_create_members: true, default_role: 300 },
    });
    expect(screen.getByRole('option', { name: 'Admin' })).toBeDisabled();
    expect(screen.getByText(/Only a workspace Owner can set Admin\./)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const arg = h.updateMutateAsync.mock.calls[0][0] as { body: Record<string, unknown> };
    expect(arg.body).not.toHaveProperty('default_role');
  });

  it('sends a stored Admin when auto-create is turned on, so the server can refuse it', async () => {
    workspaceRole = 300;
    const user = userEvent.setup();
    renderPanel({
      mode: 'edit',
      existing: { ...KEYCLOAK, auto_create_members: false, default_role: 300 },
    });
    await user.click(
      screen.getByRole('switch', { name: 'Auto-create members on first SSO sign-in' }),
    );
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const arg = h.updateMutateAsync.mock.calls[0][0] as { body: Record<string, unknown> };
    expect(arg.body).toMatchObject({ auto_create_members: true, default_role: 300 });
  });
});
