import { useState, type MouseEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/Button';
import { useUpdateTask } from '@/hooks/useTaskMutations';
import { isSyncConflict } from '@/api/conflict';
import { toast } from '@/components/Toast/toast';
import type { Task } from '@/types';
import { SprintCommitmentChip } from './components/atoms';
import { NotReadyDialog } from './NotReadyDialog';
import { CheckIcon } from '@/components/Icons';

/** Minimal planned-sprint reference the commit toggle needs. */
export interface PlannedSprintRef {
  id: string;
  qualified_id: string;
}

interface Props {
  story: Task;
  projectId: string;
  /** The sprint currently in PLANNED state, or null when none is being planned. */
  plannedSprint: PlannedSprintRef | null;
  canManage: boolean;
}

/**
 * The Sprint cell on the Product Backlog (issue 1291). When a sprint is in
 * PLANNED state and the reader can manage the backlog, the read-only
 * sprint-commitment chip (rule 180) becomes a one-click commit toggle into that
 * sprint — the heart of the unified planning rail, so the Product Owner commits
 * stories until capacity is full without leaving the backlog. Otherwise it falls
 * back to the read-only chip (today's behavior).
 *
 * A story already committed to a DIFFERENT (e.g. active) sprint stays read-only
 * here: it is committed elsewhere and must not be moved from the planning surface.
 *
 * `useUpdateTask` only patches the ['tasks'] cache, so we invalidate
 * ['product-backlog'] on success — that query drives both this row and the rail's
 * derived committed-points count.
 */
export function SprintCommitButton({ story, projectId, plannedSprint, canManage }: Props) {
  const queryClient = useQueryClient();
  const updateTask = useUpdateTask();
  const [confirming, setConfirming] = useState(false);

  if (!plannedSprint || !canManage) return <SprintCommitmentChip story={story} />;
  if (story.sprintId && story.sprintId !== plannedSprint.id) {
    return <SprintCommitmentChip story={story} />;
  }

  const inSprint = story.sprintId === plannedSprint.id;
  const commit = (): void => {
    updateTask.mutate(
      { id: story.id, projectId, sprint: inSprint ? null : plannedSprint.id },
      {
        onSuccess: () => {
          void queryClient.invalidateQueries({ queryKey: ['product-backlog', projectId] });
        },
        // useUpdateTask toasts + rolls back on a 409; any other failure otherwise
        // rolls the optimistic "+ Add"/"✓ In" flip back with no signal (#2150).
        // Say so, and offer Retry (#1300) — guarded so it never stacks the
        // conflict toast. We claim only what is true: the write failed and was
        // rolled back. (Offline, TanStack pauses the mutation instead of failing
        // it — that state is shown on the row as "Waiting to sync" below.)
        onError: (error) => {
          if (isSyncConflict(error)) return;
          toast.action(
            inSprint ? "Couldn't remove the story." : "Couldn't add the story.",
            { label: 'Retry', onClick: commit },
            { variant: 'error' },
          );
        },
      },
    );
  };
  const toggle = (e: MouseEvent) => {
    e.stopPropagation(); // the row itself opens the story drawer
    // Advisory only (#2699): ask before committing a story the team has not
    // marked Ready. Removing never asks, and an unreported state is not "unready".
    if (!inSprint && story.dor && story.dor !== 'ready') setConfirming(true);
    else commit();
  };
  // Per-row pending indicator: a paused mutation is an offline write waiting in
  // the in-memory queue (guarded by PendingWritesGuard), distinct from in-flight.
  const pendingLabel = updateTask.isPaused
    ? 'Waiting to sync'
    : updateTask.isPending
      ? 'Saving…'
      : null;

  const button = (
    <Button
      variant={inSprint ? 'primary' : 'secondary'}
      size="sm"
      onClick={toggle}
      // The row's Enter/Space handler would otherwise swallow the keypress and
      // open the story instead of pressing this button.
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      }}
      disabled={updateTask.isPending}
      aria-label={
        inSprint
          ? `Remove ${story.name} from ${plannedSprint.qualified_id}`
          : `Add ${story.name} to ${plannedSprint.qualified_id}`
      }
    >
      {pendingLabel ? (
        <span role="status">{pendingLabel}</span>
      ) : inSprint ? (
        <>
          <CheckIcon className="inline-block h-3 w-3 align-[-0.125em] mr-1" aria-hidden="true" />
          In
        </>
      ) : (
        '+ Add'
      )}
    </Button>
  );

  return (
    <>
      {button}
      {confirming && (
        <NotReadyDialog
          storyName={story.name}
          sprintLabel={plannedSprint.qualified_id}
          blockers={story.dorBlockers}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            commit();
          }}
        />
      )}
    </>
  );
}
