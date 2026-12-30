import { useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { FOCUS_RING } from '@/components/page2/classes';
import { CommitPlanConfirmDialog } from '@/features/project/CommitPlanConfirmDialog';
import { DRAFT_EXCLUSION_SENTENCE } from '@/features/project/draftExclusion';
import { HealthEvidence } from '@/features/project/HealthEvidence';
import { SET_COMMITMENT_QUERY } from '@/features/project/SetCommitmentDialog';
import { UpdateStatusDialog } from '@/features/project/UpdateStatusDialog';
import { useCommitPlan } from '@/features/project/useCommitPlan';
import { ChangesetIndicator } from '@/features/schedule/ChangesetIndicator';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProject } from '@/hooks/useProject';
import { useShellStats } from '@/hooks/useShellStats';
import { ROLE_ADMIN } from '@/lib/roles';

const BUTTON = `inline-flex min-h-[44px] items-center justify-center rounded-lg px-4 text-sm font-medium ${FOCUS_RING}`;
// not a placeholder (rule 122 scope): disabled while the commit request is pending
const PRIMARY = `${BUTTON} bg-p1-brand text-p1-on-brand disabled:cursor-not-allowed disabled:opacity-50`;
const SECONDARY = `${BUTTON} border border-p1-hairline bg-p1-surface-1 text-p1-text-1`;

/**
 * The project's own state on the shell v2 Overview (#4758): whether the plan is a
 * draft and the Commit act (#3129), the open changeset of a committed one (ADR-1477),
 * the manual health report and its note, what the health band stands on, and the
 * commitment date it is measured against (ADR-1464).
 *
 * Every dialog, sentence and role gate is the current Overview's: the Draft state is
 * shown to every role and Commit to Admin and above; the report editor opens for every
 * role and is read-only below Admin; the commitment actions are Admin and above.
 */
export function OverviewStatus2({ projectId }: { projectId: string }) {
  const { data: project } = useProject(projectId);
  const { role } = useCurrentUserRole(projectId);
  const { data: stats } = useShellStats();
  const [, setParams] = useSearchParams();
  const [statusOpen, setStatusOpen] = useState(false);
  // The control that survives a commit, so it takes focus once Commit unmounts.
  const statusRef = useRef<HTMLButtonElement>(null);
  const commit = useCommitPlan(projectId, statusRef);

  return (
    <section aria-label="Plan and health status" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-end gap-3">
        {/* The header carries the Draft chip on every view; this states what it costs. */}
        {commit.isDraft && (
          <p
            className="min-w-0 flex-1 basis-60 text-xs text-p1-text-2"
            data-testid="overview2-draft"
          >
            {DRAFT_EXCLUSION_SENTENCE}
          </p>
        )}
        <button
          ref={statusRef}
          type="button"
          className={SECONDARY}
          onClick={() => setStatusOpen(true)}
        >
          Update status
        </button>
        {commit.isDraft && commit.canCommit && (
          <button
            type="button"
            className={PRIMARY}
            onClick={commit.open}
            disabled={commit.isPending}
          >
            Commit plan
          </button>
        )}
        {/* Commit's slot once committed: the open changeset and its Review action.
            Renders nothing while the changeset is empty, or below Scheduler. */}
        {project?.lifecycle === 'active' && (
          <ChangesetIndicator projectId={projectId} currentRole={role} />
        )}
      </div>
      {stats && (
        // The evidence brings its own inline padding (it is built for a popover).
        <div className="-mx-2">
          <HealthEvidence
            projectId={projectId}
            stats={stats}
            // The dialog is mounted by the page, so the URL is what opens it.
            onSetCommitment={() =>
              setParams((prev) => {
                prev.set(SET_COMMITMENT_QUERY, '1');
                return prev;
              })
            }
          />
        </div>
      )}
      {commit.dialogOpen && (
        <CommitPlanConfirmDialog
          isPending={commit.isPending}
          onCancel={commit.cancel}
          onConfirm={commit.confirm}
        />
      )}
      {statusOpen && (
        <UpdateStatusDialog
          projectId={projectId}
          currentHealth={project?.health ?? 'AUTO'}
          currentNote={project?.health_report_note ?? ''}
          canEdit={role !== null && role >= ROLE_ADMIN}
          onClose={() => setStatusOpen(false)}
        />
      )}
    </section>
  );
}
