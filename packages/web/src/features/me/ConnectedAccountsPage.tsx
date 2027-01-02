/**
 * Connected Accounts page — User → Settings → Connected Accounts (#587).
 *
 * Read-only listing of /api/v1/me/credentials/ rows with one section per
 * provider (GitLab, GitHub, generic) registered against ADR-0049's
 * TASK_LINK_PROVIDERS registry. Per-provider Connect / Rotate / Revoke
 * calls live inline; the secret PAT is never returned from the server,
 * so the page renders only metadata (state, base URL, expiration, last
 * used) and writes the new PAT through the upsert mutation.
 *
 * Anchor scroll: `/me/settings/connected-accounts#github` jumps to the
 * GitHub section (#569's Project Integrations page deep-links here).
 */

import { WarningIcon } from '@/components/Icons';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import {
  type IntegrationCredentialSummary,
  useIntegrationCredentials,
  useRevokeIntegrationCredential,
  useUpsertIntegrationCredential,
} from '@/hooks/useIntegrationCredentials';
import { registry } from '@/lib/widget-registry';
import { docsUrl } from '@/lib/docsUrl';
import { MeSettingsSubNav } from '@/features/me/MeSettingsSubNav';
import {
  EXTERNAL_TASK_SOURCES,
  type ExternalTaskSourceEntry,
} from '@/features/integrations/registry';
import { SourceMark } from '@/features/integrations/SourceMark';
import { jiraReadProblem } from '@/features/timeentry/externalTime';
import {
  pullCountLabel,
  syncFailureMessage,
  syncFailureNeedsReconnect,
  truncationNotice,
} from '@/features/integrations/syncOutcome';
import { safeExternalHref } from '@/lib/safeExternalHref';
import { formatRelative } from '@/lib/formatRelative';
import {
  type ExternalWorkItem,
  extractConnectionError,
  useDisconnectExternalSource,
  useAwaitFirstRead,
  useExternalConnection,
  useExternalItems,
  useSetExternalPoll,
  useSetExternalReadTime,
  useSyncExternalSource,
  type ExternalConnectionSummary,
} from '@/hooks/useExternalConnection';
import { Toggle } from '@/features/settings/components/Toggle';
import { ExternalSourceConnectDialog } from './ExternalSourceConnectDialog';

type DialogMode = 'connect' | 'rotate' | 'revoke';

interface DialogState {
  provider: IntegrationCredentialSummary;
  mode: DialogMode;
}

export function ConnectedAccountsPage() {
  const { credentials, isLoading, error, refetch } = useIntegrationCredentials();
  const [dialog, setDialog] = useState<DialogState | null>(null);

  // Anchor-scroll on initial load so deep links from the Project →
  // Settings → Integrations page (#569) land at the right section.
  useEffect(() => {
    if (isLoading) return;
    const hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    // `#github` names a credential card; `#source-jira` names a source card by its own id.
    const el = document.getElementById(`provider-${hash}`) ?? document.getElementById(hash);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [isLoading]);

  if (isLoading) {
    return (
      <section
        role="status"
        aria-busy="true"
        aria-label="Loading connected accounts"
        className="p-6 max-w-3xl mx-auto"
      >
        <h1 className="sr-only">Connected accounts</h1>
        <div className="h-8 w-64 rounded-card bg-neutral-surface-raised motion-safe:animate-pulse mb-4" />
        <div className="space-y-3">
          <div className="h-24 rounded-card border border-neutral-border bg-neutral-surface-raised motion-safe:animate-pulse" />
          <div className="h-24 rounded-card border border-neutral-border bg-neutral-surface-raised motion-safe:animate-pulse" />
          <div className="h-24 rounded-card border border-neutral-border bg-neutral-surface-raised motion-safe:animate-pulse" />
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <div className="p-6 max-w-3xl mx-auto">
        <h1 className="mb-2 text-lg font-semibold text-neutral-text-primary">Connected accounts</h1>
        <p role="alert" className="text-sm text-semantic-critical">
          Couldn&apos;t load connected accounts.{' '}
          <button
            type="button"
            onClick={() => {
              void refetch();
            }}
            className="text-brand-primary underline-offset-2 hover:underline"
          >
            Retry
          </button>
        </p>
      </div>
    );
  }

  const allEmpty = credentials.every((c) => !c.exists);

  return (
    <section aria-label="Connected accounts" className="flex flex-col gap-6 p-6 max-w-3xl mx-auto">
      <header className="flex flex-col gap-2">
        <div>
          <h1 className="text-lg font-semibold text-neutral-text-primary">Connected accounts</h1>
          <p className="mt-1 text-sm text-neutral-text-secondary">
            Connect GitLab or GitHub to unlock on-demand previews of task links. Credentials are
            stored encrypted and never returned to your browser.{' '}
            <a
              href={docsUrl('features/connected-accounts')}
              className="text-brand-primary underline underline-offset-2"
            >
              Learn more
            </a>
            .
          </p>
        </div>
        <MeSettingsSubNav />
      </header>

      {allEmpty && <EmptyStateHint />}

      <ul className="flex flex-col gap-3" aria-label="Integration providers">
        {credentials.map((cred) => (
          <ProviderCard
            key={cred.provider}
            credential={cred}
            onConnect={() => setDialog({ provider: cred, mode: 'connect' })}
            onRotate={() => setDialog({ provider: cred, mode: 'rotate' })}
            onRevoke={() => setDialog({ provider: cred, mode: 'revoke' })}
          />
        ))}
      </ul>

      <EnterpriseProviderSlots />

      <p className="text-xs text-neutral-text-secondary">
        Credentials power task-link previews (#637). Other integration types (project webhooks, API
        tokens) live under{' '}
        <a
          href="/settings/integrations"
          className="text-brand-primary underline underline-offset-2"
        >
          Project → Settings → Integrations
        </a>
        .
      </p>

      <AvailableSourcesSection />

      {dialog?.mode === 'connect' || dialog?.mode === 'rotate' ? (
        <ConnectCredentialDialog
          provider={dialog.provider}
          mode={dialog.mode}
          onDismiss={() => setDialog(null)}
        />
      ) : null}
      {dialog?.mode === 'revoke' ? (
        <RevokeCredentialDialog provider={dialog.provider} onDismiss={() => setDialog(null)} />
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Per-provider card
// ---------------------------------------------------------------------------

interface ProviderCardProps {
  credential: IntegrationCredentialSummary;
  onConnect: () => void;
  onRotate: () => void;
  onRevoke: () => void;
}

function ProviderCard({ credential, onConnect, onRotate, onRevoke }: ProviderCardProps) {
  const { formatInstantDate } = useUserDateFormat();
  const expiresLabel = formatExpiresLabel(credential.expires_at, (iso) =>
    formatInstantDate(iso, 'medium'),
  );
  return (
    <li
      id={`provider-${credential.provider}`}
      className="border border-neutral-border rounded-card bg-neutral-surface-raised p-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-neutral-text-primary">{credential.name}</h2>
          <ConnectionPill exists={credential.exists} />
        </div>
        <dl className="mt-2 text-xs text-neutral-text-secondary space-y-0.5">
          {credential.exists && credential.base_url ? (
            <div className="flex gap-1">
              <dt className="font-medium">Host:</dt>
              <dd className="truncate">{credential.base_url}</dd>
            </div>
          ) : null}
          {credential.exists && expiresLabel ? (
            <div className="flex gap-1">
              <dt className="font-medium">Expires:</dt>
              <dd>{expiresLabel}</dd>
            </div>
          ) : null}
          {credential.exists && credential.last_used_at ? (
            <div className="flex gap-1">
              <dt className="font-medium">Last used:</dt>
              <dd>{formatInstantDate(credential.last_used_at, 'medium')}</dd>
            </div>
          ) : null}
          {credential.exists && credential.created_at ? (
            <div className="flex gap-1">
              <dt className="font-medium">Connected:</dt>
              <dd>{formatInstantDate(credential.created_at, 'medium')}</dd>
            </div>
          ) : null}
        </dl>
        {!credential.exists && !credential.requires_credential ? (
          <div className="mt-2 text-xs italic text-neutral-text-secondary">
            No credential needed — paste any URL on a task and it will render as a generic link.
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2 sm:shrink-0">
        {!credential.exists && credential.requires_credential ? (
          <button
            type="button"
            onClick={onConnect}
            className="h-8 px-3 rounded-control bg-brand-primary text-neutral-text-inverse text-[13px] font-medium hover:bg-brand-primary-dark focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-brand-primary focus:outline-none"
          >
            Connect
          </button>
        ) : null}
        {credential.exists ? (
          <>
            <button
              type="button"
              onClick={onRotate}
              className="h-8 px-3 rounded-control border border-neutral-border bg-transparent text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none"
            >
              Rotate
            </button>
            <button
              type="button"
              onClick={onRevoke}
              className="h-8 px-3 rounded-control border border-semantic-critical/50 bg-transparent text-[13px] font-medium text-semantic-critical hover:bg-semantic-critical/10 focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1 focus:outline-none"
            >
              Revoke
            </button>
          </>
        ) : null}
      </div>
    </li>
  );
}

function ConnectionPill({ exists }: { exists: boolean }) {
  if (exists) {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium uppercase tracking-wide text-semantic-on-track">
        <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-semantic-on-track" />
        Connected
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs font-medium uppercase tracking-wide text-neutral-text-secondary">
      <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-neutral-border" />
      Not connected
    </span>
  );
}

// ---------------------------------------------------------------------------
// Connect / rotate dialog
// ---------------------------------------------------------------------------

interface ConnectDialogProps {
  provider: IntegrationCredentialSummary;
  mode: 'connect' | 'rotate';
  onDismiss: () => void;
}

function ConnectCredentialDialog({ provider, mode, onDismiss }: ConnectDialogProps) {
  const titleId = useId();
  const descId = useId();
  const formId = useId();
  const upsert = useUpsertIntegrationCredential();
  const [secret, setSecret] = useState('');
  const [baseUrl, setBaseUrl] = useState(provider.base_url || '');
  const [error, setError] = useState<string | null>(null);
  // The secret field is first in DOM order, so the trap seats initial focus
  // on it. `upsert.isPending` disables the submit button — pass it as
  // focusKey (rule 362) so a focused-then-disabled submit re-seats rather
  // than dropping to <body>.
  const dialogRef = useFocusTrap<HTMLDivElement>(true, onDismiss, upsert.isPending);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    upsert.mutate(
      {
        provider: provider.provider,
        secret,
        base_url: baseUrl || undefined,
      },
      {
        onSuccess: () => onDismiss(),
        onError: (err) => {
          setError(err instanceof Error ? err.message : 'Could not save credential.');
        },
      },
    );
  }

  const verb = mode === 'connect' ? 'Connect' : 'Rotate';
  return (
    <div
      role="presentation"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-neutral-overlay motion-safe:animate-scrim-fade"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className="bg-neutral-surface border border-neutral-border rounded-card w-full max-w-md mx-4 p-5 motion-safe:animate-modal-scale-in focus:outline-none"
      >
        <h2 id={titleId} className="text-sm font-semibold text-neutral-text-primary mb-2">
          {verb} {provider.name}
        </h2>
        <p id={descId} className="text-xs text-neutral-text-secondary mb-4">
          Paste a personal access token. Tokens are encrypted at rest and never shown again — record
          yours somewhere safe before submitting.
        </p>
        <form id={formId} onSubmit={handleSubmit} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-neutral-text-primary">
              Personal access token
            </span>
            <input
              type="password"
              required
              autoComplete="new-password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              className="h-9 px-3 text-[13px] border border-neutral-border rounded-control bg-neutral-surface-raised focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-neutral-text-primary">
              Host URL <span className="text-neutral-text-secondary">(optional)</span>
            </span>
            <input
              type="url"
              placeholder="Leave blank for the default cloud host"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="h-9 px-3 text-[13px] border border-neutral-border rounded-control bg-neutral-surface-raised focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
            />
          </label>
          {error && (
            <p className="text-[12px] text-semantic-critical" role="alert">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2 mt-1">
            <button
              type="button"
              onClick={onDismiss}
              className="h-8 px-3 rounded-control border border-neutral-border bg-transparent text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={upsert.isPending || secret.trim() === ''}
              // not a placeholder (rule 122 scope): disabled while the request is pending, or until the required input is provided
              className="h-8 px-3 rounded-control bg-brand-primary text-neutral-text-inverse text-[13px] font-medium hover:bg-brand-primary-dark disabled:opacity-50 focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-brand-primary focus:outline-none"
            >
              {upsert.isPending ? 'Saving…' : verb}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Revoke dialog
// ---------------------------------------------------------------------------

/**
 * Shared shell for this page's two destructive confirm dialogs (revoke a
 * credential, disconnect a source) — same scrim/panel/heading/description/
 * footer chrome, Escape-to-close, and focus-on-mount; only the copy and the
 * confirm action differ per caller (#3903).
 */
function ConfirmAlertDialog({
  title,
  description,
  onDismiss,
  cancelLabel,
  confirmLabel,
  confirmPendingLabel,
  confirmPending,
  onConfirm,
}: {
  title: string;
  description: string;
  onDismiss: () => void;
  cancelLabel: string;
  confirmLabel: string;
  confirmPendingLabel: string;
  confirmPending: boolean;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descId = useId();
  // Cancel is first in DOM order, so the trap seats initial focus on the safe
  // action. `confirmPending` disables the confirm button — pass it as
  // focusKey (rule 362) so a focused-then-disabled confirm re-seats rather
  // than dropping to <body>.
  const dialogRef = useFocusTrap<HTMLDivElement>(true, onDismiss, confirmPending);

  return (
    <div
      role="presentation"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-neutral-overlay motion-safe:animate-scrim-fade"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className="bg-neutral-surface border border-neutral-border rounded-card w-full max-w-sm mx-4 p-5 motion-safe:animate-modal-scale-in focus:outline-none"
      >
        <h2 id={titleId} className="text-sm font-semibold text-neutral-text-primary mb-2">
          {title}
        </h2>
        <p id={descId} className="text-xs text-neutral-text-secondary mb-4">
          {description}
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onDismiss}
            className="h-8 px-3 rounded-control bg-brand-primary text-neutral-text-inverse text-[13px] font-medium hover:bg-brand-primary-dark focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-brand-primary focus:outline-none"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={confirmPending}
            onClick={onConfirm}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="h-8 px-3 rounded-control border border-semantic-critical/50 bg-transparent text-[13px] font-medium text-semantic-critical hover:bg-semantic-critical/10 disabled:opacity-50 focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1 focus:outline-none"
          >
            {confirmPending ? confirmPendingLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function RevokeCredentialDialog({
  provider,
  onDismiss,
}: {
  provider: IntegrationCredentialSummary;
  onDismiss: () => void;
}) {
  const revoke = useRevokeIntegrationCredential();
  return (
    <ConfirmAlertDialog
      title={`Revoke ${provider.name} credential?`}
      description="Task link previews that rely on this credential will stop refreshing. You can reconnect at any time."
      onDismiss={onDismiss}
      cancelLabel="Keep credential"
      confirmLabel="Revoke"
      confirmPendingLabel="Revoking…"
      confirmPending={revoke.isPending}
      onConfirm={() => {
        revoke.mutate({ provider: provider.provider }, { onSuccess: () => onDismiss() });
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// Enterprise extension slot: org connectors (ServiceNow / Bitbucket / Azure
// DevOps) register here from the enterprise overlay. Empty in OSS. A personal
// read-only Jira pull is OSS: it registers on the API's EXTERNAL_TASK_SOURCES,
// not in this slot (ADR-0097).
// ---------------------------------------------------------------------------

function EnterpriseProviderSlots() {
  const slots = registry.get('user_settings.connected_accounts');
  if (slots.length === 0) return null;
  return (
    <div className="flex flex-col gap-3" data-testid="enterprise-connected-accounts-slot">
      {slots.map((reg) => {
        const Comp = reg.component;
        return <Comp key={reg.id} />;
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Available sources — external task sources a contributor can pull their own
// assigned items from into My Work (#1420/#1421, ADR-0097 / ADR-0291 / ADR-0313).
// Distinct from the credentials list above (task-link previews, ADR-0049): a
// different registry for a different feature, sharing this one surface per ADR-0076.
//
// An `available` source (backend-registered, e.g. Jira) shows a Connect button
// that opens the PAT-based connect wizard (ADR-0313 — no OAuth redirect in OSS);
// once connected the card manages inline (Active state, Sync now, Disconnect, a
// "recently pulled" preview). A `coming_soon` source keeps the non-interactive
// "Coming soon" pill — a gated source must never be a dead-click button.
// ---------------------------------------------------------------------------

const TRUST_GUARANTEES = ['Read-only', 'One-way into My Work', 'Never writes back'];

function AvailableSourcesSection() {
  return (
    <section data-settings-field="Available sources"
      aria-labelledby="available-sources-heading"
      className="flex flex-col gap-4 border-t border-neutral-border pt-6"
    >
      <header>
        <h2
          id="available-sources-heading"
          className="text-lg font-semibold text-neutral-text-primary"
        >
          Available sources
        </h2>
        <p className="mt-1 text-sm text-neutral-text-secondary">
          Pull the work assigned to you in other tools into My Work. Connections are personal to
          you, read-only, and one-way — TruePPM never writes back.
        </p>
        <div
          role="group"
          aria-label="Trust guarantees: read-only, one-way into My Work, never writes back"
          className="mt-3 flex flex-wrap gap-2"
        >
          {TRUST_GUARANTEES.map((label) => (
            <span
              key={label}
              aria-hidden="true"
              // text-primary (not -secondary) keeps the trust promise above WCAG
              // AA on surface-sunken (4.36:1 → ~12:1) and reads it more prominently
              // — this badge row *is* the section's core reassurance (rule 241).
              className="inline-flex items-center rounded-control border border-neutral-border bg-neutral-surface-sunken px-2 h-6 text-xs font-medium text-neutral-text-primary"
            >
              {label}
            </span>
          ))}
        </div>
      </header>

      <ul className="flex flex-col gap-3" aria-label="External task sources">
        {EXTERNAL_TASK_SOURCES.map((source) => (
          <SourceCard key={source.provider} source={source} />
        ))}
      </ul>
    </section>
  );
}

function SourceCard({ source }: { source: ExternalTaskSourceEntry }) {
  const available = source.status === 'available';
  // Only `available` sources have a backend connection to read; `coming_soon`
  // sources are not fetched (there is nothing to connect yet). The hooks are
  // always called (rules of hooks) but gated by `enabled`.
  const { connection, isConnected, isLoading } = useExternalConnection(source.provider, available);
  const { items } = useExternalItems(available && isConnected);
  const [showConnect, setShowConnect] = useState(false);
  const [showDisconnect, setShowDisconnect] = useState(false);

  // The items list is cross-source; the connected card previews only this
  // source's rows (ordered by the backend's bucket ordering).
  const sourceItems = items.filter((it) => it.source_key === source.provider);
  // Until Jira is connected there is no time switch, so settings search lands on Connect.
  const timeSearchAnchor =
    source.provider === 'jira' && !isLoading && !isConnected
      ? 'Show the time you log in Jira'
      : undefined;

  return (
    <li
      id={`source-${source.provider}`}
      aria-busy={available && isLoading}
      className="border border-neutral-border rounded-card bg-neutral-surface-raised p-4 flex flex-col gap-3"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 gap-3">
          <SourceMark sourceType={source.provider} label={source.name} className="mt-0.5" />
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-semibold text-neutral-text-primary">{source.name}</h3>
              {isConnected ? <ActivePill /> : null}
            </div>
            <p className="mt-0.5 text-xs text-neutral-text-secondary">{source.description}</p>
            {isConnected && connection ? <ConnectionDetailLine connection={connection} /> : null}
          </div>
        </div>
        <div className="sm:shrink-0" data-settings-field={timeSearchAnchor}>
          <SourceAction
            available={available}
            isConnected={isConnected}
            isLoading={isLoading}
            source={source}
            onConnect={() => setShowConnect(true)}
            onDisconnect={() => setShowDisconnect(true)}
          />
        </div>
      </div>

      {isConnected ? (
        <ConnectionHealthNotice
          connection={connection}
          sourceName={source.name}
          onReconnect={() => setShowConnect(true)}
        />
      ) : null}

      {isConnected ? (
        <TruncationNotice connection={connection} onChangeFilter={() => setShowConnect(true)} />
      ) : null}

      {isConnected ? (
        <BackgroundPollToggle connection={connection} source={source} sourceName={source.name} />
      ) : null}

      {isConnected && source.provider === 'jira' ? (
        <ReadTimeToggle
          connection={connection}
          source={source}
          onReconnect={() => setShowConnect(true)}
        />
      ) : null}

      {isConnected && sourceItems.length > 0 ? (
        <RecentlyPulled items={sourceItems} sourceName={source.name} />
      ) : null}

      {showConnect ? (
        <ExternalSourceConnectDialog
          source={source}
          connection={isConnected ? connection : null}
          onDismiss={() => setShowConnect(false)}
        />
      ) : null}
      {showDisconnect ? (
        <DisconnectSourceDialog
          source={source}
          readsTime={connection?.read_time === true}
          onDismiss={() => setShowDisconnect(false)}
        />
      ) : null}
    </li>
  );
}

/**
 * Auth-failed → Reconnect banner (#1910, ADR-0097 §5).
 *
 * The pull worker flips a connection to `auth_failed` on a 401/403 (see
 * `tasks.py::_mark_dead`) rather than retrying a dead token forever. My Work
 * already surfaces this via `MyWorkSourceFreshness` with a link back to this
 * page — but a user who lands here directly had no equivalent affordance
 * (#1420/#1421 shipped without it). "Reconnect" reopens the same PAT wizard
 * used for the initial connect (`ExternalSourceConnectDialog`) rather than a
 * new flow: a `PUT /me/connections/<source>/` with a fresh token clears the
 * `auth_failed` state on the backend. Amber (recoverable), never red — this
 * mirrors the tone of the My Work freshness line.
 */
/**
 * "Linked as … · host · synced …" under a connected source.
 *
 * A connected row with no last-sync stamp yet says so explicitly rather than
 * omitting the clause: the first pull is enqueued at connect time and is
 * data-driven, not a polling route (ADR-0313), so silence would read as a
 * failure when it is normal.
 */
function ConnectionDetailLine({ connection }: { connection: ExternalConnectionSummary }) {
  const { formatInstantDate } = useUserDateFormat();
  // The count is what turns "synced 5 minutes ago" into a statement about the
  // pull rather than about the clock — the same line said the same thing for a
  // 200-item pull, an empty one, and a failed one before #2925.
  const count = pullCountLabel(connection.last_sync);
  return (
    <p className="mt-1 text-xs text-neutral-text-secondary">
      Linked as {connection.config?.account_email || connection.account_email || 'your account'}
      {connection.base_url ? <> · {connection.base_url}</> : null}
      {connection.last_synced_at ? (
        <> · synced {formatInstantDate(connection.last_synced_at, 'medium')}</>
      ) : (
        <> · first sync in progress…</>
      )}
      {count ? <> · {count}</> : null}
    </p>
  );
}

/**
 * "Showing the first 100 of 412 items assigned to you." (#2925)
 *
 * A `role="note"` rather than a live region: the cap is a standing property of
 * the connection the user can read at their own pace, not a transition being
 * announced, and this card can re-render on any query invalidation. It is
 * deliberately outside the `ConnectionHealthNotice` ladder (rule 337) rather than
 * a rung of it — a truncated pull *succeeded*, so it takes neutral tones, not the
 * amber a fault takes, and dressing a working connection as broken would send the
 * user looking for a break that is not there.
 *
 * The remedy is stated **and** given a control. Narrowing the filter is the only
 * thing that changes which items land, and the only route to the filter is the
 * connect wizard — so the notice opens it rather than telling the user to go find
 * it. The sentence names no mechanism, because three different caps produce it
 * (the source's page size, our per-source cache cap, a full page with no total)
 * and only one of them is the source's.
 */
function TruncationNotice({
  connection,
  onChangeFilter,
}: {
  connection: ExternalConnectionSummary | null | undefined;
  onChangeFilter: () => void;
}) {
  const notice = truncationNotice(connection?.last_sync);
  if (!notice) return null;
  return (
    <div
      role="note"
      className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-neutral-border bg-neutral-surface-sunken px-3 py-2 text-[12px] text-neutral-text-primary"
    >
      <span>
        {notice} That is the most one sync can pull — narrow the filter or project keys to change
        which items you get.
      </span>
      <button
        type="button"
        onClick={onChangeFilter}
        /* focus: not focus-visible: — a standalone action button (rule 214). */
        className="h-7 shrink-0 rounded-control border border-neutral-border bg-transparent px-3 text-[12px] font-medium text-neutral-text-primary hover:bg-neutral-surface-raised focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
      >
        Change filter
      </button>
    </div>
  );
}

/**
 * The one health notice a connected source may need: re-auth, a failed pull, or
 * a stale sync.
 *
 * Strictly ordered, most-specific first, because every rung is also true of the
 * rungs below it and only the first one names the right fix. Re-auth wins — a
 * connection whose token failed is also, necessarily, stale, and telling the user
 * it is stale would point them at the wrong fix. A failed *pull* on a connection
 * whose status is still `connected` (an unreachable host, a spent rate-limit
 * budget) comes next: it is a real thing the owner should know happened, but it
 * is not a credential problem and must not be dressed as one (#2925).
 */
function ConnectionHealthNotice({
  connection,
  sourceName,
  onReconnect,
}: {
  connection: ExternalConnectionSummary | null | undefined;
  sourceName: string;
  onReconnect: () => void;
}) {
  if (connection?.status === 'auth_failed') {
    return <ReconnectBanner sourceName={sourceName} onReconnect={onReconnect} />;
  }
  // `invalid_filter` (#2888): the token is fine, but the stored "what to pull"
  // filter cannot be scoped to the selected projects, so the worker refuses to
  // pull rather than pull wider than the owner asked for. Same remedy as
  // auth_failed — the connect wizard re-submits the filter — but naming
  // reauthorization here would send the user to re-issue a working credential.
  if (connection?.status === 'invalid_filter') {
    return (
      <ReconnectBanner
        sourceName={sourceName}
        onReconnect={onReconnect}
        message={`${sourceName} stopped pulling — its saved filter or project keys are no longer valid. Update them to resume.`}
        actionLabel="Update filter"
      />
    );
  }
  const lastSync = connection?.last_sync ?? null;
  if (lastSync && !lastSync.ok) {
    // Same banner as the two rungs above, not a quieter variant: rule 337 — one
    // ordered ladder, one live-region contract. It renders `action={false}` when
    // the remedy is not the wizard, so the notice never names a fix this card
    // cannot offer (an unreachable host and a rate limit both clear on their own
    // or on the next Sync now).
    return (
      <ReconnectBanner
        sourceName={sourceName}
        onReconnect={onReconnect}
        message={syncFailureMessage(lastSync, sourceName)}
        actionLabel={syncFailureNeedsReconnect(lastSync) ? 'Reconnect' : null}
      />
    );
  }
  const lastSynced = connection?.last_synced_at ?? null;
  if (lastSynced && isStaleSync(lastSynced)) {
    return (
      <p className="text-xs text-neutral-text-secondary">
        Last synced {formatRelative(new Date(lastSynced))}
      </p>
    );
  }
  return null;
}

function ReconnectBanner({
  sourceName,
  onReconnect,
  message,
  actionLabel = 'Reconnect',
}: {
  sourceName: string;
  onReconnect: () => void;
  /** Overrides the default reauthorization wording. */
  message?: string;
  /**
   * `null` renders the notice with no action. For the rungs whose remedy is not
   * the connect wizard — an unreachable host, a spent rate-limit budget — a
   * button here would offer to fix something that is not broken.
   */
  actionLabel?: string | null;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-semantic-at-risk/40 bg-semantic-at-risk-bg px-3 py-2 text-[12px] text-neutral-text-primary"
    >
      <span>
        <WarningIcon
          aria-hidden="true"
          className="inline-block h-3 w-3 align-[-0.125em] mr-1 text-semantic-at-risk"
        />
        {message ?? `${sourceName} needs reauthorization — items stopped pulling into My Work.`}
      </span>
      {actionLabel === null ? null : (
        <button
          type="button"
          onClick={onReconnect}
          /* Standalone action button: focus: not focus-visible: — Firefox/Safari skip
             :focus-visible on pointer focus, so a clicked control shows no ring (rule 214).
             Inputs and the external-link <a> in this file keep focus-visible:. */
          className="h-7 shrink-0 rounded-control border border-semantic-at-risk/50 bg-transparent px-3 text-[12px] font-medium text-semantic-at-risk hover:bg-semantic-at-risk/10 focus:outline-none focus:ring-2 focus:ring-semantic-at-risk focus:ring-offset-1"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}

/** "Active" state chip — mirrors the credentials list's connected ConnectionPill. */
function ActivePill() {
  return (
    <span className="inline-flex items-center gap-1 text-xs font-medium uppercase tracking-wide text-semantic-on-track">
      <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-semantic-on-track" />
      Active
    </span>
  );
}

/**
 * Right-side affordance for a source card.
 *
 * - available + loading → skeleton (never a spinner)
 * - available + connected → Sync now + Disconnect actions (the "manage" surface,
 *   collapsed inline per ADR-0313 rather than a separate screen)
 * - available + not connected → Connect button (fills the #1420/ADR-0291 seam)
 * - coming_soon → non-interactive "Coming soon" ghost pill (`<span>`, never a
 *   `<button>`/`<a>` — a gated source must not be a dead click, ADR-0291)
 */
function SourceAction({
  available,
  isConnected,
  isLoading,
  source,
  onConnect,
  onDisconnect,
}: {
  available: boolean;
  isConnected: boolean;
  isLoading: boolean;
  source: ExternalTaskSourceEntry;
  onConnect: () => void;
  onDisconnect: () => void;
}) {
  if (!available) {
    return (
      <span className="inline-flex items-center rounded-control border border-dashed border-neutral-border bg-transparent px-2 h-6 text-xs font-medium text-neutral-text-secondary">
        Coming soon
      </span>
    );
  }
  if (isLoading) {
    return (
      <span
        aria-hidden="true"
        className="inline-block w-20 h-6 rounded-control bg-neutral-surface-sunken motion-safe:animate-pulse"
      />
    );
  }
  if (isConnected) {
    return (
      <div className="flex items-center gap-2">
        <SyncNowButton source={source} />
        <button
          type="button"
          onClick={onDisconnect}
          className="h-8 px-3 rounded-control border border-semantic-critical/50 bg-transparent text-[13px] font-medium text-semantic-critical hover:bg-semantic-critical/10 focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1 focus:outline-none"
        >
          Disconnect
        </button>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onConnect}
      className="h-8 px-3 rounded-control bg-brand-primary text-neutral-text-inverse text-[13px] font-medium hover:bg-brand-primary-dark focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-brand-primary focus:outline-none"
    >
      Connect
    </button>
  );
}

/** "Sync now" — triggers a read-only pull; surfaces a 429 cooldown inline. */
function SyncNowButton({ source }: { source: ExternalTaskSourceEntry }) {
  const sync = useSyncExternalSource(source.provider);
  const [cooldown, setCooldown] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-col items-end gap-0.5">
      <button
        type="button"
        disabled={sync.isPending}
        onClick={() => {
          setCooldown(null);
          sync.mutate(undefined, {
            onError: (err) =>
              setCooldown(
                extractConnectionError(err, 'Could not start a sync just now — try again shortly.'),
              ),
          });
        }}
        // not a placeholder (rule 122 scope): disabled while the request is pending
        className="h-8 px-3 rounded-control border border-neutral-border bg-transparent text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken disabled:opacity-50 focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none"
      >
        {sync.isPending ? 'Syncing…' : 'Sync now'}
      </button>
      {cooldown ? (
        <span
          role="status"
          className="text-xs text-neutral-text-secondary max-w-[12rem] text-right"
        >
          {cooldown}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Background-poll switch for a connected source (#3104, ADR-0097 §4).
 *
 * `integrations.poll_external_sources` has run on a 15-minute Beat cadence since
 * #1419, but it only picks up a connection whose `config.poll_enabled` is true —
 * connecting a source sets it (#2707), and this switch turns it off or on. A
 * connection made before that default stays off until its owner turns it on.
 *
 * It writes through `PATCH`, not the connect wizard's `PUT`: the `PUT` requires
 * the user's API token, which is write-only and unreadable, so a token the user
 * cannot see would be the price of flipping one boolean.
 *
 * Rendered from `connection.poll_enabled` (the server's answer) rather than local
 * state — the same connection can be toggled from another device, and a switch
 * that trusted its own last click would disagree with what the poll actually
 * does. The mutation's response *is* the summary, so it seeds the cache directly.
 *
 * The paused hint is not decoration: `_do_poll` excludes `auth_failed` and
 * `invalid_filter` connections, so an opted-in connection in either state polls
 * nothing. Showing the switch as plain "on" there would promise a refresh that
 * cannot happen.
 */
function BackgroundPollToggle({
  connection,
  source,
  sourceName,
}: {
  connection: ExternalConnectionSummary | null | undefined;
  source: ExternalTaskSourceEntry;
  sourceName: string;
}) {
  const setPoll = useSetExternalPoll(source.provider);
  const [error, setError] = useState<string | null>(null);
  if (!connection) return null;

  // `=== true`, not a truthiness read: a summary served by a pre-#3104 backend (or
  // held in a warm cache from one) has no such key, and `aria-checked={undefined}`
  // drops the attribute entirely — a `role="switch"` with no checked state.
  const on = connection.poll_enabled === true;
  // The two states the backend refuses to poll — the remedy is a reconnect, which
  // the health notice above already offers, so this only explains the pause.
  const paused = connection.status === 'auth_failed' || connection.status === 'invalid_filter';
  const hint = !on
    ? `${sourceName} refreshes only when you choose Sync now.`
    : paused
      ? `Paused until you reconnect ${sourceName}.`
      : `TruePPM checks ${sourceName} for new items about every 15 minutes.`;

  return (
    <div className="flex flex-col gap-2 border-t border-neutral-border pt-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-neutral-text-primary">
            Check for new items automatically
          </p>
          <p className="mt-0.5 text-xs text-neutral-text-secondary">{hint}</p>
        </div>
        <Toggle
          on={on}
          onChange={(next) => {
            setError(null);
            setPoll.mutate(next, {
              onError: (err) =>
                setError(
                  extractConnectionError(
                    err,
                    'Could not change the automatic check just now — try again shortly.',
                  ),
                ),
            });
          }}
          // The visible words stay Toggle's state-derived Enabled/Disabled; the
          // accessible name has to say *what* is enabled, and name the source —
          // this switch repeats once per connected card on the same page.
          ariaLabel={`Check ${sourceName} for new items automatically`}
        />
      </div>
      {/*
        `aria-live="polite"` rather than `role="status"`, which would otherwise be
        the obvious choice: the card already carries exactly one `role="status"`
        node — the health / reconnect banner — and several specs locate it with an
        unscoped `getByRole('status')` inside the card. A second status node here
        would turn those into strict-mode multi-matches the moment a write is
        pending or errored. The announcement is identical; only the role is not
        claimed.
      */}
      {setPoll.isPending ? (
        <p aria-live="polite" className="text-xs text-neutral-text-secondary">
          Saving…
        </p>
      ) : null}
      {error ? (
        <p aria-live="polite" className="text-xs text-semantic-critical">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** What turning reading off, or disconnecting, does to weeks already there (ADR-1813 §6). */
const timeLeaves = (sourceName: string) =>
  `${sourceName} time leaves the weeks you haven’t submitted. Submitted and approved weeks keep it.`;

/**
 * Reading your own logged time into the timesheet (#5673, ADR-1813). Off until turned on,
 * also for a connection made before the option existed. Hidden on a server that does not
 * send the field.
 *
 * `aria-live`, not `role="status"`, for the same reason as the poll switch above.
 */
function ReadTimeToggle({
  connection,
  source,
  onReconnect,
}: {
  connection: ExternalConnectionSummary | null | undefined;
  source: ExternalTaskSourceEntry;
  onReconnect: () => void;
}) {
  const setReadTime = useSetExternalReadTime(source.provider);
  const [error, setError] = useState<string | null>(null);
  const [turnedOff, setTurnedOff] = useState(false);
  useAwaitFirstRead(source.provider, connection?.read_time === true && !connection.time_status);
  if (connection?.read_time === undefined) return null;

  const on = connection.read_time;
  const name = source.name;
  const problem = jiraReadProblem(connection.time_status);
  // The connection's own banner already offers Reconnect when the issue pull was refused.
  const refused = connection.time_status === 'auth_failed' && connection.status !== 'auth_failed';
  const hint = !on
    ? `Your own ${name} worklogs can show in your timesheet, so you don’t log the same hours twice. Only worklogs you wrote are read, and nothing is written to ${name}.`
    : (problem ??
      (connection.time_status === 'ok'
        ? `Your own worklogs show as “in Jira” in your timesheet. They are read-only here, and nothing is written to ${name}.`
        : 'Your worklogs are being read. They show in your timesheet after the first read.'));

  return (
    <div
      data-settings-field="Show the time you log in Jira"
      className="flex flex-col gap-2 border-t border-neutral-border pt-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-neutral-text-primary">
            Show the time you log in {name}
          </p>
          <p className="mt-0.5 text-xs text-neutral-text-secondary">{hint}</p>
          {on ? (
            <p className="mt-0.5 text-xs text-neutral-text-secondary">
              Turning this off removes {name} time from the weeks you haven’t submitted. Submitted
              and approved weeks keep it.
            </p>
          ) : null}
        </div>
        <Toggle
          on={on}
          onChange={(next) => {
            setError(null);
            setTurnedOff(false);
            setReadTime.mutate(next, {
              onSuccess: () => setTurnedOff(!next),
              onError: (err) =>
                setError(
                  extractConnectionError(
                    err,
                    'Could not change this just now — try again shortly.',
                  ),
                ),
            });
          }}
          ariaLabel={`Show the time you log in ${name}`}
        />
      </div>
      {on && refused ? (
        <button
          type="button"
          onClick={onReconnect}
          className="h-7 self-start rounded-control border border-neutral-border bg-transparent px-3 text-[12px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
        >
          Reconnect for time
        </button>
      ) : null}
      <p aria-live="polite" className="text-xs text-neutral-text-primary empty:sr-only">
        {setReadTime.isPending ? 'Saving…' : turnedOff ? timeLeaves(name) : null}
      </p>
      {error ? (
        <p aria-live="polite" className="text-xs text-semantic-critical">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Status pill fill by coarse bucket — mirrors ExternalWorkItemRow's tokens so a
// pulled item's status reads identically on this card and on My Work.
const BUCKET_PILL_CLASSES: Record<string, string> = {
  todo: 'bg-neutral-surface-sunken text-neutral-text-secondary border-neutral-border',
  in_progress: 'bg-brand-primary/10 text-brand-primary border-brand-primary/40',
  done: 'bg-semantic-on-track-bg text-semantic-on-track border-semantic-on-track/40',
};
const BUCKET_FALLBACK = BUCKET_PILL_CLASSES.todo;

/** "Recently pulled" preview of the source's cached items (appears in My Work). */
function RecentlyPulled({ items, sourceName }: { items: ExternalWorkItem[]; sourceName: string }) {
  // `external_url` is cached from the provider's API — guard the scheme before
  // binding it to an href so a `javascript:`/`data:` value can't execute on click
  // (stored XSS, #898). A non-http(s) URL renders the glyph inert.
  const safeUrl = (url: string) => safeExternalHref(url);
  return (
    <div className="rounded-control border border-neutral-border bg-neutral-surface p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-neutral-text-secondary mb-2">
        Recently pulled · appears in My Work
      </p>
      <ul className="flex flex-col gap-1.5" aria-label={`Recently pulled ${sourceName} items`}>
        {items.slice(0, 3).map((item) => (
          <li key={item.id} className="flex items-center gap-3 min-w-0">
            <span className="tppm-mono text-xs font-medium text-neutral-text-secondary w-16 shrink-0 truncate">
              {item.external_id}
            </span>
            <span className="flex-1 min-w-0 truncate text-[13px] text-neutral-text-primary">
              {item.title || item.external_id}
            </span>
            {item.external_status ? (
              <span
                className={[
                  'inline-flex items-center rounded-control border px-2 h-6 text-xs font-medium shrink-0',
                  BUCKET_PILL_CLASSES[item.display_bucket] ?? BUCKET_FALLBACK,
                ].join(' ')}
              >
                {item.external_status}
              </span>
            ) : null}
            {safeUrl(item.external_url) ? (
              <a
                href={safeUrl(item.external_url) as string}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Open ${item.external_id} in ${sourceName}`}
                className="inline-flex h-6 w-6 items-center justify-center text-neutral-text-secondary hover:text-brand-primary shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded-control"
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path
                    d="M4.5 2.5H2.5v7h7v-2M7 2.5h2.5V5M9.5 2.5l-4 4"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </a>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Disconnect confirmation (`alertdialog`) — a destructive, owner-only action that
 * hard-removes the credential and the source's cached items from My Work. Mirrors
 * the credentials-list RevokeCredentialDialog pattern.
 */
function DisconnectSourceDialog({
  source,
  readsTime,
  onDismiss,
}: {
  source: ExternalTaskSourceEntry;
  /** Time is read from this source, so disconnecting also changes the timesheet. */
  readsTime: boolean;
  onDismiss: () => void;
}) {
  const disconnect = useDisconnectExternalSource(source.provider);
  return (
    <ConfirmAlertDialog
      title={`Disconnect ${source.name}?`}
      description={`Your ${source.name} items will be removed from My Work and the stored token deleted.${readsTime ? ` ${timeLeaves(source.name)}` : ''} Nothing in ${source.name} is affected — you can reconnect any time.`}
      onDismiss={onDismiss}
      cancelLabel="Keep connected"
      confirmLabel="Disconnect"
      confirmPendingLabel="Disconnecting…"
      confirmPending={disconnect.isPending}
      onConfirm={() => {
        disconnect.mutate(undefined, { onSuccess: () => onDismiss() });
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// Empty state hint (shown when no providers are connected)
// ---------------------------------------------------------------------------

function EmptyStateHint() {
  return (
    <div
      role="note"
      className="border border-dashed border-neutral-border rounded-card bg-neutral-surface-sunken px-4 py-3 text-xs text-neutral-text-secondary"
    >
      <p className="font-medium text-neutral-text-primary mb-1">Why connect an account?</p>
      <p>
        With a GitLab or GitHub credential, task links render an inline preview of issue / MR / PR
        status — open vs. merged, draft vs. ready — without ever leaving the board. Credentials are
        per-user and stored encrypted.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// A connection can have automatic checks off (`BackgroundPollToggle` is the switch;
// one made before #2707 starts off), and then "Sync now" is its main refresh path. A day-scale threshold flags a
// connection that has quietly gone unrefreshed without nagging on every
// visit — matches the "Last synced 3 days ago" example in #1910's AC.
const STALE_SYNC_THRESHOLD_MS = 24 * 60 * 60 * 1000;

function isStaleSync(lastSyncedAt: string | null): boolean {
  if (!lastSyncedAt) return false;
  const synced = new Date(lastSyncedAt).getTime();
  if (Number.isNaN(synced)) return false;
  return Date.now() - synced > STALE_SYNC_THRESHOLD_MS;
}

function formatExpiresLabel(
  value: string | null,
  formatDate: (iso: string) => string,
): string | null {
  if (!value) return null;
  try {
    const date = new Date(value);
    const now = new Date();
    const days = Math.round((date.getTime() - now.getTime()) / 86_400_000);
    const formatted = formatDate(value);
    if (days < 0) return `${formatted} (expired)`;
    if (days <= 14) return `${formatted} (in ${days} days)`;
    return formatted;
  } catch {
    return value;
  }
}
