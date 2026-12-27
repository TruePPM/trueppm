import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ExternalSourceConnectDialog } from './ExternalSourceConnectDialog';
import type { ExternalTaskSourceEntry } from '@/features/integrations/registry';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

interface MutateOpts {
  onSuccess?: () => void;
  onError?: (err: unknown) => void;
}
const connectMutate = vi.fn<(input: unknown, opts?: MutateOpts) => void>();
const syncMutate = vi.fn();

// The wizard writes through the connect + sync mutations and formats errors with
// extractConnectionError. Mock the module so the dialog runs without apiClient;
// each test drives the connect mutation's onSuccess / onError callback.
vi.mock('@/hooks/useExternalConnection', () => ({
  useConnectExternalSource: () => ({ mutate: connectMutate, isPending: false }),
  useSyncExternalSource: () => ({ mutate: syncMutate, isPending: false }),
  extractConnectionError: (_err: unknown, fallback: string) => fallback,
}));

const JIRA: ExternalTaskSourceEntry = {
  provider: 'jira',
  name: 'Jira',
  description: 'Pull issues assigned to you into My Work.',
  status: 'available',
};

beforeEach(() => {
  connectMutate.mockReset();
  syncMutate.mockReset();
});

function fillCredentials() {
  fireEvent.change(screen.getByLabelText(/Site URL/i), {
    target: { value: 'https://acme.atlassian.net' },
  });
  fireEvent.change(screen.getByLabelText(/Account email/i), {
    target: { value: 'p.patel@acme.com' },
  });
  fireEvent.change(screen.getByLabelText(/API token/i), {
    target: { value: 'tok_secret_123' },
  });
}

describe('ExternalSourceConnectDialog', () => {
  it('gates Continue until all credentials are entered', () => {
    render(<ExternalSourceConnectDialog source={JIRA} onDismiss={vi.fn()} />);
    const cont = screen.getByRole('button', { name: /Continue/i });
    expect(cont).toBeDisabled();
    fillCredentials();
    expect(cont).toBeEnabled();
  });

  it('says a new connection is checked automatically, and leaves the setting to the server', () => {
    render(<ExternalSourceConnectDialog source={JIRA} onDismiss={vi.fn()} />);
    fillCredentials();
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    expect(
      screen.getByText(/check Jira for new items about every 15 minutes.*turn this off in Connected Accounts/i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Start importing/i }));
    expect(connectMutate.mock.calls[0][0]).not.toHaveProperty('poll_enabled');
  });

  it('frames the connection as read-only, not an OAuth redirect', () => {
    render(<ExternalSourceConnectDialog source={JIRA} onDismiss={vi.fn()} />);
    expect(screen.getByText(/Read-only access/i)).toBeInTheDocument();
    expect(screen.getByText(/cannot create or edit/i)).toBeInTheDocument();
    // A credential form, never a "Continue to Atlassian" OAuth button.
    expect(screen.queryByText(/Continue to Atlassian/i)).toBeNull();
  });

  it('submits a PUT with the assigned-to-me default (empty jql) and starts a sync', () => {
    connectMutate.mockImplementation((_input, opts) => opts?.onSuccess?.());
    const onDismiss = vi.fn();
    render(<ExternalSourceConnectDialog source={JIRA} onDismiss={onDismiss} />);
    fillCredentials();
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    // Step 2 — "what to pull", assigned-to-me pre-selected.
    expect(screen.getByRole('button', { name: /Start importing/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Start importing/i }));
    expect(connectMutate).toHaveBeenCalledWith(
      {
        deployment: 'cloud',
        secret: 'tok_secret_123',
        base_url: 'https://acme.atlassian.net',
        account_email: 'p.patel@acme.com',
        jql: '',
        project_keys: [],
      },
      expect.any(Object),
    );
    // A first pull is kicked off, and the dialog closes on success.
    expect(syncMutate).toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalled();
  });

  it('sends a custom JQL and normalized project keys', () => {
    connectMutate.mockImplementation((_input, opts) => opts?.onSuccess?.());
    render(<ExternalSourceConnectDialog source={JIRA} onDismiss={vi.fn()} />);
    fillCredentials();
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    fireEvent.click(screen.getByLabelText(/A specific JQL filter/i));
    fireEvent.change(screen.getByLabelText(/Projects/i), {
      target: { value: 'riv, BAY  riv' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Start importing/i }));
    expect(connectMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        jql: 'assignee = currentUser() AND statusCategory != Done',
        // upper-cased, whitespace/comma split, deduped
        project_keys: ['RIV', 'BAY'],
      }),
      expect.any(Object),
    );
  });

  it('says the project keys narrow the chosen filter, not replace it (#2888)', () => {
    // The old copy ("to limit the import") was a privacy-scoping claim no code
    // honored. It is honored now — the backend ANDs the keys onto the query — and
    // the help text has to say which of the two it does, because "limit" reads
    // equally as "instead of" and a user who reads it that way believes their
    // other Jira projects are excluded when they are not.
    render(<ExternalSourceConnectDialog source={JIRA} onDismiss={vi.fn()} />);
    fillCredentials();
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    expect(screen.getByText(/Narrows whatever you chose above/i)).toBeInTheDocument();
    expect(screen.getByText(/Leave blank for all/i)).toBeInTheDocument();
  });

  it('Server/DC mode hides Account email and connects with a Bearer PAT (no email)', () => {
    connectMutate.mockImplementation((_input, opts) => opts?.onSuccess?.());
    render(<ExternalSourceConnectDialog source={JIRA} onDismiss={vi.fn()} />);

    // Switch to Data Center / Server — the Account email field disappears and the
    // token field is relabeled "Personal access token".
    fireEvent.click(screen.getByRole('radio', { name: /Data Center \/ Server/i }));
    expect(screen.queryByLabelText(/Account email/i)).toBeNull();
    expect(screen.getByLabelText(/Personal access token/i)).toBeInTheDocument();
    expect(
      screen.getByText(/operator must allow-list this host/i),
    ).toBeInTheDocument();

    // Continue is enabled with just host + token (no email required for Server).
    fireEvent.change(screen.getByLabelText(/Site URL/i), {
      target: { value: 'https://jira.corp.example/jira' },
    });
    fireEvent.change(screen.getByLabelText(/Personal access token/i), {
      target: { value: 'dc-pat-token' },
    });
    const cont = screen.getByRole('button', { name: /Continue/i });
    expect(cont).toBeEnabled();
    fireEvent.click(cont);
    fireEvent.click(screen.getByRole('button', { name: /Start importing/i }));

    expect(connectMutate).toHaveBeenCalledWith(
      {
        deployment: 'server',
        secret: 'dc-pat-token',
        base_url: 'https://jira.corp.example/jira',
        jql: '',
        project_keys: [],
      },
      expect.any(Object),
    );
    // No account_email key is sent for Server/DC.
    expect(connectMutate.mock.calls[0][0]).not.toHaveProperty('account_email');
  });

  it('surfaces a verification error and returns to the credential step', () => {
    connectMutate.mockImplementation((_input, opts) =>
      opts?.onError?.(new Error('rejected')),
    );
    render(<ExternalSourceConnectDialog source={JIRA} onDismiss={vi.fn()} />);
    fillCredentials();
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start importing/i }));
    // Back on the credential step with the (mocked-through) error message.
    expect(screen.getByLabelText(/Site URL/i)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not connect to Jira/i);
  });

  it('pre-fills the stored filter on reconnect and resubmits it unchanged (#3247)', () => {
    render(
      <ExternalSourceConnectDialog
        source={JIRA}
        onDismiss={vi.fn()}
        connection={{
          name: 'jira',
          exists: true,
          base_url: 'https://acme.atlassian.net',
          deployment: 'cloud',
          account_email: 'p.patel@acme.com',
          status: 'auth_failed',
          last_synced_at: null,
          jql: 'project in (RIV, BAY) AND labels = mine',
          project_keys: ['RIV', 'BAY'],
          poll_enabled: false,
          last_pull: null,
        } as never}
      />,
    );
    expect(screen.getByLabelText(/Site URL/i)).toHaveValue('https://acme.atlassian.net');
    fireEvent.change(screen.getByLabelText(/API token/i), { target: { value: 'fresh_token' } });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    expect(screen.getByDisplayValue('project in (RIV, BAY) AND labels = mine')).toBeInTheDocument();
    // A reconnect keeps the owner's setting, so it promises nothing about it.
    expect(screen.queryByText(/about every 15 minutes/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Start importing/i }));
    expect(connectMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        jql: 'project in (RIV, BAY) AND labels = mine',
        project_keys: ['RIV', 'BAY'],
        secret: 'fresh_token',
      }),
      expect.any(Object),
    );
  });

  it('pre-fills from `config` when the deprecated top-level keys are gone (#4292)', () => {
    render(
      <ExternalSourceConnectDialog
        source={JIRA}
        onDismiss={vi.fn()}
        connection={{
          name: 'jira',
          exists: true,
          base_url: 'https://acme.atlassian.net',
          status: 'auth_failed',
          last_synced_at: null,
          poll_enabled: false,
          last_pull: null,
          config: {
            deployment: 'cloud',
            account_email: 'p.patel@acme.com',
            jql: 'project in (RIV) AND labels = mine',
            project_keys: ['RIV'],
          },
        } as never}
      />,
    );
    expect(screen.getByLabelText(/Account email/i)).toHaveValue('p.patel@acme.com');
    fireEvent.change(screen.getByLabelText(/API token/i), { target: { value: 'fresh_token' } });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    expect(screen.getByDisplayValue('project in (RIV) AND labels = mine')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Start importing/i }));
    expect(connectMutate).toHaveBeenCalledWith(
      expect.objectContaining({ jql: 'project in (RIV) AND labels = mine', project_keys: ['RIV'] }),
      expect.any(Object),
    );
  });
});
