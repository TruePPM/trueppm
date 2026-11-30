import { useState } from 'react';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import type { ProjectMembership } from '@/api/types';
import { AvatarInitials } from '@/components/AvatarInitials';
import { ROLE_OWNER } from '@/lib/roles';
import { RolePicker } from './RolePicker';
import { roleLabel } from '@/lib/roleLabels';

/**
 * Format an ISO timestamp as an absolute "MMM D, YYYY" date for access evidence.
 *
 * Absolute (not relative) because the compliance use case — "who has Owner
 * access and since when" — needs the calendar date a reviewer can screenshot,
 * including the year, since memberships span years.
 */

interface MemberRowProps {
  membership: ProjectMembership;
  isSelf: boolean;
  isOwnerRole: boolean;
  /** True when this member is the only OWNER — disables leave/remove to prevent lockout. */
  isSoleOwner: boolean;
  onChangeRole: (membershipId: string, role: number) => void;
  onRemove: (membershipId: string) => void;
  isUpdatingRole: boolean;
  isRemoving: boolean;
}

export function MemberRow({
  membership,
  isSelf,
  isOwnerRole,
  isSoleOwner,
  onChangeRole,
  onRemove,
  isUpdatingRole,
  isRemoving,
}: MemberRowProps) {
  const {
    user_detail,
    role,
    role_label,
    joined_at,
    role_changed_at,
    other_active_project_count: otherProjectCount,
    other_active_project_names: otherProjectNames,
  } = membership;
  const initials = membership.user_detail.username.slice(0, 2).toUpperCase();
  const { formatInstantDate } = useUserDateFormat();
  const isOwnerMember = role === ROLE_OWNER;

  // Per-project access evidence (#590): show when the member joined, plus the
  // last role-change date when the role has actually moved since they joined.
  // role_changed_at is null until the first role change, so a freshly added
  // member shows "Joined …" only. Narrowing inside the ternary keeps the
  // formatter call non-null without a type assertion.
  const roleChangedLabel =
    role_changed_at != null && new Date(role_changed_at).getTime() > new Date(joined_at).getTime()
      ? formatInstantDate(role_changed_at, 'medium')
      : null;

  // Non-OWNER callers cannot change the role of an OWNER member.
  const canEditRole = isOwnerRole && !isOwnerMember;
  const canRemove = isOwnerRole && !(isSelf && isSoleOwner);

  const [confirmLeave, setConfirmLeave] = useState(false);

  function handleRemoveClick() {
    // Removing someone else revokes their access just as irreversibly as
    // leaving does — both confirm inline (#4620).
    setConfirmLeave(true);
  }

  return (
    <li className="flex items-center gap-3 px-4 py-3 hover:bg-neutral-surface-raised transition-colors">
      {/* Avatar */}
      <AvatarInitials initials={initials} size="lg" />

      {/* Identity */}
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-neutral-text-primary truncate">
          {user_detail.username}
          {isSelf && (
            <span className="ml-1.5 text-xs font-normal text-neutral-text-secondary">(you)</span>
          )}
        </p>
        {user_detail.email && (
          <p className="text-xs text-neutral-text-secondary truncate">{user_detail.email}</p>
        )}
        <p className="tppm-mono text-xs text-neutral-text-secondary mt-0.5">
          Joined {formatInstantDate(joined_at, 'medium')}
          {roleChangedLabel && (
            <>
              {' · '}
              <span>Role changed {roleChangedLabel}</span>
            </>
          )}
        </p>
        {/* Resource-load signal (#598): how many other active projects this member
            carries. Names appear in the tooltip only for projects the viewer owns
            (visibility-gated server-side); otherwise the tooltip shows the count alone. */}
        {otherProjectCount > 0 && (
          <span
            className="mt-1 inline-flex items-center rounded-full bg-neutral-surface-sunken px-2 py-0.5 text-xs font-medium text-neutral-text-secondary"
            title={
              otherProjectNames.length > 0
                ? `Also on: ${otherProjectNames.join(', ')}`
                : `On ${otherProjectCount} other active ${otherProjectCount === 1 ? 'project' : 'projects'}`
            }
          >
            +{otherProjectCount} other {otherProjectCount === 1 ? 'project' : 'projects'}
          </span>
        )}
      </div>

      {/* Role — editable for OWNER callers on non-OWNER members */}
      <div className="shrink-0">
        {canEditRole ? (
          <RolePicker
            value={role}
            onChange={(newRole) => onChangeRole(membership.id, newRole)}
            disabled={isUpdatingRole}
            id={`role-${membership.id}`}
            valueLabel={role_label}
            // Same `select-name` defect #3476 reported on the program row — an
            // `id` alone announces as a bare "combo box". Explicit name, not
            // `aria-labelledby`: the name cell's `(you)` span would be joined in
            // untrimmed.
            ariaLabel={`Role for ${user_detail.username}`}
          />
        ) : (
          <span className="inline-flex items-center rounded-full border border-neutral-border bg-neutral-surface-raised px-2.5 py-0.5 text-xs font-medium text-neutral-text-secondary">
            {/* One derivation for the badge and the picker that replaces it
                (#3476) — `role_label` rides along only as the fallback for an
                ordinal outside the five OSS roles. */}
            {roleLabel(role, 'project', role_label)}
          </span>
        )}
      </div>

      {/* Actions */}
      {canRemove && !confirmLeave && (
        <button
          type="button"
          onClick={handleRemoveClick}
          disabled={isRemoving}
          aria-label={isSelf ? `Leave project` : `Remove ${user_detail.username}`}
          className={[
            'shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center',
            'rounded text-xs font-medium transition-colors',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
            isSelf
              ? 'text-neutral-text-secondary hover:text-neutral-text-primary'
              : 'text-semantic-critical hover:text-semantic-critical/80',
            'disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary disabled:border-neutral-border/55 disabled:cursor-not-allowed disabled:cursor-not-allowed',
          ].join(' ')}
        >
          {isSelf ? 'Leave' : 'Remove'}
        </button>
      )}

      {/* Leave confirmation inline */}
      {confirmLeave && (
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs text-neutral-text-secondary">
            {isSelf ? 'Leave project?' : `Remove ${user_detail.username}?`}
          </span>
          <button
            type="button"
            onClick={() => {
              onRemove(membership.id);
              setConfirmLeave(false);
            }}
            disabled={isRemoving}
            className={[
              'h-7 px-2 rounded border border-semantic-critical text-xs font-medium',
              'text-semantic-critical hover:bg-semantic-critical/5 transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical focus-visible:ring-offset-1',
              'disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary disabled:border-neutral-border/55 disabled:cursor-not-allowed',
            ].join(' ')}
          >
            {isSelf ? 'Leave' : 'Remove'}
          </button>
          <button
            type="button"
            onClick={() => setConfirmLeave(false)}
            className={[
              'h-7 px-2 rounded border border-neutral-border text-xs font-medium',
              'text-neutral-text-secondary hover:bg-neutral-surface-raised transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
            ].join(' ')}
          >
            Cancel
          </button>
        </div>
      )}

      {/* Sole-owner tooltip trigger */}
      {isSelf && isSoleOwner && (
        <span
          className="shrink-0 text-xs text-neutral-text-secondary"
          title="You're the only Project Admin — assign another before leaving"
        >
          Can&apos;t leave
        </span>
      )}
    </li>
  );
}
