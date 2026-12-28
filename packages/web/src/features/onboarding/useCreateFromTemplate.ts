import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted, invalidateProgramHealth } from '@/lib/gettingStartedCache';
import { useCreateProject, type CreateProjectPayload } from '@/hooks/useProjectMutations';
import { useApplyTemplate, type TemplateApplication } from '@/hooks/useProjectTemplates';
import { extractValidationMessage } from '@/lib/apiError';

const POLL_MS = 1000;
/** How long setup waits for the template. A worker that is down never reports, so the wait has to end. */
export const APPLY_WAIT_MS = 60_000;

export type CreatePhase = 'idle' | 'creating' | 'applying';

export type CreateFromTemplateResult =
  | { ok: true; projectId: string; applicationId: string; settled: boolean }
  | { ok: false; message: string };

const TRY_AGAIN = 'Your name, start date and calendar are still here, so you can try again.';

/**
 * Create a project and fill it from a template, as one act from the person's side.
 *
 * On the server these are two steps: the apply needs a project to write into. So when the
 * apply fails, the empty project it leaves is removed again. If that removal fails too, the
 * message names the project, and each later attempt tries to remove it again. A removal that
 * keeps failing does not block a new attempt.
 *
 * An apply that has not reported by {@link APPLY_WAIT_MS} is not a failure. The job is
 * durable and may still run, so the project is kept and the caller is told it is unsettled.
 */
export function useCreateFromTemplate() {
  const queryClient = useQueryClient();
  const { mutateAsync: createProject } = useCreateProject();
  const { mutateAsync: applyTemplate } = useApplyTemplate();
  const [phase, setPhase] = useState<CreatePhase>('idle');
  // A set, so a removal that fails twice is not forgotten when the next project is made.
  const leftovers = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const removeLeftovers = useCallback(async (): Promise<void> => {
    if (leftovers.current.size === 0) return;
    for (const id of [...leftovers.current]) {
      try {
        await apiClient.delete(`/projects/${id}/`);
        leftovers.current.delete(id);
      } catch {
        // Stays in the set for the next attempt.
      }
    }
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    invalidateProgramHealth(queryClient);
    // The project the create step counted is gone again.
    invalidateGettingStarted(queryClient);
  }, [queryClient]);

  /** The terminal application row, or null when it never reported in time. */
  const waitForApply = useCallback(
    async (applicationId: string): Promise<TemplateApplication | null> => {
      const deadline = Date.now() + APPLY_WAIT_MS;
      while (mounted.current && Date.now() < deadline) {
        try {
          const { data } = await apiClient.get<TemplateApplication>(
            `/template-applications/${applicationId}/`,
          );
          if (data.status !== 'pending' && data.status !== 'running') return data;
        } catch {
          // One failed read says nothing about the job. Keep asking until the deadline.
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      return null;
    },
    [],
  );

  const run = useCallback(
    async (
      templateId: string,
      project: CreateProjectPayload,
    ): Promise<CreateFromTemplateResult> => {
      const undo = async (id: string, reason: string): Promise<CreateFromTemplateResult> => {
        await removeLeftovers();
        return {
          ok: false,
          message: leftovers.current.has(id)
            ? `${reason} An empty project named “${project.name}” is left in your project list. ${TRY_AGAIN}`
            : `${reason} Nothing was created. ${TRY_AGAIN}`,
        };
      };
      try {
        setPhase('creating');
        await removeLeftovers();
        let projectId: string;
        try {
          projectId = (await createProject(project)).id;
        } catch (err: unknown) {
          return {
            ok: false,
            message: extractValidationMessage(err, `We couldn’t create the project. ${TRY_AGAIN}`),
          };
        }
        leftovers.current.add(projectId);
        setPhase('applying');
        let applicationId: string;
        try {
          applicationId = (await applyTemplate({ templateId, projectId })).application;
        } catch {
          return await undo(projectId, 'We couldn’t apply the template.');
        }
        const application = await waitForApply(applicationId);
        if (application !== null && application.status !== 'success') {
          return await undo(projectId, 'The template didn’t finish applying.');
        }
        leftovers.current.delete(projectId);
        return { ok: true, projectId, applicationId, settled: application !== null };
      } finally {
        setPhase('idle');
      }
    },
    [applyTemplate, createProject, removeLeftovers, waitForApply],
  );

  return { run, phase };
}
