import { useEffect, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import {
  MS_PROJECT_MAX_UPLOAD_MB,
  useCreateProjectFromImport,
} from '@/hooks/useMsProjectImportExport';
import {
  SEED_MAX_UPLOAD_MB,
  seedImportErrors,
  seedReplaceConflict,
  useImportProgramSeed,
  useProgramImportStatus,
  type ImportProgramSeedInput,
  type SeedReplaceConflict,
} from '@/hooks/useProgramSeedIo';
import { XMarkIcon } from '@/components/Icons';
import { METHODOLOGY_LABEL } from '@/features/programs/MethodologyFilter';
import type { Methodology } from '@/types';
import { ImportDropzone, type ImportRejectReason } from './ImportDropzone';
import { FormatPicker, type ImportFormat } from './FormatPicker';
import { SeedReplaceConfirmDialog } from './SeedReplaceConfirmDialog';
import { getFocusable } from '@/hooks/useFocusTrap';
import { isRateLimited, retryAfterSeconds, waitPhrase } from '@/lib/rateLimit';

interface Props {
  onClose: () => void;
  /** Called with the new project's id once the 202 lands; the caller navigates. */
  onCreated: (projectId: string) => void;
  /**
   * Called with the new program's id when a native TruePPM seed is imported
   * (ADR-0222). Only wired by the standalone entry (Sidebar) — a native export
   * re-materializes as a whole program, so it is not offered when `programId`
   * scopes the dialog to an existing program.
   */
  onProgramImported?: (programId: string) => void;
  /** When set, the new project is created already assigned to this program. */
  programId?: string;
  /** Program name for the "Added to …" affordance (shown only with programId). */
  programName?: string;
  /**
   * The program's `effective_methodology` (ADR-0107). The server seeds the imported
   * project with it (#3432) — the same value the New-project sheet's derived line
   * shows — so the affordance names it at the point of import rather than leaving
   * the importer to discover the delivery model from a settings hint later. Only
   * read alongside `programId`; omit when the program has not resolved yet.
   */
  programMethodology?: Methodology;
}

/** Only `.xml` is offered for MS Project today; `.mpp`/`.mpx` are gated (#128/#120). */
const XML_ONLY = ['.xml'] as const;
/** Native TruePPM seeds are canonical JSON documents (ADR-0109, #1611). */
const JSON_ONLY = ['.json'] as const;

/** Shown when neither the request nor the job gives a usable reason. */
const SEED_GENERIC_FAILURE = 'Import failed — please check the file and try again.';

/** Pull the server's `detail` message out of a failed MS Project request, if present. */
function msProjectErrorMessage(error: unknown): string {
  if (isAxiosError(error)) {
    const detail = (error.response?.data as { detail?: unknown } | undefined)?.detail;
    if (typeof detail === 'string') return detail;
  }
  return "Couldn't read this file. It may be corrupted or not a valid MS Project XML export.";
}

/**
 * The failure lines to show for the current import attempt.
 *
 * The native seed importer returns a line-level validation report (a list);
 * MS Project returns a single message. Normalized to a string[]. A failed
 * background job carries its own reason and stands in for the request error,
 * which by then has already resolved 202.
 */
function resolveErrorLines(
  isTruePpm: boolean,
  jobError: string | null,
  seedError: unknown,
  msError: unknown,
): string[] {
  if (!isTruePpm) return [msProjectErrorMessage(msError)];
  if (jobError) return [jobError];
  // A throttle is a wait, not a fault in the file (#2432).
  if (isRateLimited(seedError)) {
    return [`Too many imports in a row. Try again ${waitPhrase(retryAfterSeconds(seedError))}.`];
  }
  const lines = seedImportErrors(seedError);
  return lines.length > 0 ? lines : [SEED_GENERIC_FAILURE];
}

/**
 * The dialog's main panel content, in priority order: the error report, the
 * uploading spinner, the program-building spinner, or the format/dropzone
 * form. Pulled out of `ImportProjectModal`'s own render so this block's
 * conditionals are scored as their own function's cognitive complexity
 * rather than folded into the modal component's.
 */
function ImportModalBody({
  showError,
  errorLines,
  onClose,
  onTryDifferentFile,
  isUploading,
  fileName,
  building,
  format,
  onSelectFormat,
  truePpmEnabled,
  guidanceOpen,
  onToggleGuidance,
  isTruePpm,
  file,
  onSelect,
  onClear,
  onReject,
  rejectMsg,
  programId,
  programName,
  programMethodology,
  onImport,
}: {
  showError: boolean;
  errorLines: string[];
  onClose: () => void;
  onTryDifferentFile: () => void;
  isUploading: boolean;
  fileName: string | undefined;
  building: boolean;
  format: ImportFormat;
  onSelectFormat: (next: ImportFormat) => void;
  truePpmEnabled: boolean;
  guidanceOpen: boolean;
  onToggleGuidance: () => void;
  isTruePpm: boolean;
  file: File | null;
  onSelect: (picked: File) => void;
  onClear: () => void;
  onReject: (message: string, reason: ImportRejectReason) => void;
  rejectMsg: string | null;
  programId: string | undefined;
  programName: string | undefined;
  programMethodology: Methodology | undefined;
  onImport: () => void;
}) {
  if (showError) {
    return (
      <div role="alert" className="flex flex-col gap-3">
        {errorLines.length === 1 ? (
          <p className="text-sm text-neutral-text-primary">
            <XMarkIcon className="inline-block h-3 w-3 align-[-0.125em] mr-1" aria-hidden="true" />
            {errorLines[0]}
          </p>
        ) : (
          <div>
            <p className="text-sm font-medium text-neutral-text-primary">
              <XMarkIcon
                className="inline-block h-3 w-3 align-[-0.125em] mr-1"
                aria-hidden="true"
              />
              Couldn&apos;t import this file:
            </p>
            <ul className="mt-1 list-disc pl-5 text-xs text-neutral-text-secondary">
              {errorLines.slice(0, 8).map((message) => (
                <li key={message}>{message}</li>
              ))}
              {errorLines.length > 8 && <li>…and {errorLines.length - 8} more.</li>}
            </ul>
          </div>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded-control border border-neutral-border px-4 text-sm font-medium
              text-neutral-text-secondary hover:text-neutral-text-primary
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
          >
            Close
          </button>
          <button
            type="button"
            onClick={onTryDifferentFile}
            className="h-9 rounded-control bg-brand-primary px-4 text-sm font-medium text-neutral-text-inverse
              hover:bg-brand-primary-dark focus-visible:outline-none focus-visible:ring-2
              focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-brand-primary"
          >
            Try a different file
          </button>
        </div>
      </div>
    );
  }
  if (isUploading) {
    return (
      <div role="status" className="flex flex-col gap-3">
        <p className="text-sm text-neutral-text-primary">Uploading {fileName}…</p>
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-surface-raised"
          role="progressbar"
          aria-label="Uploading file"
        >
          <div className="h-full w-1/3 motion-safe:animate-pulse rounded-full bg-brand-primary" />
        </div>
      </div>
    );
  }
  if (building) {
    // The program shell already exists; only its projects and tasks are
    // still being built (ADR-0726 §6).
    return (
      <div role="status" className="flex flex-col gap-3">
        <p className="text-sm text-neutral-text-primary">Building the imported program…</p>
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-surface-raised"
          role="progressbar"
          aria-label="Building the imported program"
        >
          <div className="h-full w-1/2 motion-safe:animate-pulse rounded-full bg-brand-primary" />
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <FormatPicker
        format={format}
        onSelectFormat={onSelectFormat}
        truePpmEnabled={truePpmEnabled}
        guidanceOpen={guidanceOpen}
        onToggleGuidance={onToggleGuidance}
      />

      <ImportDropzone
        accept={isTruePpm ? JSON_ONLY : XML_ONLY}
        maxSizeMb={isTruePpm ? SEED_MAX_UPLOAD_MB : MS_PROJECT_MAX_UPLOAD_MB}
        file={file}
        onSelect={onSelect}
        onClear={onClear}
        onReject={onReject}
      />

      {rejectMsg && (
        <p role="alert" className="text-xs text-semantic-critical">
          {rejectMsg}
        </p>
      )}

      {!isTruePpm && programId && programName && (
        <p className="text-xs text-neutral-text-secondary">
          Will be added to the <strong>{programName}</strong> program
          {programMethodology ? (
            // Stated here because this is the one moment the importer is
            // looking: the server seeds the project with the program's
            // methodology (#3432), and a settings hint they never read is
            // the wrong place to learn what they just got.
            <>
              {' '}
              and start with its <strong>{METHODOLOGY_LABEL[programMethodology]}</strong>{' '}
              methodology.
            </>
          ) : (
            '.'
          )}
        </p>
      )}

      <div className="flex items-center justify-end gap-2 pt-2">
        <button
          type="button"
          onClick={onClose}
          className="h-9 rounded-control border border-neutral-border px-4 text-sm font-medium
            text-neutral-text-secondary hover:text-neutral-text-primary
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onImport}
          disabled={!file}
          // not a placeholder (rule 122 scope): disabled until the required input is provided
          className="h-9 rounded-control bg-brand-primary px-4 text-sm font-medium text-neutral-text-inverse
            hover:bg-brand-primary-dark disabled:cursor-not-allowed disabled:opacity-50
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white
            focus-visible:ring-offset-2 focus-visible:ring-offset-brand-primary"
        >
          Import
        </button>
      </div>
    </div>
  );
}

/**
 * Create-a-project-from-a-file modal (ADR-0092, ADR-0222, #797, #1611).
 *
 * Distinct from {@link ImportModal} (which imports into an existing project):
 * this creates a NEW thing from an uploaded file. Two sources via
 * {@link FormatPicker}:
 * - **MS Project** `.xml` → {@link useCreateProjectFromImport}. The 202 returns a
 *   project id synchronously; on success the modal hands it to `onCreated` and
 *   the caller navigates to the project, where the post-import `TaskRun` drives
 *   the importing → success/failure state (the VoC "no silent async" rule).
 * - **TruePPM** `.json` (native canonical seed) → {@link useImportProgramSeed}.
 *   A native export re-materializes as a whole *program* (ADR-0222), so on
 *   success the modal hands the new program id to `onProgramImported`. This tile
 *   is only live in the standalone entry (no `programId`). Since ADR-0726 the
 *   seed import is a queued job: a `409` naming a program the seed's slug
 *   collides with becomes a replace confirmation, and the `202` is polled to a
 *   terminal state so a background failure is surfaced here rather than landing
 *   the user on a half-built program.
 *
 * Focus is trapped within the dialog and restored to the trigger on close,
 * matching the app's modal convention (ImportModal / NewProjectModal).
 */
export function ImportProjectModal({
  onClose,
  onCreated,
  onProgramImported,
  programId,
  programName,
  programMethodology,
}: Props) {
  // A native TruePPM seed imports as a whole program, which cannot be nested
  // inside an existing program — so the tile is only a live choice in the
  // standalone entry (ADR-0222). Scoped-to-a-program dialogs stay MS Project.
  const truePpmEnabled = !programId;

  const [format, setFormat] = useState<ImportFormat>('msproject');
  const [file, setFile] = useState<File | null>(null);
  const [rejectMsg, setRejectMsg] = useState<string | null>(null);
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const [conflict, setConflict] = useState<SeedReplaceConflict | null>(null);
  const [job, setJob] = useState<{ programId: string; jobId: string } | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<Element | null>(null);

  const createMut = useCreateProjectFromImport();
  const seedMut = useImportProgramSeed();

  const isTruePpm = format === 'trueppm';
  const activeMut = isTruePpm ? seedMut : createMut;

  const jobQuery = useProgramImportStatus(job?.programId, job?.jobId);
  const jobStatus = jobQuery.data?.status;
  const jobErrorDetail = jobQuery.data?.error_detail;

  useEffect(() => {
    triggerRef.current = document.activeElement;
    dialogRef.current?.focus();
    return () => {
      if (triggerRef.current instanceof HTMLElement) triggerRef.current.focus();
    };
  }, []);

  useEffect(() => {
    if (!job) return;
    if (jobStatus === 'success') {
      onProgramImported?.(job.programId);
    } else if (jobStatus === 'failed') {
      setJob(null);
      setJobError(jobErrorDetail || SEED_GENERIC_FAILURE);
    }
  }, [job, jobStatus, jobErrorDetail, onProgramImported]);

  useEffect(() => {
    // The replace confirmation is a nested `alertdialog` that traps focus itself
    // (web-rule 245b); this shell's trap must yield while it is open or Escape
    // closes both and Tab is handled twice.
    if (conflict) return undefined;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusable = getFocusable(dialogRef.current);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose, conflict]);

  function resetMutations() {
    createMut.reset();
    seedMut.reset();
    setConflict(null);
    setJob(null);
    setJobError(null);
  }

  function handleFormatChange(next: ImportFormat) {
    if (next === format) return;
    // A picked file is format-specific (different accepted extensions), so
    // switching formats clears it and any prior attempt.
    setFormat(next);
    setFile(null);
    setRejectMsg(null);
    setGuidanceOpen(false);
    resetMutations();
  }

  function handleSelect(picked: File) {
    setRejectMsg(null);
    resetMutations();
    setFile(picked);
  }

  function handleReject(message: string, reason: ImportRejectReason) {
    setRejectMsg(message);
    // For MS Project the usual rejected file is a .mpp/.mpx — surface the
    // conversion guidance. The native JSON path has no such disclosure.
    //
    // Gated on `'extension'` (#2892): a `'size'` rejection is usually a valid but
    // oversized MSPDI `.xml`, and opening a "how to save as XML" disclosure at
    // that user describes what they just did.
    if (!isTruePpm && reason === 'extension') setGuidanceOpen(true);
  }

  function submitSeed(input: ImportProgramSeedInput) {
    setJobError(null);
    seedMut.mutate(input, {
      onSuccess: (queued) => {
        setJob({ programId: queued.program_id, jobId: queued.import_request_id });
      },
      onError: (error) => {
        // A 409 is a question, not a fault in the file — route it to the
        // confirmation instead of the error report (ADR-0726 §1).
        const replaces = seedReplaceConflict(error);
        if (replaces) setConflict(replaces);
      },
    });
  }

  function handleImport() {
    if (!file || activeMut.isPending) return;
    if (isTruePpm) {
      submitSeed({ file });
      return;
    }
    createMut.mutate({ file, programId }, { onSuccess: (data) => onCreated(data.project_id) });
  }

  function cancelReplace() {
    setConflict(null);
    // Back to idle with the file still picked, rather than leaving the 409 to
    // repaint as an error report the moment the dialog closes.
    seedMut.reset();
  }

  function confirmReplace() {
    if (!file || !conflict) return;
    const expectedProgramId = conflict.program_id;
    setConflict(null);
    // Prefer the compare-and-swap token over a bare `replace`: the collision set
    // can move between the refusal and this click, and the server must refuse
    // again rather than destroy a program the user never saw named.
    submitSeed({ file, replace: true, expectedProgramId });
  }

  // The native seed importer returns a line-level validation report (a list);
  // MS Project returns a single message. Normalize both to a string[]. A failed
  // background job carries its own reason and stands in for the request error,
  // which by then has already resolved 202.
  const errorLines: string[] = resolveErrorLines(
    isTruePpm,
    jobError,
    seedMut.error,
    createMut.error,
  );

  // A 409 is displayed as the confirmation dialog, so the mutation's error state
  // must not also paint the error branch behind it.
  const showError = jobError !== null || (activeMut.isError && conflict === null);
  const building = isTruePpm && job !== null;

  const subtitle = isTruePpm
    ? 'Upload a TruePPM export (.json) to recreate its program and projects.'
    : 'Upload a Microsoft Project file to create a new project from its schedule.';

  return (
    <>
      <button
        type="button"
        aria-label="Close dialog"
        className="fixed inset-0 z-50 cursor-default bg-neutral-overlay"
        onClick={onClose}
      />
      <div className="pointer-events-none fixed inset-0 z-[51] flex items-center justify-center p-4">
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Import a project"
          tabIndex={-1}
          className="pointer-events-auto w-full max-w-[560px] rounded-card border border-neutral-border
            bg-neutral-surface p-6 focus-visible:outline-none"
        >
          <h2 className="mb-1 text-base font-semibold text-neutral-text-primary">
            Import a project
          </h2>
          <p className="mb-5 text-xs text-neutral-text-secondary">{subtitle}</p>

          <ImportModalBody
            showError={showError}
            errorLines={errorLines}
            onClose={onClose}
            onTryDifferentFile={() => {
              setFile(null);
              resetMutations();
            }}
            isUploading={activeMut.isPending}
            fileName={file?.name}
            building={building}
            format={format}
            onSelectFormat={handleFormatChange}
            truePpmEnabled={truePpmEnabled}
            guidanceOpen={guidanceOpen}
            onToggleGuidance={() => setGuidanceOpen((o) => !o)}
            isTruePpm={isTruePpm}
            file={file}
            onSelect={handleSelect}
            onClear={() => {
              setFile(null);
              setRejectMsg(null);
              resetMutations();
            }}
            onReject={handleReject}
            rejectMsg={rejectMsg}
            programId={programId}
            programName={programName}
            programMethodology={programMethodology}
            onImport={handleImport}
          />
        </div>
      </div>
      {conflict && (
        <SeedReplaceConfirmDialog
          conflict={conflict}
          onCancel={cancelReplace}
          onConfirm={confirmReplace}
        />
      )}
    </>
  );
}
