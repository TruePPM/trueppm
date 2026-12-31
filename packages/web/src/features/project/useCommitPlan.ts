import { useEffect, useRef, useState, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { toast } from '@/components/Toast/toast';
import { commitRefusalMessage } from '@/hooks/commitRefusal';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProject } from '@/hooks/useProject';
import { useCommitProject } from '@/hooks/useProjectMutations';
import { canCommitPlan } from '@/lib/roles';

/**
 * The draft-to-committed act on a project Overview (#3129): the state, the gate and
 * the confirm sheet's handlers, shared by the current Overview and the shell v2 one so
 * the two cannot drift in who is offered the button or what a refusal says.
 *
 * `focusAfterCommit` is the control that survives the lifecycle flip. The Commit
 * trigger unmounts in the same beat the sheet closes, so the focus trap's restore
 * lands on a detached node and focus would fall to `<body>` (WCAG 2.4.3).
 */
export function useCommitPlan(projectId: string, focusAfterCommit: RefObject<HTMLElement | null>) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const { data: project } = useProject(projectId);
  const { role } = useCurrentUserRole(projectId);
  const commitProject = useCommitProject(projectId);
  const queryClient = useQueryClient();
  const restoreFocusAfterCommit = useRef(false);

  // The draft lifecycle (#2962, #3129). Strict equality against 'draft', never a
  // falsy check: `lifecycle` is absent on a response cached before #3129, and
  // treating absent as draft would offer Commit on an already-committed plan.
  const isDraft = project?.lifecycle === 'draft';
  // Admin+ per ADR-0773's matrix row, which the endpoint enforces (#3129).
  // Everyone sees the Draft state; only Admin+ gets the button — a Team Member
  // needs to know the plan has not been agreed to, not to be offered the act.
  const canCommit = canCommitPlan(role);

  function confirm() {
    if (!navigator.onLine) {
      // Never queue this optimistically. Commit is one-way and server-authoritative:
      // an offline "success" the server later refuses would tell the PM the anchor
      // is laid down when it is not. Same guard as BaselineTab's capture.
      toast.error("You're offline — committing needs a connection.");
      return;
    }
    commitProject.mutate(undefined, {
      onSuccess: (result) => {
        restoreFocusAfterCommit.current = true;
        setDialogOpen(false);
        toast.success(
          `Plan committed — ${result.baseline_name} captured from ${result.task_count} ` +
            `task${result.task_count === 1 ? '' : 's'} across ${result.assigned_resource_count} ` +
            `assigned ${result.assigned_resource_count === 1 ? 'resource' : 'resources'}.`,
        );
      },
      onError: (error) => {
        // A 409 means someone else committed while this sheet was open; a 422 means the
        // program's schedule cannot be computed, so v1 has no dates. Retrying clears
        // neither, so say what happened and close — the `onSuccess` cache
        // invalidation does not run on an error path, so refetch the project
        // explicitly or the button keeps offering an act the server will refuse.
        const refusal = commitRefusalMessage(error);
        if (refusal !== null) {
          // Only a 409 makes the button disappear. After a 422 the project is still a
          // draft, so the effect would return early and leave the flag armed for a later
          // commit by someone else to move focus onto the surviving control.
          if (axios.isAxiosError(error) && error.response?.status === 409) {
            restoreFocusAfterCommit.current = true;
          }
          setDialogOpen(false);
          toast.error(refusal);
          void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
          return;
        }
        toast.error("Couldn't commit the plan — try again.");
      },
    });
  }

  // Deliberately keyed on the trigger being *gone* rather than on the sheet closing:
  // Cancel and Escape leave the Commit button mounted, and the trap has already put
  // focus back on it — stealing that would be the same bug pointed the other way. The
  // lifecycle refetch lands a render or two after the sheet closes, so this waits for
  // it rather than firing on the close alone.
  useEffect(() => {
    if (!restoreFocusAfterCommit.current || dialogOpen) return;
    if (isDraft && canCommit) return;
    restoreFocusAfterCommit.current = false;
    focusAfterCommit.current?.focus();
  }, [dialogOpen, isDraft, canCommit, focusAfterCommit]);

  return {
    isDraft,
    canCommit,
    dialogOpen,
    isPending: commitProject.isPending,
    open: () => setDialogOpen(true),
    cancel: () => {
      if (!commitProject.isPending) setDialogOpen(false);
    },
    confirm,
  };
}
