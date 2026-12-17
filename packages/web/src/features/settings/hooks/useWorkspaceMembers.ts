import { useQuery } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';
import type { WorkspaceMember, WorkspaceInvite, PendingInvite } from '@/api/types';

// Re-export types so existing call sites that import from this module keep
// working without changing their import path.
export type { WorkspaceMember, PendingInvite };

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

function mapInviteToWorkspaceInvite(raw: WorkspaceInviteRaw): WorkspaceInvite {
  return {
    id: raw.id,
    email: raw.email,
    role: raw.role,
    roleValue: raw.role_value,
    status: raw.status,
    invitedBy: raw.invited_by,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at,
    // `?? null` rather than a bare read: the fields were added in #2911, so a
    // client talking to an older API sees them absent rather than null, and
    // `undefined` would leak through a `string | null` field.
    acceptedAt: raw.accepted_at ?? null,
    acceptedBy: raw.accepted_by ?? null,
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
 * Returns workspace members and pending invites in the shape that
 * WorkspaceMembersPage consumes. Keeps the legacy { members, pendingInvites,
 * isLoading } return shape so the existing component tree doesn't change.
 */
export function useWorkspaceMembers() {
  const membersQuery = useQuery({
    queryKey: ['workspace-members'],
    queryFn: async () => {
      // /workspace/members/ is cursor-paginated (issue 1317); page through so the
      // members table still shows every member regardless of org size.
      const raw = await fetchAllPages<WorkspaceMemberRaw>('/workspace/members/');
      return raw.map(mapMember);
    },
  });

  const invitesQuery = useQuery({
    queryKey: ['workspace-invites'],
    queryFn: async () => {
      // /workspace/invites/ now returns the standard page-number envelope (issue 1355);
      // page through it like every other list endpoint.
      return fetchAllPages<WorkspaceInviteRaw>('/workspace/invites/');
    },
  });

  const members = membersQuery.data ?? [];
  const pendingInvites: PendingInvite[] = (invitesQuery.data ?? []).map(mapInviteToPending);
  const isLoading = membersQuery.isLoading || invitesQuery.isLoading;
  /** The member list itself failed to load (a picker over it has nothing to offer). */
  const isError = membersQuery.isError;

  return { members, pendingInvites, isLoading, isError };
}

/** Exported so useWorkspaceInvites can reuse the raw → typed mapping. */
export { mapInviteToWorkspaceInvite };
export type { WorkspaceInviteRaw };
