import { Button } from '@/components/Button';
import { useState } from 'react';
import { AvatarInitials } from '@/components/AvatarInitials';
import { SettingsPageTitle } from '../SettingsShell';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useProgram } from '@/hooks/useProgram';
import { useProgramMembers } from '@/features/programs/hooks/useProgramMembers';
import {
  useUpdateProgramMemberRole,
  useRemoveProgramMember,
} from '@/features/programs/hooks/useProgramMemberMutations';
import { ProgramInviteForm } from '@/features/programs/members/ProgramInviteForm';
import { RolePicker } from '@/features/settings/members/RolePicker';
import { ProgramMentionGroupsSection } from '@/features/settings/members/ProgramMentionGroupsSection';
import { ROLE_ADMIN, ROLE_OWNER } from '@/lib/roles';
import { ProgramRoleTitle } from '@/features/programs/members/ProgramRoleTitle';
import { roleLabel } from '@/lib/roleLabels';
import type { ProgramMembership } from '@/api/types';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { isSameUser } from '@/lib/userId';
import { useProgramId } from '@/hooks/useProgramId';

const GRID = '1.6fr 1.1fr 190px 170px 88px';

function RoleBadge({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-chip text-xs font-semibold bg-neutral-surface-sunken text-neutral-text-secondary">
      {label}
    </span>
  );
}

function initialsFor(username: string): string {
  const parts = username.split(/[._\s-]+/).filter(Boolean);
  if (parts.length === 0) return username.slice(0, 2).toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

interface RowProps {
  membership: ProgramMembership;
  isSelf: boolean;
  canManage: boolean;
  /** Owner, independent of `is_closed` — Leave (self-removal) survives a closed
   *  program server-side, so it must not fold in `canManage`. */
  isOwner: boolean;
  /** Owner viewing a closed program. Picks the read-only tooltip and hides
   *  Remove on every row but the caller's own (see `canRemove`). */
  closedToOwner: boolean;
  /** Program Manager or above on an open program (#565). */
  canEditTitle: boolean;
  isSoleOwner: boolean;
  onChangeRole: (membershipId: string, role: number) => void;
  onRemove: (membershipId: string) => void;
  isUpdatingRole: boolean;
  isRemoving: boolean;
}

function MemberRow({
  membership,
  isSelf,
  canManage,
  isOwner,
  closedToOwner,
  canEditTitle,
  isSoleOwner,
  onChangeRole,
  onRemove,
  isUpdatingRole,
  isRemoving,
}: RowProps) {
  const [confirmRemove, setConfirmRemove] = useState(false);
  const { user_detail, role, role_label } = membership;
  const isOwnerMember = role === ROLE_OWNER;
  const canEditRole = canManage && !isOwnerMember;
  // Self-leave survives a closed program; removing someone else does not (#4014),
  // mirroring ProgramMembershipViewSet.destroy's `is_self` split.
  const canRemove = isOwner && (isSelf ? !isSoleOwner : !closedToOwner);

  return (
    <div
      className="grid items-center px-4 py-2.5 text-[13px] border-b border-neutral-border/55 last:border-b-0"
      style={{ gridTemplateColumns: GRID }}
    >
      <span className="flex items-center gap-2.5 min-w-0">
        <AvatarInitials initials={initialsFor(user_detail.username)} size="md" />
        <span className="font-medium text-neutral-text-primary truncate">
          {user_detail.username}
          {isSelf && (
            <span className="ml-1.5 text-xs font-normal text-neutral-text-secondary">(you)</span>
          )}
        </span>
      </span>

      {/* Null when the caller may not see the address (#1727). The cell itself stays,
          or the grid columns after it would shift left. */}
      <span className="text-xs text-neutral-text-secondary truncate">
        {user_detail.email ?? ''}
      </span>

      {/* Program surface — ordinal 400 is "Program Admin" here, not "Project
          Admin" (#3476). `role_label` rides along only as the fallback for an
          Enterprise custom-band ordinal this client does not know. */}
      <div className="flex min-w-0 flex-col items-start gap-1">
        <RoleBadge label={roleLabel(role, 'program', role_label)} />
        <ProgramRoleTitle membership={membership} canEdit={canEditTitle} />
      </div>

      <div>
        {canEditRole ? (
          <RolePicker
            value={role}
            onChange={(newRole) => onChangeRole(membership.id, newRole)}
            disabled={isUpdatingRole}
            id={`program-access-role-${membership.id}`}
            scope="program"
            valueLabel={role_label}
            ariaLabel={`Role for ${user_detail.username}`}
          />
        ) : (
          <span
            className="text-xs text-neutral-text-secondary italic"
            title={
              isOwnerMember
                ? `${roleLabel(ROLE_OWNER, 'program')} role cannot be changed from here`
                : closedToOwner
                  ? 'This program is closed and cannot be modified. Reopen it first.'
                  : `Only a ${roleLabel(ROLE_OWNER, 'program')} can change member roles`
            }
          >
            —
          </span>
        )}
      </div>

      <div className="flex justify-end">
        {canRemove && !confirmRemove && (
          <button
            type="button"
            onClick={() => setConfirmRemove(true)}
            disabled={isRemoving}
            aria-label={isSelf ? 'Leave program' : `Remove ${user_detail.username}`}
            className="min-h-[28px] px-2 rounded-control text-xs font-medium text-semantic-critical hover:bg-semantic-critical/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical focus-visible:ring-offset-1 disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary disabled:border-neutral-border/55 disabled:cursor-not-allowed"
          >
            {isSelf ? 'Leave' : 'Remove'}
          </button>
        )}
        {confirmRemove && (
          <span className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                onRemove(membership.id);
                setConfirmRemove(false);
              }}
              disabled={isRemoving}
              className="h-7 px-2 rounded-control border border-semantic-critical text-xs font-semibold text-semantic-critical hover:bg-semantic-critical/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical focus-visible:ring-offset-1 disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary disabled:border-neutral-border/55 disabled:cursor-not-allowed"
            >
              {isSelf ? 'Leave' : 'Confirm'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmRemove(false)}
              className="h-7 px-2 rounded-control border border-neutral-border text-xs font-medium text-neutral-text-secondary hover:bg-neutral-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              Cancel
            </button>
          </span>
        )}
        {isSelf && isSoleOwner && (
          <span
            className="text-xs text-neutral-text-secondary"
            title={`You're the only ${roleLabel(ROLE_OWNER, 'program')} — assign another before leaving`}
          >
            Sole owner
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Program > Access settings page (#525).
 *
 * Reads from ``useProgramMembers`` and mutates via the three program-member
 * hooks. The table layout is intentionally denser than the program-shell
 * Members tab — settings is a manage-everything surface for admins; the shell
 * tab is the per-program identity card.
 *
 * Permission gating mirrors the shell tab: only the Owner sees the inline
 * RolePicker and the Add-member panel. Lower roles see read-only role badges
 * and no remove buttons. The API enforces the same rule server-side; this is
 * UX, not security.
 */
export function ProgramAccessPage() {
  const programId = useProgramId();
  const { user } = useCurrentUser();
  const { data: program } = useProgram(programId);
  const { data: members = [], isLoading, isError } = useProgramMembers(programId);
  const { mutate: updateRole, isPending: isUpdatingRole } = useUpdateProgramMemberRole(
    programId ?? '',
  );
  const { mutate: removeMember, isPending: isRemoving } = useRemoveProgramMember(programId ?? '');
  const [showInvite, setShowInvite] = useState(false);

  if (!programId) return null;

  // Owner-only by design (#2017), NOT an oversight vs. Admin+ program config.
  // Changing who is in a program and their roles is a sovereignty decision
  // (granting/revoking another person's access), distinct from reconfiguring an
  // already-scoped program. Mirrors the server gate on ProgramMembershipViewSet.
  // Do not lower this to Admin+ to "match" the other program settings.
  const isOwner = program?.my_role === ROLE_OWNER;
  // #2549: Add-member (create) and role changes (partial_update) are refused on a
  // closed program server-side, so both fold in `!is_closed`. Removal (destroy)
  // splits on who is removed (#4014): leaving the program yourself still succeeds
  // on a closed program, while removing another member is refused — so the row
  // shows Leave on your own row and hides Remove on everyone else's.
  const canManage = isOwner && !program?.is_closed;
  const closedToOwner = isOwner && program?.is_closed === true;
  // The role label alone is Admin+ on the server, below the Owner-only roster gate (#565).
  const canEditTitle = (program?.my_role ?? 0) >= ROLE_ADMIN && !program?.is_closed;
  const ownerCount = members.filter((m) => m.role === ROLE_OWNER).length;

  return (
    <div>
      <SettingsPageTitle
        title="Access"
        count={members.length > 0 ? `${members.length} members` : undefined}
        subtitle="Who can see and manage this program. Program roles are separate from project roles."
        action={
          canManage ? (
            <Button
              type="button"
              onClick={() => setShowInvite((v) => !v)}
              aria-expanded={showInvite}
            >
              {showInvite ? 'Cancel' : '+ Add member'}
            </Button>
          ) : closedToOwner ? (
            <span
              className="inline-flex items-center px-2 py-0.5 rounded-chip text-xs font-medium bg-neutral-surface-sunken text-neutral-text-secondary"
              title="This program is closed and cannot be modified. Reopen it first."
            >
              Read-only — program closed
            </span>
          ) : undefined
        }
      />

      <div className="px-6 pb-8 max-w-[920px]">
        {canManage && showInvite && (
          <section
            aria-labelledby="program-access-invite-heading"
            className="mb-6 rounded-card border border-neutral-border bg-neutral-surface-raised p-4"
          >
            <h2
              id="program-access-invite-heading"
              className="mb-3 text-sm font-semibold text-neutral-text-primary"
            >
              Add a member
            </h2>
            <ProgramInviteForm programId={programId} />
          </section>
        )}

        <div
          className="grid items-center px-4 py-2 bg-neutral-surface-sunken border border-neutral-border rounded-t-card text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mt-4"
          style={{ gridTemplateColumns: GRID }}
        >
          <span>Member</span>
          <span>Email</span>
          <span>Role</span>
          <span>Change role</span>
          <span />
        </div>

        <div className="bg-neutral-surface-raised border-x border-b border-neutral-border rounded-b-card overflow-hidden">
          {isLoading && <LoadingSkeleton label="Loading members" rows={4} className="px-4 py-6" />}
          {isError && (
            <div role="alert" className="px-4 py-6 text-xs text-semantic-critical">
              Failed to load members — please refresh.
            </div>
          )}
          {!isLoading && !isError && members.length === 0 && (
            <div role="status" className="px-4 py-6 text-xs text-neutral-text-secondary">
              No members yet.
            </div>
          )}
          {!isLoading &&
            !isError &&
            members.map((m) => (
              <MemberRow
                key={m.id}
                membership={m}
                // `m.user` is the integer PK, `user.id` /auth/me/'s string form (#2633).
                isSelf={isSameUser(user?.id, m.user)}
                canManage={canManage}
                isOwner={isOwner}
                closedToOwner={closedToOwner}
                canEditTitle={canEditTitle}
                isSoleOwner={m.role === ROLE_OWNER && ownerCount === 1}
                onChangeRole={(membershipId, role) => updateRole({ membershipId, role })}
                onRemove={(membershipId) => removeMember(membershipId)}
                isUpdatingRole={isUpdatingRole}
                isRemoving={isRemoving}
              />
            ))}
        </div>

        <ProgramMentionGroupsSection
          programId={programId}
          myRole={program?.my_role ?? null}
          members={members}
          isClosed={program?.is_closed ?? false}
        />
      </div>
    </div>
  );
}
