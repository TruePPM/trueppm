import { useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useProgram } from '@/hooks/useProgram';
import { useFeatureFlag } from '@/lib/featureFlags';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { Button } from '@/components/Button';
import {
  useCloseProgram,
  useDeleteProgram,
  useReopenProgram,
  useSplitProgram,
  useTransferSponsorship,
} from '@/hooks/useProgramMutations';
import { SettingsPageTitle } from '../SettingsShell';
import { LifecycleCard } from '../components/LifecycleCard';
import { TransferOwnershipDialog } from '../components/TransferOwnershipDialog';
import { SplitProgramDialog } from '../components/SplitProgramDialog';
import { useProgramId } from '@/hooks/useProgramId';

/** A React-Query/Axios error's message, or null for non-Error rejections. */
function errorMessage(err: unknown): string | null {
  return err instanceof Error ? err.message : null;
}

/**
 * Delete critical zone (a soft delete to program Trash): type-to-confirm the program code (or name) then
 * delete. Split out of {@link ProgramArchivePage} to keep the page's cognitive
 * complexity in budget (issue #2356) — no rendered change.
 */
function DeleteProgramCard({
  usesCode,
  confirmTarget,
  confirmText,
  onConfirmTextChange,
  confirmed,
  busy,
  onDelete,
  deleteError,
}: {
  usesCode: boolean;
  confirmTarget: string;
  confirmText: string;
  onConfirmTextChange: (value: string) => void;
  confirmed: boolean;
  busy: boolean;
  onDelete: () => void;
  deleteError: string | null;
}) {
  // Shell v2 phone pass (#5102): the code input and the destructive button stack full width.
  const v2 = useFeatureFlag('shell_v2');
  return (
    <div data-settings-field="Delete program" className="rounded-card border border-semantic-critical bg-semantic-critical-bg p-4">
      <h2 className="text-[13px] font-bold text-semantic-critical mb-1">
        Delete program
      </h2>
      <p className="text-[12px] text-neutral-text-primary mb-3 leading-relaxed">
        Moves this program to program Trash for everyone. Member projects are{' '}
        <strong className="text-neutral-text-primary">not</strong> deleted — they become
        standalone projects. A Program Admin can restore the program through the API; the web app
        has no program Trash page yet.
      </p>
      <div className="rounded-card border border-neutral-border bg-neutral-surface px-3 py-2.5 mb-3">
        <div className="text-[12px] text-neutral-text-secondary mb-2">
          To confirm, type the program {usesCode ? 'code' : 'name'}:
        </div>
        <div className={v2 ? 'flex flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch' : 'flex items-center gap-2'}>
          <code className="px-2 py-0.5 rounded-chip bg-neutral-surface-sunken border border-neutral-border tppm-mono text-[12px] text-neutral-text-primary">
            {confirmTarget || '…'}
          </code>
          <input
            type="text"
            value={confirmText}
            onChange={(e) => onConfirmTextChange(e.target.value)}
            placeholder={confirmTarget ? `Type ${confirmTarget} to confirm` : 'Loading…'}
            aria-label="Confirm delete by typing the program code or name"
            disabled={!confirmTarget}
            className={[
              v2 ? 'w-[240px] max-md:w-full' : 'w-[240px]',
              'h-8 px-2.5 rounded-control border tppm-mono text-[12px] text-neutral-text-primary bg-neutral-surface-raised',
              'placeholder:text-neutral-text-secondary',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical',
              confirmText && !confirmed ? 'border-semantic-critical' : 'border-neutral-border',
            ].join(' ')}
          />
        </div>
      </div>
      <button
        type="button"
        disabled={!confirmed || busy}
        onClick={onDelete}
        className={[
          'px-4 py-2 rounded-control text-[13px] font-semibold text-semantic-on-critical bg-semantic-critical transition-opacity',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical focus-visible:ring-offset-1',
          v2 ? 'max-md:w-full max-md:min-h-11' : '',
          confirmed && !busy ? 'opacity-100 hover:opacity-90' : 'opacity-40 cursor-not-allowed',
        ].join(' ')}
      >
        {busy ? 'Deleting…' : 'Delete program'}
      </button>
      {deleteError ? (
        <p className="mt-2 text-[11px] text-semantic-critical" role="alert">
          {deleteError}
        </p>
      ) : null}
    </div>
  );
}

/** Program > Archive / Transfer / Close settings page. */
export function ProgramArchivePage() {
  const programId = useProgramId();
  const { data: program } = useProgram(programId);
  const navigate = useNavigate();

  // The typed-confirmation phrase — prefer ``code`` (short identifier shared
  // with task-ID prefixes) and fall back to ``name`` for programs created
  // before #523 added the code field.
  const confirmTarget = (program?.code || program?.name || '').trim();

  const [confirmText, setConfirmText] = useState('');
  const confirmed = confirmTarget !== '' && confirmText === confirmTarget;

  const close = useCloseProgram();
  const reopen = useReopenProgram();
  const remove = useDeleteProgram();
  const transfer = useTransferSponsorship();
  const split = useSplitProgram();

  const [transferOpen, setTransferOpen] = useState(false);
  const transferError = errorMessage(transfer.error);

  const [splitOpen, setSplitOpen] = useState(false);
  const splitError = errorMessage(split.error);

  const isClosed = Boolean(program?.is_closed);
  const closeActionLabel = isClosed ? 'Reopen program…' : 'Close program…';

  const closeError = errorMessage(isClosed ? reopen.error : close.error);
  const deleteError = errorMessage(remove.error);

  // Shell v2: closing a program names its consequence and asks for the program code
  // first, mirroring project archive (rule 462). Reopen stays one click: it restores.
  const v2 = useFeatureFlag('shell_v2');
  const closeConfirmId = useId();
  const [closeArming, setCloseArming] = useState(false);
  const [closeConfirmText, setCloseConfirmText] = useState('');
  const closeConfirmed = confirmTarget !== '' && closeConfirmText === confirmTarget;

  // Focus follows the confirmation: arming moves it into the code input; cancel or
  // confirm returns it to the Close button, whose own click opened the zone.
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const closeInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (closeArming) closeInputRef.current?.focus();
  }, [closeArming]);
  const disarmClose = () => {
    setCloseArming(false);
    setCloseConfirmText('');
    closeButtonRef.current?.focus();
  };

  const onToggleClose = () => {
    if (!programId) return;
    if (!isClosed && v2) {
      setCloseArming(true);
      return;
    }
    if (isClosed) {
      reopen.mutate(programId);
    } else {
      close.mutate(programId);
    }
  };

  const onDelete = () => {
    if (!programId) return;
    remove.mutate(programId, {
      onSuccess: () => {
        void navigate('/', { replace: true });
      },
    });
  };

  return (
    <div>
      <SettingsPageTitle
        title="Archive / Close"
        subtitle="Lifecycle actions for this program. All actions are logged and can be reviewed in the workspace audit log."
      />

      <div className="px-6 pb-8 max-w-[720px] space-y-3.5">
        <LifecycleCard
          title={isClosed ? 'Reopen program' : 'Close program'}
          tone="neutral"
          description={
            isClosed
              ? 'Restore writes to the program shell (members, settings, ceremonies). Child projects are unaffected.'
              : 'Marks the program shell read-only (members, settings, ceremonies). Child projects remain active.'
          }
          actionLabel={closeActionLabel}
          notes={
            isClosed
              ? ['Reversible — returns the program to its previous state.']
              : [
                  'Baselines, audit log, time entries, and attachments are retained.',
                  'Reversible by any Program Admin.',
                ]
          }
          onClick={onToggleClose}
          busy={close.isPending || reopen.isPending}
          error={closeError}
          actionRef={closeButtonRef}
        />

        {v2 && closeArming && !isClosed ? (
          <div
            data-testid="close-confirm"
            className="rounded-card border border-neutral-border bg-neutral-surface-raised p-4"
          >
            <label htmlFor={closeConfirmId} className="block text-[13px] text-neutral-text-primary">
              Type <span className="tppm-mono font-semibold">{confirmTarget || '…'}</span> to close
              this program. Its members, settings, and ceremonies become read-only; member projects
              stay active.
            </label>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <input
                id={closeConfirmId}
                ref={closeInputRef}
                type="text"
                value={closeConfirmText}
                onChange={(e) => setCloseConfirmText(e.target.value)}
                autoComplete="off"
                disabled={!confirmTarget}
                className={`h-9 w-full max-w-[420px] rounded-control border border-neutral-border bg-neutral-surface px-2.5 text-[13px] [@media(pointer:coarse)]:h-11 max-md:h-11 ${FOCUS_RING}`}
              />
              <Button
                variant="danger"
                disabled={!closeConfirmed || close.isPending}
                onClick={() => {
                  disarmClose();
                  if (programId) close.mutate(programId);
                }}
                className={`${PAGE_BUTTON} max-md:w-full`}
              >
                Close program
              </Button>
              <Button
                variant="ghost"
                onClick={disarmClose}
                className={`${PAGE_BUTTON} max-md:w-full`}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        <LifecycleCard
          title="Transfer sponsorship"
          tone="warning"
          description="Hand the Program Admin role to another member and optionally reassign the program lead. You step down to Program Manager."
          actionLabel="Transfer sponsorship…"
          notes={[
            'The new Program Admin must already be a program member.',
            'You step down to Program Manager when the transfer completes.',
          ]}
          onClick={() => setTransferOpen(true)}
          busy={transfer.isPending}
          error={transferError}
        />

        <LifecycleCard
          title="Split into sub-programs"
          tone="neutral"
          description="Divide this program into two or more independent programs. Projects are redistributed by phase or by project list."
          actionLabel="Split program…"
          notes={[
            'Original program is closed (read-only) after split.',
            'All project links, dependencies, and baselines are preserved.',
          ]}
          onClick={() => setSplitOpen(true)}
          busy={split.isPending}
          error={splitError}
        />

        {/* Delete — critical zone */}
        <DeleteProgramCard
          usesCode={Boolean(program?.code)}
          confirmTarget={confirmTarget}
          confirmText={confirmText}
          onConfirmTextChange={setConfirmText}
          confirmed={confirmed}
          busy={remove.isPending}
          onDelete={onDelete}
          deleteError={deleteError}
        />
      </div>

      {/* One vocabulary per concept (#3513). "Sponsorship" is the action's
          established name (endpoint, WS event, docs), so the first sentence binds it
          to the role it actually moves and every later mention uses the server's
          program-scoped role labels (`_PROGRAM_ROLE_LABELS`: ordinal 300 → "Program
          Manager", 400 → "Program Admin") rather than the raw `Role` enum keys, which
          are project-scoped and which the user never sees. "Program lead" names the
          display FK, which grants nothing — it must not share a phrase with the
          ordinal-300 tier. */}
      {transferOpen && programId ? (
        <TransferOwnershipDialog
          scope="program"
          scopeId={programId}
          title="Transfer sponsorship"
          description="Sponsorship is the Program Admin role: the selected member becomes Program Admin and you step down to Program Manager."
          ownerPickerLabel="new Program Admin"
          leadPickerLabel="new program lead"
          error={transferError}
          busy={transfer.isPending}
          onCancel={() => setTransferOpen(false)}
          onConfirm={({ newOwnerId, newLeadId }) => {
            transfer.mutate(
              {
                programId,
                new_owner_user_id: newOwnerId,
                new_lead_user_id: newLeadId,
              },
              { onSuccess: () => setTransferOpen(false) },
            );
          }}
        />
      ) : null}

      {splitOpen && programId ? (
        <SplitProgramDialog
          programId={programId}
          programName={program?.name ?? 'program'}
          error={splitError}
          busy={split.isPending}
          onCancel={() => setSplitOpen(false)}
          onConfirm={(splits) => {
            split.mutate(
              { programId, splits },
              {
                onSuccess: (result) => {
                  setSplitOpen(false);
                  // The parent program is now a closed read-only shell — land the
                  // user on the first new sub-program (their work moved there), or
                  // home if the split produced none (all-empty edge case).
                  const firstSub = result.sub_programs[0];
                  void navigate(firstSub ? `/programs/${firstSub.id}` : '/', { replace: true });
                },
              },
            );
          }}
        />
      ) : null}
    </div>
  );
}
