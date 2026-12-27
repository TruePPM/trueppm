import { useId, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { AxiosError } from 'axios';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useProject } from '@/hooks/useProject';
import { useUpdateProject } from '@/hooks/useProjectMutations';
import { ROLE_ADMIN } from '@/lib/roles';

/** The query that opens the dialog on a project's Overview, from the health badge or the checklist. */
export const SET_COMMITMENT_QUERY = 'commitment';

/**
 * Opens {@link SetCommitmentDialog} when the Overview URL carries `?commitment=1`.
 *
 * One mount, reached by link, so the shell's badge and the getting-started checklist
 * share one editor and one role gate. Below Admin it renders nothing: the server
 * refuses the write, and the page behind it still explains the project.
 */
export function SetCommitmentDialogHost({ projectId }: { projectId: string }) {
  const [params, setParams] = useSearchParams();
  const asked = params.get(SET_COMMITMENT_QUERY) === '1';
  return asked ? (
    <GatedDialog
      projectId={projectId}
      onClose={() =>
        setParams(
          (prev) => {
            prev.delete(SET_COMMITMENT_QUERY);
            return prev;
          },
          { replace: true },
        )
      }
    />
  ) : null;
}

function GatedDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const { role } = useCurrentUserRole(projectId);
  const { data: project } = useProject(projectId);
  if (role === null || role < ROLE_ADMIN || !project) return null;
  return (
    <SetCommitmentDialog
      projectId={projectId}
      current={project.commitment_date ?? null}
      onClose={onClose}
    />
  );
}

function errorMessage(err: unknown): string {
  const data = (err as AxiosError<{ detail?: string; commitment_date?: string[] }>)?.response?.data;
  return data?.commitment_date?.[0] ?? data?.detail ?? 'Could not save the commitment. Try again.';
}

/**
 * Sets the date a project is measured against (ADR-1464 §1). It is the fallback the
 * health band uses when the project has no active baseline, which the body copy says so
 * nobody expects it to move a baselined project.
 */
export function SetCommitmentDialog({
  projectId,
  current,
  onClose,
}: {
  projectId: string;
  current: string | null;
  onClose: () => void;
}) {
  const [value, setValue] = useState(current ?? '');
  const [error, setError] = useState<string | null>(null);
  const update = useUpdateProject(projectId);
  const busy = update.isPending;
  const titleId = useId();
  const bodyId = useId();
  const inputId = useId();
  // Closing mid-request would hide whether it was saved.
  const close = () => {
    if (!busy) onClose();
  };
  const dialogRef = useFocusTrap<HTMLDivElement>(true, close, busy);

  async function save() {
    setError(null);
    try {
      await update.mutateAsync({ commitment_date: value === '' ? null : value });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      tabIndex={-1}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-neutral-overlay focus:outline-none motion-safe:animate-scrim-fade"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <form
        className="mx-4 w-full max-w-md rounded-card border border-neutral-border bg-neutral-surface p-5 motion-safe:animate-modal-scale-in"
        onSubmit={(e) => {
          e.preventDefault();
          if (value !== (current ?? '') && !busy) void save();
        }}
      >
        <h2 id={titleId} className="mb-2 text-sm font-semibold text-neutral-text-primary">
          {current === null ? 'Set commitment' : 'Change commitment'}
        </h2>
        <p id={bodyId} className="mb-4 text-xs text-neutral-text-secondary">
          The finish date you&apos;ve promised. Project health compares the P80 forecast with it. An
          active baseline takes precedence over this date.
        </p>
        <label htmlFor={inputId} className="mb-1 block text-xs text-neutral-text-primary">
          Commitment date
        </label>
        <input
          id={inputId}
          type="date"
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
          className="mb-1 h-11 w-full rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
        />
        <p className="mb-4 text-xs text-neutral-text-secondary">
          {current === null ? 'You can change or remove it later.' : 'Clear the date to remove it.'}
        </p>
        {error && (
          <p role="alert" className="mb-3 text-xs text-semantic-critical">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={close}
            className="h-11 rounded border border-neutral-border bg-transparent px-3 text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 md:h-8"
          >
            Cancel
          </button>
          <button
            type="submit"
            // not a placeholder (rule 122 scope): disabled until the date differs, or while the request is pending
            disabled={value === (current ?? '') || busy}
            className="h-11 rounded border-none bg-brand-primary px-3 text-[13px] font-medium text-white hover:bg-brand-primary-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-brand-primary disabled:cursor-not-allowed disabled:opacity-50 dark:text-navy-900 md:h-8"
          >
            {busy ? 'Saving…' : 'Save commitment'}
          </button>
        </div>
      </form>
    </div>
  );
}
