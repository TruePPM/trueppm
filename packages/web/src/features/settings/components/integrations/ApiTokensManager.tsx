/**
 * API tokens list + create (one-time reveal) + revoke for the Integrations page
 * (#600). Works at project and program scope via the `scope` prop.
 *
 * The one-time-reveal contract: the raw token is shown exactly once, in the
 * create modal's success state, with a copy button and an explicit "you won't
 * see this again" warning. After the modal closes it is unrecoverable.
 *
 * A token is minted with a capability scope (issue 601, ADR-0186 §F). At project
 * and program scope the dialog offers `api:full` (read + write, for CI / inbound
 * sync) and `api:read` (read-only, bound to this project or program, ADR-1722).
 *
 * `mcp:read` is deliberately NOT offered here (#2890). A token minted at project
 * or program scope has a null `owner`, and the MCP read surface admits owner-scoped
 * (personal) tokens only (`TokenIsOwnerScoped`, #1712) — so the config this page
 * used to generate 401'd the MCP server at `verify_auth()` on its very first boot,
 * with no message pointing at the cause. The server now rejects the scope on this
 * endpoint too; the connect affordance lives on the Personal Access Tokens page,
 * which mints the credential the read surface actually accepts.
 */

import { Button } from '@/components/Button';
import { useState } from 'react';
import { Link } from 'react-router';
import { isAxiosError } from 'axios';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { SettingsCard } from '../../SettingsShell';
import {
  useApiTokens,
  useCreateApiToken,
  useRevokeApiToken,
  type ApiToken,
  type ApiTokenScope,
  type CreatedApiToken,
} from '@/hooks/useApiTokens';
import type { IntegrationScope } from '@/hooks/useWebhooks';
import { ConfirmDialog } from './WebhooksManager';
import { CopyButton, DoneButton, buildClaudeDesktopConfig } from './McpConnectPanel';

// Re-exported for the existing unit test and any other consumers that imported
// the helper from this module before it was extracted into McpConnectPanel.tsx.
export { buildClaudeDesktopConfig };

export interface ApiTokensManagerProps {
  scope: IntegrationScope;
}

/** Whether a listed token is confined to reads, by either read-only scope. */
function isReadOnly(scopes: ApiTokenScope[]): boolean {
  return (
    (scopes.includes('mcp:read') || scopes.includes('api:read')) &&
    // A row that also carries a full scope resolves to full authority server-side.
    !scopes.some((s) => s === 'api:full' || s === 'legacy:full')
  );
}

export function ApiTokensManager({ scope }: ApiTokensManagerProps) {
  const { data: tokens, isLoading, isError, refetch } = useApiTokens(scope);
  const revoke = useRevokeApiToken(scope);

  const [creating, setCreating] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState<ApiToken | null>(null);

  const active = tokens?.filter((t) => !t.is_revoked) ?? [];

  return (
    <SettingsCard>
      <div data-settings-field={scope.kind === 'program' ? 'Program API tokens' : 'Inbound API tokens'} className="px-4 pt-3.5 pb-2 flex items-center justify-between border-b border-neutral-border/55">
        <div className="flex items-center gap-2">
          <h2 className="text-[14px] font-semibold text-neutral-text-primary">
            {scope.kind === 'program' ? 'Program API tokens' : 'Inbound API tokens'}
          </h2>
          {tokens && (
            <span
              role="img"
              className="text-[12px] text-neutral-text-secondary tppm-mono"
              aria-label={`${active.length} active tokens`}
            >
              {active.length}
            </span>
          )}
        </div>
        <Button
          type="button"
          onClick={() => setCreating(true)}
          size="sm"
        >
          Create token
        </Button>
      </div>

      <p className="px-4 pt-3 text-[12px] text-neutral-text-secondary">
        {scope.kind === 'program'
          ? "Program API tokens authenticate scripts and integrations that read or modify a project in this program via the REST API, limited to projects the token's creator is a member of."
          : 'API tokens authenticate scripts and integrations that read or modify this project’s data via the REST API.'}
      </p>

      <div className="px-4 py-3">
        {isLoading ? (
          <div role="status" className="space-y-2" aria-busy="true" aria-label="Loading tokens">
            <div className="h-4 w-3/4 bg-neutral-surface-sunken rounded motion-safe:animate-pulse" />
            <div className="h-4 w-1/2 bg-neutral-surface-sunken rounded motion-safe:animate-pulse" />
          </div>
        ) : isError ? (
          <div className="flex items-center gap-3">
            <p className="text-[13px] text-neutral-text-secondary flex-1">
              Couldn&apos;t load tokens.
            </p>
            <button
              type="button"
              onClick={() => void refetch()}
              className="h-7 px-3 text-[12px] font-medium border border-neutral-border rounded text-neutral-text-primary hover:bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              Retry
            </button>
          </div>
        ) : !tokens || tokens.length === 0 ? (
          <p className="text-[13px] text-neutral-text-secondary">
            No tokens yet. Generate one to let CI or external tools push tasks into{' '}
            {scope.kind === 'program' ? 'any project in this program' : 'this project'}.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {tokens.map((tok) => (
              <li
                key={tok.id}
                className={[
                  'flex items-center gap-2 min-w-0 py-1.5 border-b border-neutral-border/40 last:border-0',
                  tok.is_revoked ? 'opacity-55' : '',
                ].join(' ')}
              >
                <span className="flex flex-col min-w-0 flex-1">
                  <span className="text-[13px] text-neutral-text-primary truncate">{tok.name}</span>
                  <span className="tppm-mono text-[11px] text-neutral-text-disabled">
                    {tok.token_prefix}…
                  </span>
                </span>
                <ScopeBadge scopes={tok.scopes} />
                <span className="text-[11px] text-neutral-text-secondary shrink-0">
                  {tok.is_revoked ? 'Revoked' : tok.last_used_at ? 'in use' : 'never used'}
                </span>
                {!tok.is_revoked && (
                  <button
                    type="button"
                    onClick={() => setConfirmRevoke(tok)}
                    className="h-6 px-2 text-[11px] font-medium rounded border border-neutral-border text-semantic-critical hover:bg-neutral-surface-sunken shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical focus-visible:ring-offset-1"
                  >
                    Revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <ScopesReference />

      {creating && <CreateTokenModal scope={scope} onClose={() => setCreating(false)} />}

      {confirmRevoke && (
        <ConfirmDialog
          title="Revoke token?"
          body={`"${confirmRevoke.name}" will stop working immediately. Integrations using it will fail until re-issued.`}
          confirmLabel="Revoke token"
          pending={revoke.isPending}
          onCancel={() => setConfirmRevoke(null)}
          onConfirm={() => {
            revoke.mutate(confirmRevoke.id, { onSuccess: () => setConfirmRevoke(null) });
          }}
        />
      )}
    </SettingsCard>
  );
}

/**
 * Compact scope pill for a token row. Renders nothing when the token has no
 * scopes yet — this component develops in parallel with the backend (issue
 * 601), and a not-yet-rebased API omits the field entirely.
 */
function ScopeBadge({ scopes }: { scopes: ApiTokenScope[] | undefined }) {
  if (!scopes || scopes.length === 0) return null;
  const readOnly = isReadOnly(scopes);
  // A `webhooks:manage` token (minted by API call, ADR-1536) manages this
  // project's or program's outbound webhooks and nothing else; calling it "Full"
  // would overstate it. A row that also carries a full scope resolves to full.
  const webhooksOnly =
    scopes.includes('webhooks:manage') &&
    !scopes.some((s) => s === 'api:full' || s === 'legacy:full');
  const label = readOnly ? 'Read-only' : webhooksOnly ? 'Webhooks only' : 'Full';
  return (
    <span
      className={[
        'shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded',
        readOnly
          ? 'bg-brand-primary/10 text-brand-primary'
          : 'bg-neutral-surface-sunken text-neutral-text-secondary',
      ].join(' ')}
    >
      {label}
    </span>
  );
}

function ScopesReference() {
  return (
    <div className="px-4 pb-3 pt-1">
      <p className="text-[11px] text-neutral-text-secondary">
        Tokens authenticate inbound requests as{' '}
        <span className="tppm-mono">Authorization: Bearer tppm_…</span>. A token sees only the data
        its scope allows.
      </p>
    </div>
  );
}

function CreateTokenModal({ scope, onClose }: { scope: IntegrationScope; onClose: () => void }) {
  const create = useCreateApiToken(scope);
  const [name, setName] = useState('');
  const [tokenScope, setTokenScope] = useState<MintableScope>('api:full');
  const [expiresAt, setExpiresAt] = useState('');
  const readOnly = tokenScope === 'api:read';
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedApiToken | null>(null);

  // Multi-state dialog (#1776): the trap re-seats focus when the phase flips from
  // the create form to the one-time-reveal panel, so focus never drops to <body>
  // when the form controls unmount. Escape is guarded while the create mutation
  // is in-flight and once the token is revealed, mirroring the backdrop guard.
  const phase = created ? 'reveal' : 'form';
  const trapRef = useFocusTrap<HTMLDivElement>(
    true,
    () => {
      if (!create.isPending && !created) onClose();
    },
    phase,
  );

  function handleCreate() {
    if (name.trim().length === 0) {
      setError('Give the token a name.');
      return;
    }
    if (readOnly && !expiresAt) {
      setError('Set an expiration date. A read-only token must expire.');
      return;
    }
    setError(null);
    create.mutate(
      {
        name: name.trim(),
        scopes: [tokenScope],
        // End of the chosen day, so the token works through that whole day.
        ...(readOnly && { expires_at: new Date(`${expiresAt}T23:59:59`).toISOString() }),
      },
      {
        onSuccess: (data) => setCreated(data),
        onError: (e) => setError(extractError(e)),
      },
    );
  }

  return (
    <div
      ref={trapRef}
      role="dialog"
      aria-modal="true"
      aria-label={created ? 'Token created' : 'Create API token'}
      tabIndex={-1}
      className="fixed inset-0 z-[70] flex items-center justify-center bg-neutral-overlay p-4 focus:outline-none"
      onPointerDown={(e) => {
        // Once the token is revealed, a stray backdrop click must NOT dismiss it
        // — the plaintext is shown once and is unrecoverable (#2205). Gate on
        // !created so only the pre-creation form closes on an outside click.
        if (e.target === e.currentTarget && !create.isPending && !created) onClose();
      }}
    >
      <div className="bg-neutral-surface border border-neutral-border rounded-card w-full p-5 max-w-md">
        {created ? (
          <PlainTokenReveal token={created.token} onClose={onClose} />
        ) : (
          <>
            <h2 className="text-sm font-semibold text-neutral-text-primary mb-3">
              Create API token
            </h2>
            <label
              htmlFor="api-token-name"
              className="block mb-1 text-[13px] font-medium text-neutral-text-primary"
            >
              Name
            </label>
            <input
              id="api-token-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Jira Production"
              className="w-full h-8 px-2 text-[13px] border border-neutral-border rounded bg-neutral-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            />

            <TokenScopePicker scope={scope} value={tokenScope} onChange={setTokenScope} />

            {readOnly && (
              <label className="mt-3 flex flex-col gap-1">
                <span className="text-[13px] font-medium text-neutral-text-primary">
                  Expiration (required)
                </span>
                <input
                  type="date"
                  value={expiresAt}
                  min={isoDateFromNow(1)}
                  max={isoDateFromNow(MAX_READ_TOKEN_DAYS)}
                  required
                  onChange={(e) => setExpiresAt(e.target.value)}
                  className="h-8 px-2 text-[13px] border border-neutral-border rounded bg-neutral-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
                />
                <span className="text-[12px] text-neutral-text-secondary">
                  Up to one year from today.
                </span>
              </label>
            )}

            <McpSignpost />

            {error && (
              <p className="text-[12px] text-semantic-critical mt-2" role="alert">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                onClick={onClose}
                disabled={create.isPending}
                className="h-8 px-3 rounded border border-neutral-border text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary disabled:border-neutral-border/55 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
              >
                Cancel
              </button>
              <Button
                type="button"
                onClick={handleCreate}
                disabled={create.isPending}
              >
                {create.isPending ? 'Creating…' : 'Create token'}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

type MintableScope = Extract<ApiTokenScope, 'api:full' | 'api:read'>;

/**
 * Last day offered for a read-only token. The server refuses anything past 365 days
 * from now; the chosen day is sent as its last second, so 365 itself could overshoot.
 */
const MAX_READ_TOKEN_DAYS = 364;

/** The local calendar date `days` from today, as a date input expects it. */
function isoDateFromNow(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Full access or read-only. `webhooks:manage` stays API-only (ADR-1536) and
 * `mcp:read` is refused at this scope, so neither is offered.
 */
function TokenScopePicker({
  scope,
  value,
  onChange,
}: {
  scope: IntegrationScope;
  value: MintableScope;
  onChange: (v: MintableScope) => void;
}) {
  const target = scope.kind === 'program' ? "this program's projects" : 'this project';
  const options: { scope: MintableScope; label: string; help: string }[] = [
    {
      scope: 'api:full',
      label: 'Full access (inbound sync)',
      help: `Lets CI or external tools push tasks into ${target}.`,
    },
    {
      scope: 'api:read',
      label: 'Read-only (reports and dashboards)',
      help: `Reads burn, flow, milestone and forecast data for ${target}, and the full schedule, including task notes, as MS Project XML. It can't make any changes.`,
    },
  ];
  return (
    <fieldset className="mt-4">
      <legend className="mb-1.5 text-[13px] font-medium text-neutral-text-primary">
        What is this token for?
      </legend>
      <div className="flex flex-col gap-2">
        {options.map((opt) => {
          const selected = value === opt.scope;
          const inputId = `api-token-scope-${opt.scope.replace(':', '-')}`;
          return (
            <label
              key={opt.scope}
              htmlFor={inputId}
              className={[
                'flex gap-2.5 p-2.5 rounded-control border cursor-pointer',
                selected
                  ? 'border-brand-primary ring-1 ring-brand-primary/40 bg-brand-primary/5'
                  : 'border-neutral-border hover:bg-neutral-surface-sunken',
              ].join(' ')}
            >
              <input
                id={inputId}
                type="radio"
                name="api-token-scope"
                value={opt.scope}
                checked={selected}
                onChange={() => onChange(opt.scope)}
                aria-describedby={`${inputId}-help`}
                className="mt-0.5 accent-brand-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
              />
              <span className="flex flex-col text-[13px] font-medium text-neutral-text-primary">
                {opt.label}
                <span
                  id={`${inputId}-help`}
                  className="text-[12px] font-normal text-neutral-text-secondary"
                >
                  {opt.help}
                </span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/**
 * Where to go for an AI assistant's token (#2890). An MCP client cannot use a
 * project or program token of any scope: the MCP read surface refuses them by type
 * (`TokenIsOwnerScoped`, #1712). This page is where people look for one.
 */
function McpSignpost() {
  return (
    <p className="mt-3 text-[12px] text-neutral-text-secondary">
      Connecting an AI assistant? Read-only MCP tokens are personal, not project-scoped — create
      one from{' '}
      <Link
        to="/me/settings/api-tokens"
        className="rounded font-medium text-brand-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
      >
        Personal Settings → API tokens
      </Link>
      . It then reads only what your own role can see.
    </p>
  );
}

/** The existing plain one-time reveal for a full-scope (`api:full` / `legacy:full`) token, unchanged. */
function PlainTokenReveal({ token, onClose }: { token: string; onClose: () => void }) {
  return (
    <>
      <h2 className="text-sm font-semibold text-neutral-text-primary mb-2" aria-live="polite">
        Token created — copy it now
      </h2>
      <p className="text-xs text-semantic-critical mb-3">
        This is the only time you&apos;ll see this token. Store it somewhere safe; it can&apos;t be
        retrieved again.
      </p>
      <div className="flex items-center gap-2 mb-4">
        <input
          readOnly
          value={token}
          onFocus={(e) => e.currentTarget.select()}
          aria-label="New API token"
          className="tppm-mono flex-1 h-8 px-2 text-[12px] border border-neutral-border rounded bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        />
        <CopyButton value={token} label="Copy" accessibleName="Copy token" />
      </div>
      <div className="flex justify-end">
        <DoneButton onClose={onClose} />
      </div>
    </>
  );
}

function extractError(e: Error): string {
  if (isAxiosError(e) && e.response?.data && typeof e.response.data === 'object') {
    const data = e.response.data as Record<string, unknown>;
    const firstKey = Object.keys(data)[0];
    if (firstKey) {
      const val = data[firstKey];
      const msg: unknown = Array.isArray(val) ? (val as unknown[])[0] : val;
      return `${firstKey}: ${String(msg)}`;
    }
  }
  return 'Something went wrong. Please try again.';
}
