import { useId, useState } from 'react';
import { Button } from '@/components/Button';
import type { WorkspaceInviteRoleValue } from '@/api/types';
import { useIsWorkspaceOwner } from '@/hooks/useIsWorkspaceOwner';
import { WORKSPACE_ADMIN_ROLE, WORKSPACE_MEMBER_ROLE } from '@/lib/workspaceRoles';
import { MAX_INVITE_ROWS, joinLinkUrl, useInviteLink, useIssueInviteLink } from './useInviteTeam';

export interface InviteRowDraft {
  key: number;
  email: string;
  role: WorkspaceInviteRoleValue;
}

/**
 * The roles an invite can carry are the WORKSPACE roles the invite API accepts:
 * Member and Admin. The design's "PM / Lead" are project roles, granted per
 * project from its Members page, so they are not offered here.
 *
 * Admin is offered only to the Owner: the server refuses an invite at or above
 * the inviter's own role, and it refuses the whole batch, so an Admin who could
 * pick Admin on one row would lose every row. Anything short of a positive
 * Owner verdict (loading, unknown) offers Member only, failing closed.
 */
const ROLE_OPTIONS: ReadonlyArray<{ value: WorkspaceInviteRoleValue; label: string }> = [
  { value: WORKSPACE_MEMBER_ROLE, label: 'Member' },
  { value: WORKSPACE_ADMIN_ROLE, label: 'Admin' },
];
const MEMBER_ONLY = ROLE_OPTIONS.filter((o) => o.value === WORKSPACE_MEMBER_ROLE);

const FIELD =
  'h-11 rounded-md border border-neutral-border bg-neutral-surface px-3 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

let nextKey = 1;
export function newInviteRow(): InviteRowDraft {
  nextKey += 1;
  return { key: nextKey, email: '', role: WORKSPACE_MEMBER_ROLE };
}

/** Rows the step would send: filled-in emails only, trimmed. */
export function filledInviteRows(rows: InviteRowDraft[]) {
  return rows.map((r) => ({ email: r.email.trim(), role: r.role })).filter((r) => r.email !== '');
}

interface Props {
  rows: InviteRowDraft[];
  onChange: (rows: InviteRowDraft[]) => void;
}

/**
 * Step 3, "Invite your team". The page owns the rows so its footer can send them
 * on "Open my workspace" and drop them on "Skip for now"; this component only
 * edits them. The shareable link is issued here, on an explicit click, because
 * issuing one revokes any link already pasted somewhere.
 */
export function InviteTeamStep({ rows, onChange }: Props) {
  const baseId = useId();
  const link = useInviteLink();
  const issue = useIssueInviteLink();
  const roleOptions = useIsWorkspaceOwner() === true ? ROLE_OPTIONS : MEMBER_ONLY;
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  function update(key: number, patch: Partial<InviteRowDraft>) {
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  async function onCreateLink() {
    setCopied(false);
    try {
      const issued = await issue.mutateAsync();
      setToken(issued.token);
    } catch {
      // The alert below renders from issue.isError.
    }
  }

  async function onCopy() {
    if (!token) return;
    try {
      await navigator.clipboard.writeText(joinLinkUrl(token));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const url = token ? joinLinkUrl(token) : null;
  const liveElsewhere = !token && link.data?.active === true;

  return (
    <div className="space-y-8">
      <fieldset>
        <legend className="text-sm font-semibold text-neutral-text-primary">Invite by email</legend>
        <ul className="mt-2 space-y-2">
          {rows.map((row, i) => (
            <li key={row.key} className="flex gap-2">
              <label htmlFor={`${baseId}-email-${row.key}`} className="sr-only">
                Email {i + 1}
              </label>
              <input
                id={`${baseId}-email-${row.key}`}
                type="email"
                autoComplete="off"
                placeholder="name@company.com"
                value={row.email}
                onChange={(e) => update(row.key, { email: e.target.value })}
                className={`${FIELD} min-w-0 flex-1`}
              />
              <label htmlFor={`${baseId}-role-${row.key}`} className="sr-only">
                Role {i + 1}
              </label>
              <select
                id={`${baseId}-role-${row.key}`}
                value={row.role}
                onChange={(e) =>
                  update(row.key, { role: Number(e.target.value) as WorkspaceInviteRoleValue })
                }
                className={`${FIELD} w-28`}
              >
                {roleOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </li>
          ))}
        </ul>
        <Button
          variant="ghost"
          className="mt-2 min-h-[44px] px-3 text-sm"
          onClick={() => onChange([...rows, newInviteRow()])}
          disabled={rows.length >= MAX_INVITE_ROWS}
        >
          + Add another
        </Button>
        <p className="mt-1 text-xs text-neutral-text-secondary">
          Invites go out when you open your workspace. Admins can manage settings and members;
          project roles are set per project.
        </p>
      </fieldset>

      <section aria-labelledby={`${baseId}-link`}>
        <h2 id={`${baseId}-link`} className="text-sm font-semibold text-neutral-text-primary">
          Or share an invite link
        </h2>
        <p className="mt-1 text-xs text-neutral-text-secondary">
          Anyone with the link can ask for an invite by email. They join as a Member. The link lasts
          7 days.
        </p>
        {url ? (
          <div className="mt-2 flex gap-2">
            <label htmlFor={`${baseId}-url`} className="sr-only">
              Invite link
            </label>
            <input
              id={`${baseId}-url`}
              readOnly
              value={url}
              onFocus={(e) => e.currentTarget.select()}
              className={`${FIELD} tppm-mono min-w-0 flex-1`}
            />
            <Button className="min-h-[44px] px-4 text-sm" onClick={() => void onCopy()}>
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        ) : (
          <Button
            variant="secondary"
            className="mt-2 min-h-[44px] px-4 text-sm"
            onClick={() => void onCreateLink()}
            disabled={issue.isPending}
          >
            {liveElsewhere ? 'Create a new link' : 'Create invite link'}
          </Button>
        )}
        {liveElsewhere && (
          <p className="mt-1 text-xs text-neutral-text-secondary">
            A link is already active. Creating a new one turns the old one off.
          </p>
        )}
        <p aria-live="polite" className="sr-only">
          {copied ? 'Invite link copied' : ''}
        </p>
        {issue.isError && (
          <p role="alert" className="mt-2 text-sm font-medium text-semantic-critical">
            We couldn’t create a link. Try again.
          </p>
        )}
      </section>
    </div>
  );
}
