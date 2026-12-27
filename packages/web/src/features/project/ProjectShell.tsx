import type { ReactNode } from 'react';
import { Outlet } from 'react-router';
import { useRoutePreload } from '@/lib/routePreload';
import { useProjectId } from '@/hooks/useProjectId';
import { useProject } from '@/hooks/useProject';
import { useProjectUnavailable } from '@/hooks/useProjectUnavailable';
import { useDemoMode } from '@/hooks/useDemoMode';
import { useProjectWebSocket } from '@/hooks/useProjectWebSocket';
import { useRecordProjectVisit } from '@/hooks/useRecordProjectVisit';
import { useRecordLastProjectView } from '@/features/shell/lastProjectView';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { ProjectNotFound } from './ProjectNotFound';
import { QueryErrorState } from '@/components/QueryErrorState';
import { classifyQueryError } from '@/lib/queryErrorKind';
import { ProjectSampleIndicator } from './ProjectSampleIndicator';
import { RecalculatingBadge } from './RecalculatingBadge';
import { ShellScrollBody } from '@/components/ShellScrollBody';

/**
 * The ProjectShell's own frame — the full-height column, a pinned header and the one
 * scrolling body every project page is rendered into (`ShellScrollBody`).
 *
 * Exported so the key-route boundary (ADR-1237 UX §3) can paint exactly this frame,
 * empty, while a key URL resolves: the shell skeleton, with no spinner and no blank
 * page, and no layout shift when the real shell replaces it.
 */
export function ProjectShellFrame({
  header,
  children,
}: {
  header?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col h-full overflow-hidden">
      {header}
      <ShellScrollBody>{children}</ShellScrollBody>
    </div>
  );
}

/**
 * Layout shell for all project-scoped views.
 *
 * Reads the active project's UUID from `useProjectId()` — resolved from the
 * `:projectId` param (a key, retired key or UUID) by `ProjectRefBoundary`, which
 * wraps this shell in the router (ADR-0030, ADR-1237) — and opens the project
 * WebSocket. Each view (Overview, Gantt, WBS, Board …)
 * is rendered as a child route via <Outlet />.
 */
export function ProjectShell() {
  useRoutePreload('project');
  const projectId = useProjectId() ?? null;

  // Gate every project route on the project record: a deleted (or missing)
  // project 404s server-side (#1111), and losing access mid-session — a revoked
  // membership, or a bookmark to a project you were removed from — resolves the
  // same way, because the detail endpoint is queryset-scoped to the caller's
  // memberships, so a non-member's project falls out of the queryset and 404s
  // (the object-level 403 never runs). A 403 can still arrive on a future/edge
  // path, so both are treated as "unavailable" here (#2040). React Query dedupes
  // this against the same ['project', id] query the tab bar already issues, so it
  // adds no extra request.
  //
  // The predicate lives in `useProjectUnavailable` rather than inline because the
  // chrome mounted ABOVE this route — the rail's project tier, the health chip,
  // the location switcher, the status bar — has to branch on the same fact and
  // must not re-derive it (#3469).
  const projectUnavailable = useProjectUnavailable(projectId);

  // Suppress the WebSocket once the project is unavailable: the WS ticket
  // endpoint 403s for a non-member, so leaving the socket live would spin a dead
  // reconnect loop against a project the user can no longer reach (#2040).
  //
  // Also held closed in the read-only demo, whose web tier 404s `/ws/` on purpose
  // (ADR-1197 D1): connecting would retry forever against a route that never exists (#4048).
  //
  // And held until the project detail answers whether the socket will accept this
  // caller at all (`can_subscribe_live`, the consumer's own role predicate). A
  // Viewer is refused with 4003, so dialing would cost a ticket and a handshake for
  // nothing; passing `liveUpdates: false` skips the socket and puts the store in
  // `refused`, which relaxes the fallback poll from 30 s to 5 min (#4375). Same
  // `['project', id]` query the gate above already reads — no extra request.
  const { isDemoReadOnly } = useDemoMode();
  const {
    data: projectDetail,
    isPending: projectPending,
    error: projectError,
    refetch: refetchProject,
  } = useProject(projectId);
  useProjectWebSocket(projectUnavailable || isDemoReadOnly || projectPending ? null : projectId, {
    liveUpdates: projectDetail?.can_subscribe_live,
  });

  // Record a real last-visited ping so the app's landing default lands the user
  // on the project they actually last opened (ADR-0150). Fire-and-forget.
  useRecordProjectVisit(projectUnavailable ? null : projectId);
  useRecordLastProjectView(projectUnavailable ? null : projectId);

  const isRecalculating = useSchedulerStore((s) => s.isRecalculating);

  if (projectUnavailable) {
    return <ProjectNotFound />;
  }

  // A 429 on the project read is a verdict about now, not about the project. With
  // no cached detail the shell would otherwise render its frame around empty data
  // — indistinguishable from "nothing here" (#3621). Only the throttle is
  // handled here: a 403/404 on this endpoint is the unavailable state above.
  if (!projectDetail && classifyQueryError(projectError).kind === 'throttled') {
    return (
      <QueryErrorState
        error={projectError}
        message="Couldn't load this project."
        onRetry={() => void refetchProject()}
      />
    );
  }

  return (
    <ProjectShellFrame
      header={
        <>
          {/* Demo-data indicator — present on every project-level view of a sample
              program so the "this is demo data" cue survives navigation (#1053). */}
          <ProjectSampleIndicator projectId={projectId} />

          {/* RecalculatingBadge strip — visible while CPM is running (issue #40) */}
          {isRecalculating && (
            <div className="flex justify-end px-4 py-1 border-b border-neutral-border bg-neutral-surface-raised flex-shrink-0">
              <RecalculatingBadge isVisible={isRecalculating} />
            </div>
          )}
        </>
      }
    >
      {/* Active view — rendered by the matched child route */}
      <Outlet />
    </ProjectShellFrame>
  );
}
