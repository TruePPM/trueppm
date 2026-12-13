/**
 * MCP "connect an AI assistant" reveal panel (#1481, #1846).
 *
 * Rendered inside the one-time raw-token reveal for an `mcp:read` token on the
 * Personal Access Tokens page (`PersonalAccessTokensPage`) — the only surface that
 * mints one. The MCP read surface admits owner-scoped (personal) tokens only
 * (`TokenIsOwnerScoped`, #1712), so the project/program Integrations page no longer
 * offers the scope and no longer renders this panel: the config it produced there
 * 401'd the MCP server at boot (#2890).
 *
 * The snippet's shape is the single source of truth for the config: the command
 * is `trueppm-mcp`, the env vars are `TRUEPPM_API_URL` (the instance origin; the
 * server appends `/api/v1`) and `TRUEPPM_API_TOKEN`. Keep it in step with
 * `packages/website/src/content/docs/administration/mcp-server.md` and the `trueppm-mcp` package.
 *
 * The install line is part of the affordance, not decoration (#2890): the config
 * names a `trueppm-mcp` executable, and a client told only to "add this and restart"
 * gets command-not-found on the restart. `pip install trueppm-mcp` matches what
 * `features/mcp-connect.md` and the package README tell people to run.
 */

import { Button } from '@/components/Button';
import { useState } from 'react';
import { MCP_EXAMPLE_PROMPTS } from '@/lib/mcpExamplePrompts';
import { CheckIcon } from '@/components/Icons';

/**
 * How to get the `trueppm-mcp` executable the generated config invokes.
 *
 * `pip` rather than `uvx`: the config's `"command": "trueppm-mcp"` needs the
 * executable on PATH, which `pip install` gives and `uvx` (a run-time fetcher)
 * does not. Kept as an exported constant so a unit test can pin it against the
 * package name and the docs.
 */
export const MCP_INSTALL_COMMAND = 'pip install trueppm-mcp';

/**
 * Instance base URL the MCP server points at, derived from the browser origin.
 *
 * The web app talks to the API over the relative `/api/v1`, so the origin is
 * the self-hosted instance. `trueppm-mcp` appends `/api/v1` itself, so the
 * snippet must carry only the origin. Falls back to a placeholder when there is
 * no browser origin (server render / test env).
 */
export function instanceUrl(): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return origin || 'https://your-trueppm-instance.example.com';
}

/**
 * Build the `claude_desktop_config.json` snippet. Kept as a pure, exported
 * helper so a unit test can assert the exact command / env / URL / token shape
 * against the `trueppm-mcp` package and the admin doc.
 */
export function buildClaudeDesktopConfig(apiUrl: string, token: string): string {
  const config = {
    mcpServers: {
      trueppm: {
        command: 'trueppm-mcp',
        env: {
          TRUEPPM_API_URL: apiUrl,
          TRUEPPM_API_TOKEN: token,
        },
      },
    },
  };
  return JSON.stringify(config, null, 2);
}

/**
 * One-time reveal for an `mcp:read` token: the raw token plus a copy-paste
 * `claude_desktop_config.json` snippet. The snippet's shape must stay in step
 * with `packages/website/src/content/docs/administration/mcp-server.md` and the `trueppm-mcp` package — the
 * command is `trueppm-mcp`, the env vars are `TRUEPPM_API_URL` (the instance
 * origin; the server appends `/api/v1`) and `TRUEPPM_API_TOKEN`.
 */
export function McpConnectPanel({
  token,
  onClose,
  titleId,
}: {
  token: string;
  onClose: () => void;
  /**
   * Reuses the host dialog's `aria-labelledby` target id. The host may swap
   * its body from a create form to this reveal mid-mount (#4085) — if the
   * dialog's `aria-labelledby` still points at the create form's (now
   * unmounted) heading id, the dialog's accessible name goes stale the
   * instant this panel replaces it. Omit only when no host dialog labels
   * itself by this component's heading.
   */
  titleId?: string;
}) {
  const config = buildClaudeDesktopConfig(instanceUrl(), token);
  return (
    <>
      <h2 id={titleId} className="text-sm font-semibold text-neutral-text-primary mb-2" aria-live="polite">
        Token created — copy it now
      </h2>
      <p className="text-xs text-semantic-critical mb-3">
        This is the only time you&apos;ll see this token. Store it somewhere safe; it can&apos;t be
        retrieved again.
      </p>

      <label
        htmlFor="mcp-token-value"
        className="block mb-1 text-[12px] font-medium text-neutral-text-primary"
      >
        Your token
      </label>
      <div className="flex items-center gap-2 mb-4">
        <input
          id="mcp-token-value"
          readOnly
          value={token}
          onFocus={(e) => e.currentTarget.select()}
          aria-label="New API token"
          className="tppm-mono flex-1 h-8 px-2 text-[12px] border border-neutral-border rounded bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        />
        <CopyButton value={token} label="Copy" accessibleName="Copy token" />
      </div>

      <div className="flex items-center gap-2 mb-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-neutral-text-secondary">
          Connect an AI assistant
        </span>
        <span className="h-px flex-1 bg-neutral-border/55" />
      </div>
      {/* An <ol> rather than hand-numbered <span>s: this is the house pattern for
          a guided walkthrough (see WorkspaceEmailPage's GMAIL_HELP_BODY), and it
          is what gives assistive tech "item 1 of 2" without the numerals having
          to be literal text. */}
      <ol className="list-decimal pl-4 mb-3 space-y-3 text-[12px] text-neutral-text-secondary">
        <li>
          <p className="mb-1.5">Install the server, so your client has something to launch:</p>
          <div className="flex items-start gap-2">
            <pre
              role="group"
              aria-label="Install command"
              className="tppm-mono flex-1 overflow-x-auto whitespace-pre px-3 py-2 text-[12px] border border-neutral-border rounded bg-neutral-surface-sunken text-neutral-text-primary"
            >
              {MCP_INSTALL_COMMAND}
            </pre>
            <CopyButton
              value={MCP_INSTALL_COMMAND}
              label="Copy"
              accessibleName="Copy install command"
            />
          </div>
        </li>
        <li>
          <p className="mb-1.5">
            Add this to your MCP client&apos;s config — for Claude Desktop that&apos;s{' '}
            <span className="tppm-mono">claude_desktop_config.json</span> — then restart the
            client.
          </p>
          <div className="flex items-start gap-2">
            <pre
              role="group"
              aria-label="claude_desktop_config.json snippet"
              className="tppm-mono flex-1 max-h-64 overflow-auto whitespace-pre px-3 py-2 text-[12px] border border-neutral-border rounded bg-neutral-surface-sunken text-neutral-text-primary"
            >
              {config}
            </pre>
            <CopyButton value={config} label="Copy config" accessibleName="Copy config" />
          </div>
        </li>
      </ol>

      <McpTryAsking />

      <div className="flex items-center justify-between">
        <a
          href="https://docs.trueppm.com/administration/mcp-server"
          target="_blank"
          rel="noopener noreferrer"
          className="rounded text-[12px] text-brand-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          MCP server setup →
        </a>
        <DoneButton onClose={onClose} />
      </div>
    </>
  );
}

/**
 * "Try asking:" — the curated example prompts (#1847). Once the client is wired
 * up, an evaluator's biggest question is "what do I type?" This surfaces the
 * canonical starter set from the shared single-source-of-truth constant, so the
 * connect dialog, the demo landing, and the docs never drift apart. Static copy,
 * no interaction — a labeled list, not a control.
 */
function McpTryAsking() {
  return (
    <div className="mb-3">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-neutral-text-secondary">
          Try asking
        </span>
        <span className="h-px flex-1 bg-neutral-border/55" />
      </div>
      <ul className="space-y-1">
        {MCP_EXAMPLE_PROMPTS.map((prompt) => (
          <li key={prompt} className="flex gap-2 text-[12px] text-neutral-text-secondary">
            <span aria-hidden="true" className="text-brand-primary">
              &ldquo;
            </span>
            <span>{prompt}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Keyboard-operable copy-to-clipboard button with a transient confirmation. */
export function CopyButton({
  value,
  label,
  accessibleName,
}: {
  value: string;
  label: string;
  accessibleName: string;
}) {
  const [result, setResult] = useState<'idle' | 'copied' | 'failed'>('idle');

  async function copy() {
    // A missing clipboard (insecure context) throws here too. The failure must
    // show, or a blocked copy is indistinguishable from a dead button.
    try {
      await navigator.clipboard.writeText(value);
      setResult('copied');
    } catch {
      setResult('failed');
    }
    window.setTimeout(() => setResult('idle'), 2000);
  }

  return (
    <Button
      type="button"
      onClick={() => void copy()}
      aria-label={accessibleName}
      className="shrink-0"
    >
      {result === 'copied' ? (
        <>
          Copied
          <CheckIcon className="inline-block h-3 w-3 align-[-0.125em] ml-1" aria-hidden="true" />
        </>
      ) : result === 'failed' ? (
        'Copy failed'
      ) : (
        label
      )}
    </Button>
  );
}

export function DoneButton({ onClose }: { onClose: () => void }) {
  return (
    <button
      type="button"
      onClick={onClose}
      className="h-8 px-3 rounded border border-neutral-border text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
    >
      Done
    </button>
  );
}
