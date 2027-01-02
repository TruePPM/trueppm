import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ConnectedAccountsPage } from './ConnectedAccountsPage';
import { registry } from '@/lib/widget-registry';
import type { IntegrationCredentialSummary } from '@/hooks/useIntegrationCredentials';

interface HookReturn {
  credentials: IntegrationCredentialSummary[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => unknown;
}

const useIntegrationCredentials = vi.fn<() => HookReturn>();
const upsertMutate = vi.fn();
const revokeMutate = vi.fn();

/**
 * In-flight state per mutation. Each dialog/button swaps its label and disables
 * itself while its own write is pending, so the cases below flip exactly one
 * flag to assert that pending affordance in isolation.
 */
const pending = {
  upsert: false,
  revoke: false,
  sync: false,
  disconnect: false,
  setPoll: false,
};

vi.mock('@/hooks/useIntegrationCredentials', () => ({
  useIntegrationCredentials: () => useIntegrationCredentials(),
  useUpsertIntegrationCredential: () => ({
    mutate: upsertMutate,
    isPending: pending.upsert,
    isError: false,
  }),
  useRevokeIntegrationCredential: () => ({
    mutate: revokeMutate,
    isPending: pending.revoke,
  }),
}));

// The "Available sources" section (#1420/#1421) reads each source's connection
// state + cached items through these hooks and writes through the connect / sync
// / disconnect mutations. Mock the whole module so the section renders
// deterministically without touching apiClient; the dedicated section tests below
// drive each hook per-state.
import type { ExternalWorkItem } from '@/hooks/useExternalConnection';
import type { ExternalSyncOutcome } from '@/features/integrations/syncOutcome';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

interface ConnReturn {
  connection: {
    account_email: string;
    base_url?: string;
    status?: string;
    last_synced_at: string | null;
    /** Background-poll opt-in (#3104). Optional so every pre-#3104 fixture below
     *  still stands for "a connection that never opted in". */
    poll_enabled?: boolean;
    /** Last pull's outcome (#2925). Optional here so the pre-#2925 fixtures
     *  below keep standing for "a connection with no outcome recorded". */
    last_sync?: ExternalSyncOutcome | null;
  } | null;
  isConnected: boolean;
  isLoading: boolean;
}
const useExternalConnection = vi.fn<(source: string, enabled?: boolean) => ConnReturn>();
const useExternalItems = vi.fn<() => { items: ExternalWorkItem[]; isLoading: boolean }>();
const syncMutate = vi.fn();
const disconnectMutate = vi.fn();
const connectMutate = vi.fn();
const setPollMutate = vi.fn();
const setReadTimeMutate = vi.fn();
const awaitFirstRead = vi.fn<(source: string, waiting: boolean) => void>();
vi.mock('@/hooks/useExternalConnection', () => ({
  useExternalConnection: (source: string, enabled?: boolean) =>
    useExternalConnection(source, enabled),
  useExternalItems: () => useExternalItems(),
  useSyncExternalSource: () => ({ mutate: syncMutate, isPending: pending.sync }),
  useDisconnectExternalSource: () => ({ mutate: disconnectMutate, isPending: pending.disconnect }),
  useConnectExternalSource: () => ({ mutate: connectMutate, isPending: false }),
  useSetExternalPoll: () => ({ mutate: setPollMutate, isPending: pending.setPoll }),
  useSetExternalReadTime: () => ({ mutate: setReadTimeMutate, isPending: false }),
  useAwaitFirstRead: (source: string, waiting: boolean) => awaitFirstRead(source, waiting),
  extractConnectionError: (_err: unknown, fallback: string) => fallback,
}));

const NOT_CONNECTED: ConnReturn = {
  connection: null,
  isConnected: false,
  isLoading: false,
};

// Relative to test-run time (not a fixed date) so freshness/staleness assertions
// stay correct regardless of when the suite runs — see #1910.
const FIVE_MINUTES_AGO = new Date(Date.now() - 5 * 60 * 1000).toISOString();
const THREE_DAYS_AGO = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

const CONNECTED_JIRA: ConnReturn = {
  connection: {
    account_email: 'p.patel@acme.com',
    base_url: 'https://acme.atlassian.net',
    status: 'connected',
    last_synced_at: FIVE_MINUTES_AGO,
  },
  isConnected: true,
  isLoading: false,
};

const CONNECTED_JIRA_STALE: ConnReturn = {
  connection: {
    account_email: 'p.patel@acme.com',
    base_url: 'https://acme.atlassian.net',
    status: 'connected',
    last_synced_at: THREE_DAYS_AGO,
  },
  isConnected: true,
  isLoading: false,
};

const CONNECTED_JIRA_AUTH_FAILED: ConnReturn = {
  connection: {
    account_email: 'p.patel@acme.com',
    base_url: 'https://acme.atlassian.net',
    status: 'auth_failed',
    last_synced_at: THREE_DAYS_AGO,
  },
  isConnected: true,
  isLoading: false,
};

const CONNECTED_JIRA_INVALID_FILTER: ConnReturn = {
  connection: {
    account_email: 'p.patel@acme.com',
    base_url: 'https://acme.atlassian.net',
    status: 'invalid_filter',
    last_synced_at: THREE_DAYS_AGO,
  },
  isConnected: true,
  isLoading: false,
};

// Last-pull outcomes (#2925). The base is a complete pull; the two below it flip
// exactly one thing so each assertion isolates the state it names.
const PULL_COMPLETE: ExternalSyncOutcome = {
  at: FIVE_MINUTES_AGO,
  ok: true,
  reason: '',
  fetched: 12,
  stored: 12,
  total_available: 12,
  truncated: false,
};

function connectedWithOutcome(last_sync: ExternalSyncOutcome): ConnReturn {
  return {
    connection: { ...CONNECTED_JIRA.connection!, last_sync },
    isConnected: true,
    isLoading: false,
  };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/me/settings/connected-accounts']}>
        <ConnectedAccountsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const EMPTY_LIST = [
  {
    provider: 'gitlab',
    name: 'GitLab',
    exists: false,
    base_url: '',
    created_at: null,
    updated_at: null,
    last_used_at: null,
    expires_at: null,
    requires_credential: true,
  },
  {
    provider: 'github',
    name: 'GitHub',
    exists: false,
    base_url: '',
    created_at: null,
    updated_at: null,
    last_used_at: null,
    expires_at: null,
    requires_credential: true,
  },
  {
    provider: 'generic',
    name: 'Generic',
    exists: false,
    base_url: '',
    created_at: null,
    updated_at: null,
    last_used_at: null,
    expires_at: null,
    requires_credential: false,
  },
];

beforeEach(() => {
  pending.upsert = false;
  pending.revoke = false;
  pending.sync = false;
  pending.disconnect = false;
  pending.setPoll = false;
  setPollMutate.mockReset();
  upsertMutate.mockReset();
  revokeMutate.mockReset();
  syncMutate.mockReset();
  disconnectMutate.mockReset();
  connectMutate.mockReset();
  useExternalConnection.mockReset();
  useExternalConnection.mockReturnValue(NOT_CONNECTED);
  useExternalItems.mockReset();
  useExternalItems.mockReturnValue({ items: [], isLoading: false });
});

describe('ConnectedAccountsPage', () => {
  it('renders skeleton while loading', () => {
    useIntegrationCredentials.mockReturnValue({
      credentials: [],
      isLoading: true,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    expect(screen.getByLabelText(/Loading connected accounts/i)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'Connected accounts' }),
    ).toBeInTheDocument();
  });

  it('renders an error state with retry', () => {
    const refetch = vi.fn();
    useIntegrationCredentials.mockReturnValue({
      credentials: [],
      isLoading: false,
      error: new Error('boom'),
      refetch,
    });
    renderPage();
    expect(screen.getByText(/Couldn't load connected accounts/i)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'Connected accounts' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(refetch).toHaveBeenCalled();
  });

  it('renders one section per provider plus the empty-state hint', () => {
    useIntegrationCredentials.mockReturnValue({
      credentials: EMPTY_LIST,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    // One heading per provider — scoped to the credentials list so the
    // "Available sources" section's own GitHub card doesn't collide (#1420).
    const credentials = within(screen.getByRole('list', { name: 'Integration providers' }));
    expect(credentials.getByRole('heading', { name: /GitLab/i })).toBeInTheDocument();
    expect(credentials.getByRole('heading', { name: /GitHub/i })).toBeInTheDocument();
    expect(credentials.getByRole('heading', { name: /Generic/i })).toBeInTheDocument();
    // Empty-state hint is visible when no providers are connected.
    expect(screen.getByText(/Why connect an account/i)).toBeInTheDocument();
    // Generic provider shows the "no credential needed" copy and no Connect button.
    expect(screen.getByText(/No credential needed/i)).toBeInTheDocument();
  });

  it('opens connect dialog and submits an upsert', async () => {
    useIntegrationCredentials.mockReturnValue({
      credentials: EMPTY_LIST,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    const connectButtons = screen.getAllByRole('button', { name: /^Connect$/ });
    // GitLab is the first provider; click its Connect.
    fireEvent.click(connectButtons[0]);
    const tokenInput = await screen.findByLabelText(/Personal access token/i);
    fireEvent.change(tokenInput, { target: { value: 'glpat-fake' } });
    // The dialog's submit button shares the "Connect" label with the unconnected
    // sections in the page background; scope the click to the dialog.
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Connect$/ }));
    await waitFor(() =>
      expect(upsertMutate).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'gitlab', secret: 'glpat-fake' }),
        expect.any(Object),
      ),
    );
  });

  it('shows Rotate + Revoke buttons when a credential exists', () => {
    useIntegrationCredentials.mockReturnValue({
      credentials: [
        {
          ...EMPTY_LIST[1],
          exists: true,
          base_url: 'https://github.example.com',
          created_at: '2026-04-15T10:00:00Z',
          updated_at: '2026-04-15T10:00:00Z',
          last_used_at: '2026-05-20T14:00:00Z',
        },
        EMPTY_LIST[0],
        EMPTY_LIST[2],
      ],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    const { container } = renderPage();
    const githubCard = container.querySelector('#provider-github');
    expect(githubCard).not.toBeNull();
    const card = within(githubCard as HTMLElement);
    expect(card.getByText('Connected')).toBeInTheDocument();
    expect(card.getByRole('button', { name: /Rotate/i })).toBeInTheDocument();
    expect(card.getByRole('button', { name: /Revoke/i })).toBeInTheDocument();
    expect(card.getByText(/https:\/\/github\.example\.com/)).toBeInTheDocument();
  });

  it('confirms revoke before deleting', async () => {
    useIntegrationCredentials.mockReturnValue({
      credentials: [
        {
          ...EMPTY_LIST[1],
          exists: true,
          created_at: '2026-04-15T10:00:00Z',
        },
        EMPTY_LIST[0],
        EMPTY_LIST[2],
      ],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    const { container } = renderPage();
    const githubCard = container.querySelector('#provider-github') as HTMLElement;
    const card = within(githubCard);
    fireEvent.click(card.getByRole('button', { name: /Revoke/i }));
    expect(await screen.findByText(/Revoke GitHub credential\?/i)).toBeInTheDocument();
    // Cancelling the dialog should not call revoke.
    fireEvent.click(screen.getByRole('button', { name: /Keep credential/i }));
    expect(revokeMutate).not.toHaveBeenCalled();
    // Re-opening and confirming should call revoke with the correct provider.
    fireEvent.click(card.getByRole('button', { name: /Revoke/i }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Revoke$/ }));
    await waitFor(() =>
      expect(revokeMutate).toHaveBeenCalledWith({ provider: 'github' }, expect.any(Object)),
    );
  });

  it('exposes a hash anchor target per provider', () => {
    useIntegrationCredentials.mockReturnValue({
      credentials: EMPTY_LIST,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    const { container } = renderPage();
    expect(container.querySelector('#provider-gitlab')).not.toBeNull();
    expect(container.querySelector('#provider-github')).not.toBeNull();
    expect(container.querySelector('#provider-generic')).not.toBeNull();
  });
});

describe('ConnectedAccountsPage — Available sources (#1420)', () => {
  beforeEach(() => {
    useIntegrationCredentials.mockReturnValue({
      credentials: EMPTY_LIST,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
  });

  it('renders the section, trust badges, and a card per registry source', () => {
    renderPage();
    expect(screen.getByRole('region', { name: /Available sources/i })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: /Trust guarantees/i })).toBeInTheDocument();
    const sources = within(screen.getByRole('list', { name: 'External task sources' }));
    expect(sources.getByRole('heading', { name: /Jira/i })).toBeInTheDocument();
    expect(sources.getByRole('heading', { name: /GitHub/i })).toBeInTheDocument();
  });

  it('shows Connect on an available source and a gated "Coming soon" on a coming_soon one', () => {
    useExternalConnection.mockReturnValue(NOT_CONNECTED);
    renderPage();
    // jira is available-but-not-connected → an interactive Connect button (#1421).
    const jira = within(document.getElementById('source-jira') as HTMLElement);
    expect(jira.getByRole('button', { name: /^Connect$/ })).toBeInTheDocument();
    // github is coming_soon → non-interactive "Coming soon", never a control.
    const github = within(document.getElementById('source-github') as HTMLElement);
    expect(github.getByText(/Coming soon/i)).toBeInTheDocument();
    expect(github.queryByRole('button')).toBeNull();
    expect(github.queryByRole('link')).toBeNull();
  });

  it('opens the PAT connect wizard from the Connect button', async () => {
    useExternalConnection.mockReturnValue(NOT_CONNECTED);
    renderPage();
    const jira = within(document.getElementById('source-jira') as HTMLElement);
    fireEvent.click(jira.getByRole('button', { name: /^Connect$/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /Connect Jira/i })).toBeInTheDocument();
    // The credential step (not an OAuth redirect) — site URL + email + token.
    expect(within(dialog).getByLabelText(/Site URL/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Account email/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/API token/i)).toBeInTheDocument();
  });

  it('shows "Active", the linked account, and manage actions when connected', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.getByText('Active')).toBeInTheDocument();
    expect(card.getByText(/Linked as p\.patel@acme\.com/i)).toBeInTheDocument();
    // "Manage" collapses inline (ADR-0313): Sync now + Disconnect on the card.
    expect(card.getByRole('button', { name: /Sync now/i })).toBeInTheDocument();
    expect(card.getByRole('button', { name: /^Disconnect$/i })).toBeInTheDocument();
  });

  it('triggers a sync from "Sync now"', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /Sync now/i }));
    expect(syncMutate).toHaveBeenCalled();
  });

  it('confirms before disconnecting', async () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    // Open the confirm, then cancel — no disconnect call.
    fireEvent.click(card.getByRole('button', { name: /^Disconnect$/i }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/Disconnect Jira\?/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /Keep connected/i }));
    expect(disconnectMutate).not.toHaveBeenCalled();
    // Re-open and confirm.
    fireEvent.click(card.getByRole('button', { name: /^Disconnect$/i }));
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: /^Disconnect$/i }));
    expect(disconnectMutate).toHaveBeenCalled();
  });

  describe('reading the time you log in Jira (#5673)', () => {
    const jira = (over: Record<string, unknown>): ConnReturn => ({
      ...CONNECTED_JIRA,
      connection: { ...CONNECTED_JIRA.connection, ...over } as ConnReturn['connection'],
    });
    const card = (conn: ConnReturn) => {
      useExternalConnection.mockImplementation((source: string) =>
        source === 'jira' ? conn : NOT_CONNECTED,
      );
      renderPage();
      return within(document.getElementById('source-jira') as HTMLElement);
    };
    const toggle = { name: 'Show the time you log in Jira' };

    const searchAnchors = () =>
      document.querySelectorAll('[data-settings-field="Show the time you log in Jira"]');

    it('lets settings search land on Connect before Jira is connected', () => {
      const jiraCard = card(NOT_CONNECTED);
      expect(searchAnchors()).toHaveLength(1);
      expect(searchAnchors()[0]).toContainElement(
        jiraCard.getByRole('button', { name: /^Connect/ }),
      );
    });

    it('moves that landing place onto the switch once Jira is connected', () => {
      const jiraCard = card(jira({ read_time: false, time_status: null }));
      expect(searchAnchors()).toHaveLength(1);
      expect(searchAnchors()[0]).toContainElement(jiraCard.getByRole('switch', toggle));
    });

    it('offers nothing on a server that does not send the field', () => {
      expect(card(CONNECTED_JIRA).queryByRole('switch', toggle)).not.toBeInTheDocument();
    });

    it.each([
      ['on with no read yet', { read_time: true, time_status: null }, true],
      ['on with a read that ended', { read_time: true, time_status: 'ok' }, false],
      ['off', { read_time: false, time_status: null }, false],
    ])('waits for the first read only when it is %s', (_when, over, waiting) => {
      card(jira(over));
      expect(awaitFirstRead).toHaveBeenLastCalledWith('jira', waiting);
    });

    it('is off until turned on, and says only your own worklogs are read', () => {
      const jiraCard = card(jira({ read_time: false, time_status: null }));
      expect(jiraCard.getByText(/Only worklogs you wrote are read/)).toBeInTheDocument();
      const control = jiraCard.getByRole('switch', toggle);
      expect(control).toHaveAttribute('aria-checked', 'false');
      fireEvent.click(control);
      expect(setReadTimeMutate).toHaveBeenCalledWith(true, expect.anything());
    });

    it('says what turning it off does, before and after', () => {
      setReadTimeMutate.mockImplementationOnce((_next: boolean, options: { onSuccess(): void }) =>
        act(() => options.onSuccess()),
      );
      const jiraCard = card(jira({ read_time: true, time_status: 'ok' }));
      expect(jiraCard.getByText(/Turning this off removes Jira time/)).toBeInTheDocument();
      fireEvent.click(jiraCard.getByRole('switch', toggle));
      expect(setReadTimeMutate).toHaveBeenCalledWith(false, expect.anything());
      expect(
        jiraCard.getByText(/Jira time leaves the weeks you haven’t submitted/),
      ).toBeInTheDocument();
    });

    it('offers Reconnect when Jira refused the token for time alone', () => {
      const jiraCard = card(jira({ read_time: true, time_status: 'auth_failed' }));
      expect(jiraCard.getByText(/Jira refused your token/)).toBeInTheDocument();
      expect(jiraCard.getByRole('button', { name: 'Reconnect for time' })).toBeInTheDocument();
    });

    it('treats a status it does not know as a problem', () => {
      const jiraCard = card(jira({ read_time: true, time_status: 'something_new' }));
      expect(jiraCard.getByText(/couldn’t be read/)).toBeInTheDocument();
    });

    it('says in the disconnect confirmation what happens to the weeks', async () => {
      const jiraCard = card(jira({ read_time: true, time_status: 'ok' }));
      fireEvent.click(jiraCard.getByRole('button', { name: /^Disconnect$/ }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('Submitted and approved weeks keep it.');
    });
  });

  it('previews recently-pulled items on the connected card', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    useExternalItems.mockReturnValue({
      items: [
        {
          id: 'i1',
          source_key: 'jira',
          external_id: 'RIV-482',
          external_url: 'https://acme.atlassian.net/browse/RIV-482',
          title: 'API gateway returns 502 under load',
          external_status: 'In progress',
          display_bucket: 'in_progress',
          last_synced_at: '2026-05-20T14:00:00Z',
        },
      ],
      isLoading: false,
    });
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.getByText('RIV-482')).toBeInTheDocument();
    expect(card.getByText(/API gateway returns 502/i)).toBeInTheDocument();
    expect(card.getByRole('link', { name: /Open RIV-482 in Jira/i })).toBeInTheDocument();
  });

  it('renders an auth_failed Reconnect banner and reopens the connect flow', async () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA_AUTH_FAILED : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    const banner = card.getByRole('status');
    expect(banner).toHaveTextContent(/needs reauthorization/i);
    expect(banner).toHaveAttribute('aria-live', 'polite');

    // A stale last_synced_at is also true on this fixture, but the auth_failed
    // banner takes precedence — no separate staleness note.
    expect(card.queryByText(/^Last synced/i)).not.toBeInTheDocument();

    // "Reconnect" reuses the same PAT wizard as the initial Connect — no new flow.
    fireEvent.click(card.getByRole('button', { name: 'Reconnect' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /Connect Jira/i })).toBeInTheDocument();
  });

  it('renders an invalid_filter banner naming the filter, not the token (#2888)', async () => {
    // The credential is fine; the saved filter can no longer be scoped to the
    // selected projects, so the worker refuses to pull rather than pull wider.
    // Saying "needs reauthorization" here would send the user to re-issue a
    // working token and watch nothing change.
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA_INVALID_FILTER : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    const banner = card.getByRole('status');
    expect(banner).toHaveTextContent(/saved filter or project keys are no longer valid/i);
    expect(banner).not.toHaveTextContent(/reauthorization/i);

    // Same remedy as auth_failed — the wizard re-submits the filter.
    fireEvent.click(card.getByRole('button', { name: 'Update filter' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /Connect Jira/i })).toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // Last-pull outcome (#2925)
  // -------------------------------------------------------------------------

  it('states the pulled count, so "synced 5m ago" is about the pull not the clock', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? connectedWithOutcome(PULL_COMPLETE) : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.getByText(/12 items pulled/)).toBeInTheDocument();
    // A complete pull claims no cap.
    expect(card.queryByText(/Showing the first/)).not.toBeInTheDocument();
  });

  it('says the list is only the first N when a cap truncated the pull, and opens the filter', async () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira'
        ? connectedWithOutcome({
            ...PULL_COMPLETE,
            fetched: 100,
            stored: 100,
            total_available: 412,
            truncated: true,
          })
        : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    const note = card.getByRole('note');
    expect(note).toHaveTextContent('Showing the first 100 of 412 items assigned to you.');
    // A truncated pull SUCCEEDED — never dressed as a broken connection.
    expect(card.queryByRole('status')).not.toBeInTheDocument();

    // The remedy it names has a control (rule 337).
    fireEvent.click(card.getByRole('button', { name: 'Change filter' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /Connect Jira/i })).toBeInTheDocument();
  });

  it('names a failed pull on a still-connected source, with no misleading Reconnect', () => {
    // `unreachable` leaves status `connected` — an unreachable host is not an
    // auth problem, and offering Reconnect would have the user re-issue a
    // working token.
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira'
        ? connectedWithOutcome({
            ...PULL_COMPLETE,
            ok: false,
            reason: 'unreachable',
            fetched: 0,
            stored: 0,
            total_available: null,
          })
        : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    // Same live-region contract as the two rungs above it (rule 337).
    const banner = card.getByRole('status');
    expect(banner).toHaveTextContent(/Couldn't reach Jira on the last sync/);
    expect(banner).toHaveAttribute('aria-live', 'polite');
    expect(card.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
  });

  it('offers Reconnect on the one failure the connect wizard actually fixes', async () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira'
        ? connectedWithOutcome({
            ...PULL_COMPLETE,
            ok: false,
            reason: 'credential_unreadable',
            fetched: 0,
            stored: 0,
            total_available: null,
          })
        : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.getByRole('status')).toHaveTextContent(/could not be read/);
    fireEvent.click(card.getByRole('button', { name: 'Reconnect' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /Connect Jira/i })).toBeInTheDocument();
  });

  it('shows a quiet "Last synced … ago" note for a stale connection', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA_STALE : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.getByText(/^Last synced 3d ago$/)).toBeInTheDocument();
    expect(card.queryByRole('status')).not.toBeInTheDocument();
  });

  it('renders neither banner nor staleness note for a healthy, fresh connection', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.queryByRole('status')).not.toBeInTheDocument();
    expect(card.queryByText(/^Last synced/i)).not.toBeInTheDocument();
    expect(card.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
  });

  it('fetches connection state only for available sources', () => {
    renderPage();
    // jira is available → fetch enabled; github is coming_soon → not fetched.
    expect(useExternalConnection).toHaveBeenCalledWith('jira', true);
    expect(useExternalConnection).toHaveBeenCalledWith('github', false);
  });

  it('renders a skeleton (not a status pill) while an available source loads', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? { connection: null, isConnected: false, isLoading: true } : NOT_CONNECTED,
    );
    renderPage();
    const jira = within(document.getElementById('source-jira') as HTMLElement);
    expect(jira.queryByText('Active')).toBeNull();
    expect(jira.queryByText(/Coming soon/i)).toBeNull();
  });

  it('exposes a hash anchor target per source', () => {
    renderPage();
    expect(document.getElementById('source-jira')).not.toBeNull();
    expect(document.getElementById('source-github')).not.toBeNull();
  });

  it('shows a "first sync in progress" line on a connected source with no sync stamp yet', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira'
        ? {
            connection: {
              account_email: 'p.patel@acme.com',
              base_url: 'https://acme.atlassian.net',
              status: 'connected',
              last_synced_at: null,
            },
            isConnected: true,
            isLoading: false,
          }
        : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    // last_synced_at === null on a connected source → the enqueued first pull
    // has not landed yet, so the card says so rather than showing a stamp.
    expect(card.getByText(/first sync in progress/i)).toBeInTheDocument();
    // No staleness note and no auth-failed banner for a fresh, healthy connect.
    expect(card.queryByRole('status')).not.toBeInTheDocument();
  });

  it('surfaces a 429 cooldown message inline when "Sync now" errors', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    // Drive the mutation's onError so the cooldown branch runs; the mocked
    // extractConnectionError returns the provided fallback string verbatim.
    syncMutate.mockImplementation((_undef: unknown, opts: { onError: (e: unknown) => void }) => {
      opts.onError(new Error('429 Too Many Requests'));
    });
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.queryByText(/Could not start a sync/i)).not.toBeInTheDocument();
    fireEvent.click(card.getByRole('button', { name: /Sync now/i }));
    expect(card.getByText(/Could not start a sync just now/i)).toBeInTheDocument();
  });

  it('calls disconnect onSuccess to close the confirm dialog', async () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    disconnectMutate.mockImplementation((_undef: unknown, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /^Disconnect$/i }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Disconnect$/i }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('closes the disconnect dialog on Escape without disconnecting', async () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /^Disconnect$/i }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(disconnectMutate).not.toHaveBeenCalled();
  });

  it('renders at most three recently-pulled items and handles missing / unsafe fields', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    useExternalItems.mockReturnValue({
      items: [
        // No title → falls back to the external_id; no external_status → no pill.
        {
          id: 'a',
          source_key: 'jira',
          external_id: 'RIV-1',
          external_url: 'https://acme.atlassian.net/browse/RIV-1',
          title: '',
          external_status: '',
          display_bucket: 'todo',
          last_synced_at: null,
        },
        // A javascript: URL must render inert — no anchor bound to it (#898).
        {
          id: 'b',
          source_key: 'jira',
          external_id: 'RIV-2',

          external_url: 'javascript:alert(1)',
          title: 'Bad URL item',
          external_status: 'Done',
          display_bucket: 'done',
          last_synced_at: null,
        },
        // Unknown bucket → the pill uses the fallback token class.
        {
          id: 'c',
          source_key: 'jira',
          external_id: 'RIV-3',
          external_url: 'https://acme.atlassian.net/browse/RIV-3',
          title: 'Third item',
          external_status: 'To do',
          display_bucket: 'somethingelse',
          last_synced_at: null,
        },
        // Fourth item is beyond the slice(0,3) preview cap → never rendered.
        {
          id: 'd',
          source_key: 'jira',
          external_id: 'RIV-4',
          external_url: 'https://acme.atlassian.net/browse/RIV-4',
          title: 'Fourth item',
          external_status: 'To do',
          display_bucket: 'todo',
          last_synced_at: null,
        },
      ],
      isLoading: false,
    });
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    // Title-less row shows the id, and its safe http URL gets a real link.
    expect(card.getByRole('link', { name: /Open RIV-1 in Jira/i })).toBeInTheDocument();
    // The javascript: URL row renders but has NO link (inert glyph).
    expect(card.getByText('Bad URL item')).toBeInTheDocument();
    expect(card.queryByRole('link', { name: /Open RIV-2 in Jira/i })).not.toBeInTheDocument();
    expect(card.getByText('Third item')).toBeInTheDocument();
    // Only the first three preview; the fourth is capped out.
    expect(card.queryByText('Fourth item')).not.toBeInTheDocument();
    expect(card.queryByText('RIV-4')).not.toBeInTheDocument();
  });

  it('falls back to "your account" and omits the host when the connection carries neither', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira'
        ? {
            connection: { account_email: '', last_synced_at: FIVE_MINUTES_AGO },
            isConnected: true,
            isLoading: false,
          }
        : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.getByText(/Linked as your account/i)).toBeInTheDocument();
    expect(card.queryByText(/atlassian\.net/)).not.toBeInTheDocument();
  });

  it('treats an unparseable last-sync stamp as "not stale" rather than crashing', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira'
        ? {
            connection: {
              account_email: 'p.patel@acme.com',
              status: 'connected',
              last_synced_at: 'not-a-timestamp',
            },
            isConnected: true,
            isLoading: false,
          }
        : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.getByText('Active')).toBeInTheDocument();
    // A garbage stamp must not be reported as a staleness warning.
    expect(card.queryByText(/^Last synced/i)).not.toBeInTheDocument();
    expect(card.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows a syncing affordance and blocks a second pull while a sync is in flight', () => {
    pending.sync = true;
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    const button = card.getByRole('button', { name: /Syncing…/ });
    expect(button).toBeDisabled();
    expect(card.queryByRole('button', { name: /Sync now/i })).toBeNull();
  });

  it('shows a disconnecting affordance while the disconnect is in flight', async () => {
    pending.disconnect = true;
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /^Disconnect$/i }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: /Disconnecting…/ })).toBeDisabled();
  });

  it('keeps the disconnect dialog open on a key that is not Escape', async () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /^Disconnect$/i }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(disconnectMutate).not.toHaveBeenCalled();
  });

  it('dismisses the disconnect dialog from the scrim but not from the panel', async () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /^Disconnect$/i }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.pointerDown(within(dialog).getByRole('heading', { name: /Disconnect Jira\?/i }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    // `dialog` is the panel (rule 419) — the scrim is its parent.
    fireEvent.pointerDown(dialog.parentElement as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(disconnectMutate).not.toHaveBeenCalled();
  });

  it('closes the PAT connect wizard from its Cancel button', async () => {
    useExternalConnection.mockReturnValue(NOT_CONNECTED);
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /^Connect$/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(connectMutate).not.toHaveBeenCalled();
    // The card returns to its unconnected affordance.
    expect(card.getByRole('button', { name: /^Connect$/ })).toBeInTheDocument();
  });

  it('does not fetch items for a source that is not connected', () => {
    useExternalConnection.mockReturnValue(NOT_CONNECTED);
    renderPage();
    // `useExternalItems(enabled)` is called with false for every card while
    // nothing is connected — no cross-source item fetch on an empty page.
    expect(useExternalItems).toHaveBeenCalled();
    const jira = within(document.getElementById('source-jira') as HTMLElement);
    expect(jira.queryByText(/Recently pulled/i)).not.toBeInTheDocument();
  });

  it('omits the recently-pulled preview when the connected source has no items', () => {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? CONNECTED_JIRA : NOT_CONNECTED,
    );
    // Items exist, but all belong to another source — this card previews none.
    useExternalItems.mockReturnValue({
      items: [
        {
          id: 'x',
          source_key: 'github',
          external_id: 'GH-1',
          external_url: 'https://github.com/acme/repo/issues/1',
          title: 'Another source item',
          external_status: 'Open',
          display_bucket: 'todo',
          last_synced_at: null,
        },
      ],
      isLoading: false,
    });
    renderPage();
    const card = within(document.getElementById('source-jira') as HTMLElement);
    expect(card.queryByText(/Recently pulled/i)).not.toBeInTheDocument();
    expect(card.queryByText('Another source item')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Connect / Rotate credential dialog — dismissal, error, and success paths
// ---------------------------------------------------------------------------
describe('ConnectedAccountsPage — credential dialogs', () => {
  const GITHUB_CONNECTED: IntegrationCredentialSummary = {
    ...EMPTY_LIST[1],
    exists: true,
    base_url: 'https://github.example.com',
    created_at: '2026-04-15T10:00:00Z',
  };

  function withCredentials(creds: IntegrationCredentialSummary[]) {
    useIntegrationCredentials.mockReturnValue({
      credentials: creds,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
  }

  function openConnectDialog() {
    renderPage();
    fireEvent.click(screen.getAllByRole('button', { name: /^Connect$/ })[0]);
  }

  it('passes the host URL through to the upsert mutation', async () => {
    withCredentials(EMPTY_LIST);
    openConnectDialog();
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Personal access token/i), {
      target: { value: 'glpat-fake' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Host URL/i), {
      target: { value: 'https://gitlab.example.com' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Connect$/ }));
    await waitFor(() =>
      expect(upsertMutate).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'gitlab',
          secret: 'glpat-fake',
          base_url: 'https://gitlab.example.com',
        }),
        expect.any(Object),
      ),
    );
  });

  it('shows the server error message when the upsert fails', async () => {
    withCredentials(EMPTY_LIST);
    upsertMutate.mockImplementation((_vars: unknown, opts: { onError: (e: unknown) => void }) => {
      opts.onError(new Error('Token was rejected by GitLab'));
    });
    openConnectDialog();
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Personal access token/i), {
      target: { value: 'bad-token' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Connect$/ }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /Token was rejected by GitLab/i,
    );
  });

  it('closes the connect dialog on a successful upsert', async () => {
    withCredentials(EMPTY_LIST);
    upsertMutate.mockImplementation((_vars: unknown, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    openConnectDialog();
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Personal access token/i), {
      target: { value: 'good-token' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Connect$/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('disables submit until a token is entered', async () => {
    withCredentials(EMPTY_LIST);
    openConnectDialog();
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: /^Connect$/ });
    expect(submit).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Personal access token/i), {
      target: { value: 'x' },
    });
    expect(submit).toBeEnabled();
  });

  it('closes the connect dialog on Escape and on a backdrop click', async () => {
    withCredentials(EMPTY_LIST);
    openConnectDialog();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // Re-open and dismiss by clicking the scrim — `dialog` is the panel (rule
    // 419), so the scrim is its parent.
    fireEvent.click(screen.getAllByRole('button', { name: /^Connect$/ })[0]);
    const dialog = await screen.findByRole('dialog');
    fireEvent.pointerDown(dialog.parentElement as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('opens a Rotate dialog on an existing credential', async () => {
    withCredentials([GITHUB_CONNECTED, EMPTY_LIST[0], EMPTY_LIST[2]]);
    const { container } = renderPage();
    const card = within(container.querySelector('#provider-github') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /Rotate/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /Rotate GitHub/i })).toBeInTheDocument();
  });

  it('confirms revoke via onSuccess and closes the dialog', async () => {
    withCredentials([GITHUB_CONNECTED, EMPTY_LIST[0], EMPTY_LIST[2]]);
    revokeMutate.mockImplementation((_vars: unknown, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    const { container } = renderPage();
    const card = within(container.querySelector('#provider-github') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /Revoke/i }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Revoke$/ }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(revokeMutate).toHaveBeenCalledWith({ provider: 'github' }, expect.any(Object));
  });

  it('closes the revoke dialog on Escape', async () => {
    withCredentials([GITHUB_CONNECTED, EMPTY_LIST[0], EMPTY_LIST[2]]);
    const { container } = renderPage();
    const card = within(container.querySelector('#provider-github') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /Revoke/i }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('keeps the connect dialog open on a key that is not Escape', async () => {
    withCredentials(EMPTY_LIST);
    openConnectDialog();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Enter' });
    fireEvent.keyDown(document, { key: 'a' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('keeps the connect dialog open when the pointer lands inside the panel', async () => {
    withCredentials(EMPTY_LIST);
    openConnectDialog();
    const dialog = await screen.findByRole('dialog');
    // Only a press on the scrim itself dismisses — a press on the panel content
    // must not close a half-typed token.
    fireEvent.pointerDown(within(dialog).getByRole('heading', { name: /Connect GitLab/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('falls back to a generic message when the failure is not an Error', async () => {
    withCredentials(EMPTY_LIST);
    upsertMutate.mockImplementation((_vars: unknown, opts: { onError: (e: unknown) => void }) => {
      // A rejected non-Error (e.g. a bare string from a transport layer).
      opts.onError('kaboom');
    });
    openConnectDialog();
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Personal access token/i), {
      target: { value: 'some-token' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Connect$/ }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /Could not save credential/i,
    );
  });

  it('omits the host URL from the payload when the field is left blank', async () => {
    withCredentials(EMPTY_LIST);
    openConnectDialog();
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Personal access token/i), {
      target: { value: 'glpat-fake' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Connect$/ }));
    await waitFor(() =>
      expect(upsertMutate).toHaveBeenCalledWith(
        { provider: 'gitlab', secret: 'glpat-fake', base_url: undefined },
        expect.any(Object),
      ),
    );
  });

  it('shows a saving affordance and blocks resubmission while the upsert is in flight', async () => {
    pending.upsert = true;
    withCredentials(EMPTY_LIST);
    openConnectDialog();
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Personal access token/i), {
      target: { value: 'glpat-fake' },
    });
    const submit = within(dialog).getByRole('button', { name: /Saving…/ });
    expect(submit).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: /^Connect$/ })).toBeNull();
  });

  it('shows a revoking affordance while the revoke is in flight', async () => {
    pending.revoke = true;
    withCredentials([GITHUB_CONNECTED, EMPTY_LIST[0], EMPTY_LIST[2]]);
    const { container } = renderPage();
    const card = within(container.querySelector('#provider-github') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /Revoke/i }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: /Revoking…/ })).toBeDisabled();
  });

  it('keeps the revoke dialog open on a key that is not Escape', async () => {
    withCredentials([GITHUB_CONNECTED, EMPTY_LIST[0], EMPTY_LIST[2]]);
    const { container } = renderPage();
    const card = within(container.querySelector('#provider-github') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /Revoke/i }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(revokeMutate).not.toHaveBeenCalled();
  });

  it('dismisses the revoke dialog from the scrim but not from the panel', async () => {
    withCredentials([GITHUB_CONNECTED, EMPTY_LIST[0], EMPTY_LIST[2]]);
    const { container } = renderPage();
    const card = within(container.querySelector('#provider-github') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: /Revoke/i }));
    const dialog = await screen.findByRole('alertdialog');
    // Inside the panel: a destructive confirm must not close under the pointer.
    fireEvent.pointerDown(within(dialog).getByRole('heading', { name: /Revoke GitHub/i }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    // On the scrim: dismiss without revoking. `dialog` is the panel (rule
    // 419) — the scrim is its parent.
    fireEvent.pointerDown(dialog.parentElement as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(revokeMutate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Expiry labels, anchor scroll, and the enterprise extension slot
// ---------------------------------------------------------------------------
describe('ConnectedAccountsPage — expiry labels', () => {
  function credentialWithExpiry(expiresAt: string): IntegrationCredentialSummary {
    return {
      ...EMPTY_LIST[1],
      exists: true,
      created_at: '2026-04-15T10:00:00Z',
      expires_at: expiresAt,
    };
  }

  function renderWithExpiry(expiresAt: string) {
    useIntegrationCredentials.mockReturnValue({
      credentials: [credentialWithExpiry(expiresAt), EMPTY_LIST[0], EMPTY_LIST[2]],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    const { container } = renderPage();
    return within(container.querySelector('#provider-github') as HTMLElement);
  }

  it('flags an already-expired credential', () => {
    const past = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const card = renderWithExpiry(past);
    expect(card.getByText(/\(expired\)/i)).toBeInTheDocument();
  });

  it('warns when a credential expires within two weeks', () => {
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const card = renderWithExpiry(soon);
    expect(card.getByText(/\(in \d+ days?\)/i)).toBeInTheDocument();
  });

  it('shows a bare date for a credential expiring far in the future', () => {
    const far = new Date(Date.now() + 120 * 86_400_000).toISOString();
    const card = renderWithExpiry(far);
    const expires = card.getByText(/Expires:/i).parentElement as HTMLElement;
    expect(expires.textContent).not.toMatch(/\(in|\(expired/i);
  });
});

describe('ConnectedAccountsPage — anchor scroll & enterprise slot', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  it('scrolls the deep-linked provider section into view on load', () => {
    const scrollSpy = vi.fn();
    // jsdom does not implement scrollIntoView; stub it so the effect can run.
    Element.prototype.scrollIntoView = scrollSpy;
    window.location.hash = '#github';
    useIntegrationCredentials.mockReturnValue({
      credentials: EMPTY_LIST,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    expect(scrollSpy).toHaveBeenCalledWith(
      expect.objectContaining({ behavior: 'smooth', block: 'start' }),
    );
  });

  it('does not scroll when the deep link names a section that does not exist', () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    window.location.hash = '#bitbucket';
    useIntegrationCredentials.mockReturnValue({
      credentials: EMPTY_LIST,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    expect(scrollSpy).not.toHaveBeenCalled();
    // The page still renders normally rather than erroring on the dead anchor.
    expect(screen.getByRole('heading', { name: /Connected accounts/i })).toBeInTheDocument();
  });

  it('does not scroll while the credential list is still loading', () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    window.location.hash = '#github';
    useIntegrationCredentials.mockReturnValue({
      credentials: [],
      isLoading: true,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    // Sections do not exist yet — scrolling now would land on nothing.
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  it('renders enterprise-registered provider cards in the extension slot', () => {
    registry.register('user_settings.connected_accounts', {
      id: 'test-enterprise-jira',
      priority: 1,
      component: () => <div>Enterprise ServiceNow card</div>,
    });
    useIntegrationCredentials.mockReturnValue({
      credentials: EMPTY_LIST,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    renderPage();
    const slot = screen.getByTestId('enterprise-connected-accounts-slot');
    expect(within(slot).getByText(/Enterprise ServiceNow card/i)).toBeInTheDocument();
  });
});

/**
 * Background-poll switch (#3104, ADR-0097 §4).
 *
 * `integrations.poll_external_sources` reads `config.poll_enabled` and nothing in
 * the product could write it, so the poll fanned out zero pulls on every install.
 * These cover the switch that writes it, and the two states where it must not
 * promise a refresh the backend will not make.
 */
describe('ConnectedAccountsPage — background poll toggle (#3104)', () => {
  beforeEach(() => {
    useIntegrationCredentials.mockReturnValue({
      credentials: EMPTY_LIST,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
  });

  function jiraCard() {
    return within(document.getElementById('source-jira') as HTMLElement);
  }

  function connectedWithPoll(poll_enabled: boolean, status = 'connected'): ConnReturn {
    return {
      connection: { ...CONNECTED_JIRA.connection!, status, poll_enabled },
      isConnected: true,
      isLoading: false,
    };
  }

  function mockJira(state: ConnReturn) {
    useExternalConnection.mockImplementation((source: string) =>
      source === 'jira' ? state : NOT_CONNECTED,
    );
  }

  it('is absent on a source that is not connected — there is nothing to poll', () => {
    renderPage();
    expect(
      screen.queryByRole('switch', { name: /Check Jira for new items automatically/i }),
    ).not.toBeInTheDocument();
  });

  it('renders off, and says the source refreshes only on Sync now', () => {
    mockJira(connectedWithPoll(false));
    renderPage();
    const toggle = jiraCard().getByRole('switch', {
      name: /Check Jira for new items automatically/i,
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(
      jiraCard().getByText(/Jira refreshes only when you choose Sync now/i),
    ).toBeInTheDocument();
  });

  it('reads its state from the server summary, not from the last click', () => {
    mockJira(connectedWithPoll(true));
    renderPage();
    const toggle = jiraCard().getByRole('switch', {
      name: /Check Jira for new items automatically/i,
    });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(
      jiraCard().getByText(/checks Jira for new items about every 15 minutes/i),
    ).toBeInTheDocument();
  });

  it('treats a summary with no poll_enabled key as off rather than dropping aria-checked', () => {
    // A warm cache (or a pre-#3104 backend) serves a summary without the key; a
    // truthiness read would leave role="switch" with no checked state at all.
    mockJira(CONNECTED_JIRA);
    renderPage();
    expect(
      jiraCard().getByRole('switch', { name: /Check Jira for new items automatically/i }),
    ).toHaveAttribute('aria-checked', 'false');
  });

  it('writes the opt-in through the poll mutation when switched on', () => {
    mockJira(connectedWithPoll(false));
    renderPage();
    fireEvent.click(
      jiraCard().getByRole('switch', { name: /Check Jira for new items automatically/i }),
    );
    expect(setPollMutate).toHaveBeenCalledWith(true, expect.anything());
  });

  it('writes the opt-out when switched off', () => {
    mockJira(connectedWithPoll(true));
    renderPage();
    fireEvent.click(
      jiraCard().getByRole('switch', { name: /Check Jira for new items automatically/i }),
    );
    expect(setPollMutate).toHaveBeenCalledWith(false, expect.anything());
  });

  it('says polling is paused on an auth_failed connection instead of promising a refresh', () => {
    // `_do_poll` excludes auth_failed and invalid_filter rows, so an opted-in
    // connection in either state polls nothing — a plain "every 15 minutes" here
    // would be a promise the backend does not keep.
    mockJira(connectedWithPoll(true, 'auth_failed'));
    renderPage();
    expect(jiraCard().getByText(/Paused until you reconnect Jira/i)).toBeInTheDocument();
    expect(jiraCard().queryByText(/about every 15 minutes/i)).not.toBeInTheDocument();
  });

  it('says polling is paused on an invalid_filter connection too', () => {
    mockJira(connectedWithPoll(true, 'invalid_filter'));
    renderPage();
    expect(jiraCard().getByText(/Paused until you reconnect Jira/i)).toBeInTheDocument();
  });

  it('shows a saving affordance while the write is in flight', () => {
    pending.setPoll = true;
    mockJira(connectedWithPoll(false));
    renderPage();
    expect(jiraCard().getByText(/^Saving…$/)).toBeInTheDocument();
  });

  it('surfaces a failed write inline rather than leaving the switch claiming a saved setting', async () => {
    mockJira(connectedWithPoll(false));
    setPollMutate.mockImplementation((_next: boolean, opts: { onError: (e: unknown) => void }) =>
      opts.onError(new Error('nope')),
    );
    renderPage();
    fireEvent.click(
      jiraCard().getByRole('switch', { name: /Check Jira for new items automatically/i }),
    );
    await waitFor(() =>
      expect(
        jiraCard().getByText(/Could not change the automatic check just now/i),
      ).toBeInTheDocument(),
    );
  });
});
