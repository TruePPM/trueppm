import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import axios from 'axios';
import {
  seedImportErrors,
  seedReplaceConflict,
  useImportProgramSeed,
  useProgramImportStatus,
  type ImportProgramSeedInput,
  type SeedReplaceConflict,
} from '@/hooks/useProgramSeedIo';
import { useRateLimitCooldown } from '@/hooks/useRateLimitCooldown';
import { waitPhrase } from '@/lib/rateLimit';
import { SeedReplaceConfirmDialog } from '@/components/import/SeedReplaceConfirmDialog';
import { useImportJobStore } from './importJobStore';

interface ImportProgramButtonProps {
  /** Visual variant — header (compact, secondary) or empty-state (large). */
  variant?: 'header' | 'hero';
}

const GENERIC_FAILURE = 'Import failed — please check the file and try again.';

/**
 * "Import from JSON" affordance on the programs index (#615, #2574, #2581).
 *
 * Opens a native file picker, uploads the chosen seed file, and navigates to the
 * imported program. Three server answers are distinct outcomes and are handled
 * as such:
 * - **`400`** — a line-level validation report, shown inline so the user can fix
 *   the file;
 * - **`409`** — a live program of theirs already holds this seed's slug. That is
 *   a question, not a failure, so it becomes a confirmation dialog and the file
 *   is re-submitted with the compare-and-swap token from the refusal;
 * - **`202`** — the program shell exists, its subtree is building. The job is
 *   polled to a terminal state so a background failure cannot land the user on a
 *   half-built program with no explanation (ADR-0726 §6).
 *
 * The job handle is persisted (#3803), so returning to this page finds the import
 * again. An import started on this visit redirects on success; a resumed one
 * offers a link instead, so nobody is moved off the page they just opened.
 *
 * The empty Programs page mounts both variants over one shared job, so only the
 * `header` one (mounted in every page state) polls and reports it; `hero` is just
 * disabled while it builds. Upload refusals stay with the button that was used.
 */
export function ImportProgramButton({ variant = 'header' }: ImportProgramButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const importSeed = useImportProgramSeed();
  const [errors, setErrors] = useState<string[]>([]);
  const cooldown = useRateLimitCooldown();
  const [conflict, setConflict] = useState<SeedReplaceConflict | null>(null);
  // Held across the 409 so the confirmation can re-submit the very same bytes —
  // the file input has already been cleared to allow re-picking after a fix.
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const job = useImportJobStore((s) => s.job);
  const setJob = useImportJobStore((s) => s.setJob);
  const startedJobId = useImportJobStore((s) => s.startedJobId);
  const setStartedJobId = useImportJobStore((s) => s.setStartedJobId);
  const reportsJob = variant === 'header';

  const jobQuery = useProgramImportStatus(
    reportsJob ? job?.programId : undefined,
    reportsJob ? job?.jobId : undefined,
  );
  const jobStatus = jobQuery.data?.status;
  const jobError = jobQuery.data?.error_detail;

  const httpStatus = axios.isAxiosError(jobQuery.error) ? jobQuery.error.response?.status : null;
  // The job or its program is gone, or belongs to another account.
  const gone = httpStatus === 403 || httpStatus === 404;

  // Leaving the page turns a job started here into a resumed one.
  useEffect(() => {
    if (!reportsJob) return;
    return () => setStartedJobId(null);
  }, [reportsJob, setStartedJobId]);

  // A retry, from either button, retires the previous failure.
  useEffect(() => {
    if (job?.jobId) setErrors([]);
  }, [job?.jobId]);

  useEffect(() => {
    if (!reportsJob || !job) return;
    if (gone) {
      setJob(null);
    } else if (jobStatus === 'success' && startedJobId === job.jobId) {
      setJob(null);
      void navigate(`/programs/${job.programId}/overview`);
    } else if (jobStatus === 'failed') {
      setJob(null);
      setErrors([jobError || GENERIC_FAILURE]);
    }
  }, [reportsJob, job, gone, jobStatus, jobError, startedJobId, navigate, setJob]);

  const submit = (input: ImportProgramSeedInput) => {
    setErrors([]);
    cooldown.clear();
    importSeed.mutate(input, {
      onSuccess: (queued) => {
        setStartedJobId(queued.import_request_id);
        setJob({ programId: queued.program_id, jobId: queued.import_request_id });
      },
      onError: (error) => {
        if (cooldown.start(error)) return; // 429: the cooldown note below says when to retry
        const replaces = seedReplaceConflict(error);
        if (replaces) {
          setConflict(replaces);
          return;
        }
        const detail = seedImportErrors(error);
        setErrors(detail.length > 0 ? detail : [GENERIC_FAILURE]);
      },
    });
  };

  const onPick = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ''; // allow re-selecting the same file after a fix
    if (!file) return;
    setPendingFile(file);
    submit({ file });
  };

  const confirmReplace = () => {
    if (!pendingFile || !conflict) return;
    const expectedProgramId = conflict.program_id;
    setConflict(null);
    submit({ file: pendingFile, replace: true, expectedProgramId });
  };

  const finished = reportsJob && job !== null && jobStatus === 'success';
  const building = job !== null && !finished;
  const busy = importSeed.isPending || building || cooldown.active;
  const label = importSeed.isPending
    ? 'Importing…'
    : reportsJob && building
      ? 'Building…'
      : 'Import from JSON';
  // not a placeholder (rule 122 scope): disabled while the request is pending, or during a cooldown (boundary)
  const className =
    variant === 'header'
      ? `h-9 rounded-control border border-neutral-border px-4 text-sm font-medium text-neutral-text-primary
         hover:bg-neutral-surface-raised
         focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
         disabled:opacity-60`
      : `h-10 rounded-control border border-neutral-border px-5 text-sm font-medium text-neutral-text-primary
         hover:bg-neutral-surface-raised
         focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
         disabled:opacity-60`;

  return (
    <div
      className={
        variant === 'hero' ? 'flex flex-col items-center' : 'inline-flex flex-col items-end'
      }
    >
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        className={className}
      >
        {label}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="application/json,.json"
        onChange={onPick}
        className="hidden"
        aria-label="Program seed JSON file"
        data-testid="program-seed-file-input"
      />
      {reportsJob && building && (
        <p role="status" className="mt-3 text-xs text-neutral-text-secondary">
          Building the imported program…
        </p>
      )}
      {finished && (
        <p role="status" className="mt-3 text-xs text-neutral-text-secondary">
          Your program import finished.{' '}
          <Link
            to={`/programs/${job.programId}/overview`}
            onClick={() => setJob(null)}
            className="font-semibold text-brand-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary rounded-control"
          >
            Open program
          </Link>{' '}
          <button
            type="button"
            onClick={() => setJob(null)}
            className="underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary rounded-control"
          >
            Dismiss
          </button>
        </p>
      )}
      {cooldown.active && (
        <p role="alert" className="mt-3 max-w-md text-left text-xs text-neutral-text-secondary">
          You&rsquo;ve imported several programs in a row. Pick the file again{' '}
          {waitPhrase(cooldown.waitSeconds)}.
        </p>
      )}
      {errors.length > 0 && (
        <div
          role="alert"
          className="mt-3 max-w-md rounded-card border border-semantic-critical/40 bg-semantic-critical-bg p-3 text-left"
        >
          <p className="text-sm font-medium text-semantic-critical">Could not import this file:</p>
          <ul className="mt-1 list-disc pl-5 text-xs text-neutral-text-secondary">
            {errors.slice(0, 8).map((message) => (
              <li key={message}>{message}</li>
            ))}
            {errors.length > 8 && <li>…and {errors.length - 8} more.</li>}
          </ul>
        </div>
      )}
      {conflict && (
        <SeedReplaceConfirmDialog
          conflict={conflict}
          onCancel={() => setConflict(null)}
          onConfirm={confirmReplace}
        />
      )}
    </div>
  );
}
