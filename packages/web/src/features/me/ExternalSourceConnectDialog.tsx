/**
 * External source connect wizard (#1421, ADR-0313).
 *
 * An in-page, PAT-based multi-step dialog that fills the seam #1420/ADR-0291 left
 * on the Connected Accounts "Available sources" section. There is no OAuth
 * redirect in OSS (that is Enterprise per ADR-0097) — connecting an external
 * source is a form that ships the user's own API token to
 * `PUT /me/connections/<source>/`, which the backend allow-lists + verifies
 * before storing. The dialog therefore replaces the design's "generic OAuth
 * consent" screen with a credential step, keeping the read-only / never-writes
 * reassurance framing.
 *
 * Steps:
 *   1. credentials — deployment (Cloud | Server/DC) + site URL + (Cloud) account
 *                    email + API token / PAT (+ read-only scopes note)
 *   2. configure   — what to pull (assigned-to-me default | custom JQL) + projects
 *   3. connecting  — spinner while the PUT (and a first sync) resolve
 *
 * Jira Cloud (Atlassian-hosted) and self-hosted Data Center / Server differ only
 * on the credential step: Server/DC authenticates with a Personal Access Token
 * (no account email) and its host must be operator-allow-listed (#2270,
 * ADR-0589). The choice rides to the backend as `deployment`.
 *
 * A `422`/`400` (rejected credential or disallowed host) returns to the
 * credential step with the backend `detail` shown inline.
 */

import { type FormEvent, useId, useState } from 'react';
import {
  type ConnectExternalSourceInput,
  type ExternalConnectionSummary,
  extractConnectionError,
  useConnectExternalSource,
  useSyncExternalSource,
} from '@/hooks/useExternalConnection';
import type { ExternalTaskSourceEntry } from '@/features/integrations/registry';
import { SourceMark } from '@/features/integrations/SourceMark';
import { CheckIcon } from '@/components/Icons';
import { useFocusTrap } from '@/hooks/useFocusTrap';

type Step = 'credentials' | 'configure' | 'connecting';
type Deployment = 'cloud' | 'server';

const DEFAULT_JQL = 'assignee = currentUser() AND statusCategory != Done';

const READ_ONLY_SCOPES = [
  'View issues assigned to you',
  'View issue status, due dates and links',
  'Read your project and board names',
];

interface Props {
  source: ExternalTaskSourceEntry;
  onDismiss: () => void;
  /** Called after a successful connect (before dismiss) so the page can react. */
  onConnected?: () => void;
  /**
   * The stored connection when reconnecting or changing the filter (#3247). The
   * server rebuilds `config` wholesale from the submitted payload, so a blank
   * wizard would silently replace the stored JQL / project keys with the
   * defaults. Everything but the secret (never returned) is pre-filled.
   */
  connection?: ExternalConnectionSummary | null;
}

export function ExternalSourceConnectDialog({ source, onDismiss, onConnected, connection }: Props) {
  const titleId = useId();
  const descId = useId();
  const [step, setStep] = useState<Step>('credentials');

  // Source settings live under `config` (#4292); the top-level keys are the deprecated fallback.
  const stored = connection?.config;
  const storedJql = stored?.jql ?? connection?.jql;
  const [deployment, setDeployment] = useState<Deployment>(
    (stored?.deployment ?? connection?.deployment) === 'server' ? 'server' : 'cloud',
  );
  const [baseUrl, setBaseUrl] = useState(connection?.base_url ?? '');
  const [accountEmail, setAccountEmail] = useState(stored?.account_email ?? connection?.account_email ?? '');
  const [secret, setSecret] = useState('');
  const [pullMode, setPullMode] = useState<'assigned' | 'jql'>(storedJql ? 'jql' : 'assigned');
  const [jql, setJql] = useState(storedJql || DEFAULT_JQL);
  const [projects, setProjects] = useState((stored?.project_keys ?? connection?.project_keys ?? []).join(', '));
  const [error, setError] = useState<string | null>(null);

  const connect = useConnectExternalSource(source.provider);
  const sync = useSyncExternalSource(source.provider);

  // Re-seat focus on every step change (focusKey) — a persistent multi-state
  // modal must move focus into the newly-revealed step, not leave it
  // stranded on the prior step's (now-unmounted) control. The 'connecting'
  // step has no field, so the trap's no-focusables fallback seats the panel
  // itself rather than dropping to <body> behind the still-open scrim.
  // Escape closes the dialog — but never mid-connect, where the request is
  // already on the wire and a dismiss would orphan the spinner.
  const panelRef = useFocusTrap<HTMLDivElement>(
    true,
    step !== 'connecting' ? onDismiss : undefined,
    step,
  );

  function parseProjectKeys(): string[] {
    // Split on commas/whitespace, upper-case, dedupe — Jira project keys are
    // short upper-case tokens (RIV, BAY). Empty → no project filter.
    //
    // The backend ANDs these onto the pull query — the default one *and* a custom
    // JQL — so the filter can only narrow what leaves Jira, never widen it
    // (#2888). It re-validates the key shape, so a bad key comes back as a 400 on
    // this field rather than being stored and silently ignored.
    const keys = projects
      .split(/[\s,]+/)
      .map((k) => k.trim().toUpperCase())
      .filter(Boolean);
    return Array.from(new Set(keys));
  }

  function handleCredentialsNext(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setStep('configure');
  }

  function handleConnect(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const input: ConnectExternalSourceInput = {
      deployment,
      secret,
      base_url: baseUrl.trim(),
      // Account email is Cloud-only (Basic auth needs it); Server/DC authenticates
      // with a Bearer PAT alone, so the field is omitted entirely for `server`.
      ...(deployment === 'cloud' ? { account_email: accountEmail.trim() } : {}),
      // Assigned-to-me is the backend's default when no JQL is stored, so the
      // recommended mode sends an empty filter rather than duplicating the query.
      jql: pullMode === 'jql' ? jql.trim() : '',
      project_keys: parseProjectKeys(),
    };
    setStep('connecting');
    connect.mutate(input, {
      onSuccess: () => {
        // Kick off the first pull so items start populating; fire-and-forget —
        // the connected card reflects "first sync in progress" from the null
        // last_synced_at until the worker lands, and a 429 cooldown here is
        // harmless (a pull is already scheduled).
        sync.mutate();
        onConnected?.();
        onDismiss();
      },
      onError: (err) => {
        // Verification failures are always credential/host related (the verify
        // call hits /myself, not the JQL) — return to that step to fix them.
        setError(
          extractConnectionError(err, `Could not connect to ${source.name}. Check your details and try again.`),
        );
        setStep('credentials');
      },
    });
  }

  // Account email is required for Cloud (Basic auth) but not Server/DC (PAT Bearer).
  const canSubmitCredentials =
    baseUrl.trim() !== '' &&
    secret.trim() !== '' &&
    (deployment === 'server' || accountEmail.trim() !== '');

  const isServer = deployment === 'server';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-neutral-overlay motion-safe:animate-scrim-fade"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && step !== 'connecting') onDismiss();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="bg-neutral-surface border border-neutral-border rounded-card w-full max-w-md mx-4 p-5 motion-safe:animate-modal-scale-in focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
      >
        <div className="flex items-center gap-2.5 mb-1">
          <SourceMark sourceType={source.provider} label={source.name} />
          <h2 id={titleId} className="text-sm font-semibold text-neutral-text-primary">
            Connect {source.name}
          </h2>
        </div>

        {step === 'credentials' && (
          <form onSubmit={handleCredentialsNext} className="flex flex-col gap-3">
            <p id={descId} className="text-xs text-neutral-text-secondary">
              This connection is personal to you and <strong className="text-neutral-text-primary">read-only</strong> —
              TruePPM pulls your assigned issues into My Work and never writes back to {source.name}.
            </p>

            {/* Deployment gates which fields render, so it is the first choice.
                Native radios (visually a segmented control) give arrow-key roving
                + grouping for free; the <legend> supplies the group label. */}
            <fieldset className="flex flex-col gap-1">
              <legend className="text-[12px] font-medium text-neutral-text-primary mb-1">Deployment</legend>
              <div className="flex rounded-control border border-neutral-border overflow-hidden">
                {([
                  { value: 'cloud', label: 'Cloud' },
                  { value: 'server', label: 'Data Center / Server' },
                ] as const).map((opt) => (
                  <label
                    key={opt.value}
                    className={`flex-1 h-9 flex items-center justify-center text-[13px] font-medium cursor-pointer transition-colors ${
                      deployment === opt.value
                        ? 'bg-brand-primary text-neutral-text-inverse'
                        : 'bg-neutral-surface text-neutral-text-secondary hover:bg-neutral-surface-sunken'
                    }`}
                  >
                    <input
                      type="radio"
                      name="jira-deployment"
                      value={opt.value}
                      checked={deployment === opt.value}
                      onChange={() => setDeployment(opt.value)}
                      className="sr-only"
                    />
                    {opt.label}
                  </label>
                ))}
              </div>
            </fieldset>

            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-medium text-neutral-text-primary">Site URL</span>
              <input
                // eslint-disable-next-line jsx-a11y/no-autofocus -- multi-step dialog: wins the focus-trap seat over the earlier sr-only deployment radios (#4085)
                autoFocus
                type="url"
                required
                placeholder={isServer ? 'https://jira.your-company.com' : 'https://your-team.atlassian.net'}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                className="h-9 px-3 text-[13px] border border-neutral-border rounded-control bg-neutral-surface-raised focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
              />
              {isServer && (
                // Set the expectation before submit: a self-hosted host must be
                // operator-allow-listed, so a subsequent rejection reads as policy,
                // not a bug. secondary text on surface (not sunken) stays AA-legible.
                <span className="text-xs text-neutral-text-secondary">
                  Your TruePPM operator must allow-list this host before it can be connected.
                </span>
              )}
            </label>
            {!isServer && (
              <label className="flex flex-col gap-1">
                <span className="text-[12px] font-medium text-neutral-text-primary">Account email</span>
                <input
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="you@your-team.com"
                  value={accountEmail}
                  onChange={(e) => setAccountEmail(e.target.value)}
                  className="h-9 px-3 text-[13px] border border-neutral-border rounded-control bg-neutral-surface-raised focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
                />
              </label>
            )}
            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-medium text-neutral-text-primary">
                {isServer ? 'Personal access token' : 'API token'}
              </span>
              <input
                type="password"
                required
                autoComplete="new-password"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                className="h-9 px-3 text-[13px] border border-neutral-border rounded-control bg-neutral-surface-raised focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
              />
              <span className="text-xs text-neutral-text-secondary">
                {isServer
                  ? `Create a personal access token in your ${source.name} Data Center profile (read-only). It is encrypted at rest and never shown again.`
                  : `Create a read-only API token in your ${source.name} Cloud account. It is encrypted at rest and never shown again.`}
              </span>
            </label>

            <div className="flex flex-col gap-1.5 rounded-control border border-neutral-border bg-neutral-surface-sunken px-3 py-2.5">
              <span className="text-xs font-semibold uppercase tracking-wide text-semantic-on-track">
                Read-only access
              </span>
              {/* text-primary (not -secondary): text-secondary on surface-sunken is
                  4.36:1 (below AA), and this panel *is* the trust reassurance, so it
                  must be legible — same rationale as the trust-badge row on the page. */}
              <ul className="flex flex-col gap-1">
                {READ_ONLY_SCOPES.map((scope) => (
                  <li key={scope} className="flex items-center gap-2 text-[12px] text-neutral-text-primary">
                    <CheckIcon className="text-semantic-on-track inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
                    {scope}
                  </li>
                ))}
              </ul>
              <span className="mt-0.5 text-[12px] text-neutral-text-primary">
                TruePPM <strong>cannot create or edit</strong> anything in {source.name}.
              </span>
            </div>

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
                disabled={!canSubmitCredentials}
                // not a placeholder (rule 122 scope): disabled until the required input is provided
                className="h-8 px-3 rounded-control bg-brand-primary text-neutral-text-inverse text-[13px] font-medium hover:bg-brand-primary-dark disabled:opacity-50 focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-brand-primary focus:outline-none"
              >
                Continue
              </button>
            </div>
          </form>
        )}

        {step === 'configure' && (
          <form onSubmit={handleConnect} className="flex flex-col gap-3">
            <p id={descId} className="text-xs text-neutral-text-secondary">
              Choose what to pull into My Work. Only items matching this end up in
              your list.
            </p>

            <fieldset className="flex flex-col gap-2">
              <legend className="text-[12px] font-medium text-neutral-text-primary mb-1">What to pull</legend>
              <label className="flex items-center gap-2.5 text-[13px] text-neutral-text-primary">
                <input
                  // eslint-disable-next-line jsx-a11y/no-autofocus -- multi-step dialog: re-seats the focus trap on this step's first control (#4085)
                  autoFocus
                  type="radio"
                  name="pull-mode"
                  checked={pullMode === 'assigned'}
                  onChange={() => setPullMode('assigned')}
                  className="accent-brand-primary"
                />
                Issues assigned to me
                <span className="text-xs font-medium text-brand-primary bg-brand-primary-light rounded-full px-2 py-0.5">
                  Recommended
                </span>
              </label>
              <label className="flex items-center gap-2.5 text-[13px] text-neutral-text-primary">
                <input
                  type="radio"
                  name="pull-mode"
                  checked={pullMode === 'jql'}
                  onChange={() => setPullMode('jql')}
                  className="accent-brand-primary"
                />
                A specific JQL filter
              </label>
              {pullMode === 'jql' && (
                <label className="flex flex-col gap-1">
                  <span className="sr-only">JQL filter</span>
                  <textarea
                    aria-label="JQL filter"
                    rows={2}
                    value={jql}
                    onChange={(e) => setJql(e.target.value)}
                    className="px-3 py-2 font-mono text-[12px] border border-neutral-border rounded-control bg-neutral-surface-raised focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
                  />
                </label>
              )}
            </fieldset>

            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-medium text-neutral-text-primary">
                Projects <span className="text-neutral-text-secondary">(optional)</span>
              </span>
              <input
                type="text"
                placeholder="RIV, BAY"
                value={projects}
                onChange={(e) => setProjects(e.target.value)}
                className="h-9 px-3 text-[13px] border border-neutral-border rounded-control bg-neutral-surface-raised focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
              />
              <span className="text-xs text-neutral-text-secondary">
                Comma-separated project keys. Narrows whatever you chose above, so only
                issues in these projects are pulled. Leave blank for all.
              </span>
            </label>

            {/* Connecting turns the background poll on (#2707), so the step that commits to
                it has to say so. A reconnect keeps whatever the owner already chose. */}
            {!connection?.exists && (
              <p className="text-xs text-neutral-text-secondary">
                TruePPM will check {source.name} for new items about every 15 minutes. You can
                turn this off in Connected Accounts.
              </p>
            )}

            {error && (
              <p className="text-[12px] text-semantic-critical" role="alert">
                {error}
              </p>
            )}

            <div className="flex justify-between gap-2 mt-1">
              <button
                type="button"
                onClick={() => { setError(null); setStep('credentials'); }}
                className="h-8 px-3 rounded-control border border-neutral-border bg-transparent text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none"
              >
                Back
              </button>
              <button
                type="submit"
                className="h-8 px-3 rounded-control bg-brand-primary text-neutral-text-inverse text-[13px] font-medium hover:bg-brand-primary-dark focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-brand-primary focus:outline-none"
              >
                Start importing
              </button>
            </div>
          </form>
        )}

        {step === 'connecting' && (
          <div className="flex flex-col items-center gap-3 py-8" aria-live="polite">
            <span
              aria-hidden="true"
              className="h-8 w-8 rounded-full border-2 border-brand-primary border-t-transparent motion-safe:animate-spin"
            />
            <p id={descId} className="text-[13px] text-neutral-text-secondary">
              Connecting to {source.name}…
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
