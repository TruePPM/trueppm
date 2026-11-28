import { useId } from 'react';
import axios from 'axios';
import { Link } from 'react-router';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { WORKSPACE_ADMIN_ROLE } from '@/hooks/useIsWorkspaceAdmin';
import { useResourceAssignments } from '@/hooks/useResourceAssignments';
import type { ResourceAssignment } from '@/hooks/useResourceAssignments';
import { StatusPill, STATUS_LABEL } from '@/features/grid/ui';
import { groupAssignmentsByProject } from './groupAssignmentsByProject';

/**
 * "Assignments" section of the org catalog ResourceDetailPanel (#2047, ADR-0499):
 * what is this person working on, across every project. Read-only projection of an
 * endpoint gated on `IsWorkspaceAdminStrict` — the stored workspace ADMIN role
 * (#3569 raised it from `IsOrgAdmin`, which any account self-granted by creating a
 * project).
 *
 * Two gates keep it safe and quiet for the wrong audience:
 *  1. `workspace_role >= WORKSPACE_ADMIN_ROLE` — the *same* question the server
 *     asks, so the section is hidden precisely when the request would 403 rather
 *     than merely "usually". This deliberately replaced `can_access_admin_settings`,
 *     which is `max_project_role >= ADMIN OR workspace_role >= ADMIN` and so admits
 *     every project admin — under the earlier superuser-based gate that mismatch
 *     guaranteed a permanently empty section for most people who could see it.
 *     Matching the server was only possible because `workspace_role` is already
 *     published on `/auth/me`; it is still a UX gate, not the security boundary.
 *  2. a 403 backstop — the server gate stays authoritative, so a refusal renders
 *     nothing rather than an error (a stale `/auth/me` or a role revoked mid-session
 *     both land here). Any *other* error shows an inline alert + retry.
 */
export function ResourceAssignmentsSection({ resourceId }: { resourceId: string }) {
  const { user } = useCurrentUser();
  // Fail closed: a missing/loading `/auth/me` payload has no workspace_role, and -1
  // keeps the section hidden rather than firing a request that would 403.
  const canView = (user?.workspace_role ?? -1) >= WORKSPACE_ADMIN_ROLE;
  // Gate the whole data component so the hook only runs for workspace admins (nobody
  // else issues the request). Hooks can't be conditional, hence the split.
  if (!canView) return null;
  return <AssignmentsSectionInner resourceId={resourceId} />;
}

function AssignmentsSectionInner({ resourceId }: { resourceId: string }) {
  const headingId = useId();
  const { data, isLoading, isError, error, refetch } = useResourceAssignments(resourceId);

  // The server gate is authoritative: a 403 means "you may not see this", so we
  // hide the section rather than surfacing a scary error (see component doc).
  if (isError && axios.isAxiosError(error) && error.response?.status === 403) {
    return null;
  }

  return (
    <section aria-labelledby={headingId}>
      <p
        id={headingId}
        className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-2"
      >
        Assignments
      </p>

      {(() => {
        if (isLoading) return <AssignmentsSkeleton />;
        if (isError) {
          return (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 px-3 py-2 rounded border border-semantic-critical/40 bg-semantic-critical-bg text-xs text-semantic-critical"
            >
              <span>Couldn’t load assignments.</span>
              <button
                type="button"
                onClick={() => void refetch()}
                className="shrink-0 underline hover:no-underline focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
              >
                Retry
              </button>
            </div>
          );
        }
        if (!data || data.length === 0) {
          return <p className="text-xs text-neutral-text-secondary">No current assignments.</p>;
        }
        return <AssignmentsList assignments={data} />;
      })()}
    </section>
  );
}

function AssignmentsList({ assignments }: { assignments: ResourceAssignment[] }) {
  const groups = groupAssignmentsByProject(assignments);
  // Neutral cross-project counts only — no units total, no utilization score
  // (that's the Enterprise line, ADR-0499). "N tasks across M projects" is a fact.
  const taskCount = assignments.length;
  const projectCount = groups.length;

  return (
    <div className="space-y-3">
      <p className="text-xs text-neutral-text-secondary">
        {taskCount} {taskCount === 1 ? 'task' : 'tasks'} across {projectCount}{' '}
        {projectCount === 1 ? 'project' : 'projects'}
      </p>

      {groups.map((group) => (
        <div key={group.projectId}>
          <Link
            to={`/projects/${group.projectId}/resources/allocation`}
            aria-label={`${group.projectName} — open allocation view`}
            className="flex items-center gap-1 text-xs font-medium text-neutral-text-primary hover:text-brand-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded"
          >
            <span className="min-w-0 truncate" title={group.projectName}>
              {group.projectName}
            </span>
            <span className="shrink-0 text-neutral-text-secondary" aria-hidden="true">
              ({group.assignments.length})
            </span>
          </Link>
          {/* aria-label keeps the list role (a named role="group" would strip list
              semantics and is pruned by Chromium — rule 760). */}
          <ul aria-label={group.projectName} className="mt-1 space-y-1">
            {group.assignments.map((a) => (
              <AssignmentRow key={a.id} assignment={a} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function AssignmentRow({ assignment: a }: { assignment: ResourceAssignment }) {
  const pct = Math.round(a.percentComplete);
  const done = a.status === 'COMPLETE';
  // Task name alone is ambiguous across projects, so the accessible name carries
  // project + status + percent + allocation (rule 171 — one composite phrase; the
  // numeric spans below are aria-hidden to avoid a double read).
  const label = `${a.taskName}, ${a.projectName}, ${STATUS_LABEL[a.status] ?? a.status}, ${pct}% complete, ${a.units} allocation units`;
  return (
    <li>
      <Link
        to={`/projects/${a.projectId}/schedule?task=${a.taskId}`}
        aria-label={label}
        className="block rounded-card px-1 py-1.5 hover:bg-neutral-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
      >
        <span
          className={`block text-xs truncate ${done ? 'line-through text-neutral-text-secondary' : 'text-neutral-text-primary'}`}
          title={a.taskName}
        >
          {a.taskName}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5" aria-hidden="true">
          <StatusPill status={a.status} />
          <span className="shrink-0 tppm-mono text-xs text-neutral-text-secondary">{pct}%</span>
          <span
            className="shrink-0 tppm-mono text-xs text-neutral-text-secondary"
            title={`${a.units} allocation units`}
          >
            {a.units}×
          </span>
        </span>
      </Link>
    </li>
  );
}

function AssignmentsSkeleton() {
  return (
    <div className="space-y-1" aria-busy="true" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="h-11 rounded border border-neutral-border bg-neutral-surface-raised animate-pulse"
        />
      ))}
    </div>
  );
}
