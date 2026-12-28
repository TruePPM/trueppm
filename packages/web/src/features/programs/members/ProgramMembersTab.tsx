import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useProgram } from '@/hooks/useProgram';
import { useProgramMembers } from '../hooks/useProgramMembers';
import {
  useRemoveProgramMember,
  useUpdateProgramMemberRole,
} from '../hooks/useProgramMemberMutations';
import { ProgramInviteForm } from './ProgramInviteForm';
import { ProgramMemberRow } from './ProgramMemberRow';
import { ROLE_ADMIN, ROLE_OWNER } from '@/lib/roles';
import { isSameUser } from '@/lib/userId';
import { useProgramId } from '@/hooks/useProgramId';

/**
 * /programs/:programId/members — manage program membership (ADR-0070).
 *
 * Mirrors the project Members tab (ADR-0061, #144). The third placement of
 * the cascading-access onboarding hint lives here, alongside the invite form,
 * because that is exactly where the gotcha is most likely to bite.
 */
export function ProgramMembersTab() {
  const programId = useProgramId();
  const { user } = useCurrentUser();
  const { data: program } = useProgram(programId);
  const { data: members = [], isLoading, isError } = useProgramMembers(programId);
  const { mutate: updateRole, isPending: isUpdatingRole } = useUpdateProgramMemberRole(
    programId ?? '',
  );
  const { mutate: removeMember, isPending: isRemoving } = useRemoveProgramMember(programId ?? '');

  if (!programId) return null;

  const isOwnerRole = program?.my_role === ROLE_OWNER;
  // A closed program refuses new members, role changes and removing others
  // server-side; only leaving it yourself still works (#4014).
  const isClosed = program?.is_closed === true;
  // The role label is editable one tier below the roster itself (#565).
  const canEditTitle = (program?.my_role ?? 0) >= ROLE_ADMIN && !isClosed;
  const ownerCount = members.filter((m) => m.role === ROLE_OWNER).length;

  return (
    <div className="mx-auto max-w-2xl space-y-8 px-4 py-8">
      <section aria-labelledby="program-members-heading">
        <h2
          id="program-members-heading"
          className="mb-4 flex items-center gap-2 text-base font-semibold text-neutral-text-primary"
        >
          Members
          {members.length > 0 && (
            <span className="tppm-mono text-sm font-normal text-neutral-text-secondary">
              {members.length}
            </span>
          )}
          {/* Cascading-access onboarding hint — third placement (ADR-0070 §Risks). */}
          <span
            className="ml-auto text-xs font-normal text-neutral-text-secondary"
            title="Program members can view the program backlog and projects list. They are not automatically added to individual projects — invite them to each project separately."
          >
            <span aria-hidden="true">ⓘ</span>
            <span className="sr-only">
              Program members can view the program backlog and projects list. They are not
              automatically added to individual projects.
            </span>
          </span>
        </h2>

        {/* Invite control sits in the tab header, directly under the title and
            member count, so adding a member never requires scrolling past every
            existing row (#3617). Same owner/open-program gate as before. */}
        {isOwnerRole && !isClosed && (
          <div role="group" aria-label="Add a member" className="mb-4">
            <ProgramInviteForm programId={programId} />
          </div>
        )}

        {isLoading && (
          <div className="space-y-px">
            {Array.from({ length: 3 }, (_, i) => (
              <div
                key={i}
                aria-hidden="true"
                className="h-14 motion-safe:animate-pulse rounded-card bg-neutral-surface-raised"
              />
            ))}
          </div>
        )}

        {isError && (
          <p role="alert" className="py-4 text-sm text-semantic-critical">
            Failed to load members &mdash; please refresh.
          </p>
        )}

        {!isLoading && !isError && members.length === 0 && (
          <p className="py-4 text-sm text-neutral-text-secondary">
            No members yet.{isOwnerRole && !isClosed ? ' Add someone above.' : ''}
          </p>
        )}

        {!isLoading && !isError && members.length > 0 && (
          <ul
            aria-label="Program members"
            className="divide-y divide-neutral-border rounded-card border border-neutral-border bg-neutral-surface"
          >
            {members.map((m) => (
              <ProgramMemberRow
                key={m.id}
                membership={m}
                // `m.user` is the integer PK, `user.id` /auth/me/'s string form (#2633).
                isSelf={isSameUser(user?.id, m.user)}
                isOwnerRole={isOwnerRole}
                isSoleOwner={m.role === ROLE_OWNER && ownerCount === 1}
                isClosed={isClosed}
                canEditTitle={canEditTitle}
                onChangeRole={(membershipId, role) => updateRole({ membershipId, role })}
                onRemove={(membershipId) => removeMember(membershipId)}
                isUpdatingRole={isUpdatingRole}
                isRemoving={isRemoving}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
