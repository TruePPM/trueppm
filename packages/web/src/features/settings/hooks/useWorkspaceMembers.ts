import { queryOptions, useQuery } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';
import type { WorkspaceMember, PendingInvite } from '@/api/types';

// Re-export types so existing call sites that import from this module keep
// working without changing their import path.
export type { WorkspaceMember };

/** snake_case shape of a member row from GET /workspace/members/ */
interface WorkspaceMemberRaw {
  id: string;
  name: string;
  initials: string;
  color: string;
  email: string;
  role: string;
  role_value: number;
  groups: string[];
  project_count: number;
  last_active: string | null;
  status: 'active' | 'guest' | 'deactivated';
  sso: boolean;
  two_fa: boolean;
  /** Admin/Owner callers only; absent otherwise (#5066). */
  has_password?: boolean;
  availability_percent?: number;
  availability_effective_from?: string | null;
  availability_effective_to?: string | null;
  availability_notes?: string;
}

/** snake_case shape of an invite row from GET /workspace/invites/ */
interface WorkspaceInviteRaw {
  id: string;
  email: string;
  role: string;
  role_value: number;
  status: string;
  invited_by: string | null;
  created_at: string;
  expires_at: string;
  /** Populated only on an accepted row; null on pending/revoked/expired (#2911). */
  accepted_at: string | null;
  accepted_by: string | null;
}

function mapMember(raw: WorkspaceMemberRaw): WorkspaceMember {
  return {
    id: raw.id,
    name: raw.name,
    initials: raw.initials,
    color: raw.color,
    email: raw.email,
    role: raw.role,
    roleValue: raw.role_value,
    groups: raw.groups,
    projectCount: raw.project_count,
    lastActive: raw.last_active,
    status: raw.status,
    sso: raw.sso,
    twoFa: raw.two_fa,
    hasPassword: raw.has_password,
    // `??` defaults: a client talking to an API that predates #542 sees these absent.
    availabilityPercent: raw.availability_percent ?? 100,
    availabilityEffectiveFrom: raw.availability_effective_from ?? null,
    availabilityEffectiveTo: raw.availability_effective_to ?? null,
    availabilityNotes: raw.availability_notes ?? '',
  };
}

/** Maps an invite to the legacy PendingInvite shape the MembersPage renders. */
function mapInviteToPending(raw: WorkspaceInviteRaw): PendingInvite {
  return {
    id: raw.id,
    email: raw.email,
    role: raw.role,
    sentBy: raw.invited_by ?? '',
    sentAt: raw.created_at,
  };
}

/**
 * The member read behind {@link useWorkspaceMembers}, shared with the intent
 * prefetch so the key cannot drift between them.
 */
export function workspaceMembersQueryOptions() {
  return queryOptions({
    queryKey: ['workspace-members'],
    queryFn: async () => {
      // /workspace/members/ is cursor-paginated (issue 1317); page through so the
      // members table still shows every member regardless of org size.
      const raw = await fetchAllPages<WorkspaceMemberRaw>('/workspace/members/');
      return raw.map(mapMember);
    },
  });
}

/** The pending-invite read behind {@link useWorkspaceMembers}; shared as above. */
export function workspaceInvitesQueryOptions() {
  return queryOptions({
    queryKey: ['workspace-invites'],
    queryFn: async () => {
      // /workspace/invites/ now returns the standard page-number envelope (issue 1355);
      // page through it like every other list endpoint.
      return fetchAllPages<WorkspaceInviteRaw>('/workspace/invites/');
    },
  });
}

/**
 * Returns workspace members and pending invites in the shape that
 * WorkspaceMembersPage consumes. Keeps the legacy { members, pendingInvites,
 * isLoading } return shape so the existing component tree doesn't change.
 */
export function useWorkspaceMembers() {
  const membersQuery = useQuery(workspaceMembersQueryOptions());
  const invitesQuery = useQuery(workspaceInvitesQueryOptions());

  const members = membersQuery.data ?? [];
  const pendingInvites: PendingInvite[] = (invitesQuery.data ?? []).map(mapInviteToPending);
  const isLoading = membersQuery.isLoading || invitesQuery.isLoading;
  /** The member list itself failed to load (a picker over it has nothing to offer). */
  const isError = membersQuery.isError;

  return { members, pendingInvites, isLoading, isError };
}
