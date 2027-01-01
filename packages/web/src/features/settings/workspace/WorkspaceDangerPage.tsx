import { useEffect, useId, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useAuthStore } from '@/stores/authStore';
import { useFeatureFlag } from '@/lib/featureFlags';
import { useIsWorkspaceOwner, WORKSPACE_OWNER_ROLE } from '@/hooks/useIsWorkspaceOwner';
import { SettingsPageTitle, LearnMoreLink } from '../SettingsShell';
import { useWorkspaceSettings } from '../hooks/useWorkspaceSettings';
import { useWorkspaceMembers } from '../hooks/useWorkspaceMembers';
import {
  downloadWorkspaceExport,
  useDeleteWorkspace,
  useStartWorkspaceExport,
  useTransferWorkspaceOwnership,
  useWorkspaceExportJob,
} from '../hooks/useWorkspaceLifecycle';

interface InlineToast {
  message: string;
  variant: 'error' | 'success';
}

function errorMessage(err: unknown, fallback: string): string {
  // axios errors carry the API `detail` at response.data.detail.
  const detail = (err as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
  if (typeof detail === 'string') return detail;
  return err instanceof Error ? err.message : fallback;
}

const OWNER_REQUIRED_TEXT = 'Requires the workspace Owner role.';

/**
 * Visible note shown under a control this page has disabled for a non-Owner
 * (#4210) — not just a hover title, since a disabled control's `title`
 * tooltip is easy to miss and gives no signal to a screen reader.
 */
function OwnerRequiredNote() {
  return (
    <p className="mt-2 text-[11px] text-neutral-text-secondary" role="note">
      {OWNER_REQUIRED_TEXT}
    </p>
  );
}

/**
 * The export card's single action, which swaps once an archive exists.
 *
 * One control, not two side by side: "Export all data" and "Download archive"
 * are the same slot at different stages, and showing both would invite a second
 * export run over a ready archive.
 */
function ExportActionButton({
  ready,
  downloading,
  exportBusy,
  ownerBlocked,
  onDownload,
  onStartExport,
}: {
  ready: boolean;
  downloading: boolean;
  exportBusy: boolean;
  /** True for a positively-resolved non-Owner (#4210) — see the module docstring. */
  ownerBlocked: boolean;
  onDownload: () => void | Promise<void>;
  onStartExport: () => void;
}) {
  const ownerTitle = ownerBlocked ? OWNER_REQUIRED_TEXT : undefined;
  if (ready) {
    return (
      <button
        type="button"
        onClick={() => void onDownload()}
        disabled={downloading || ownerBlocked}
        title={ownerTitle}
        // not a placeholder (rule 122 scope): disabled while pending or when the caller is not the owner
        className="shrink-0 px-3 py-1.5 rounded-control border border-brand-primary text-[13px] font-medium text-brand-primary hover:bg-brand-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:opacity-60"
      >
        {downloading ? 'Downloading…' : 'Download archive'}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onStartExport}
      disabled={exportBusy || ownerBlocked}
      title={ownerTitle}
      className="shrink-0 px-3 py-1.5 rounded-control border border-neutral-border text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary"
    >
      {exportBusy ? 'Building export…' : 'Export all data'}
    </button>
  );
}

/** Status line under the export controls. '' while no export has ever run. */
function exportStatusMessage(exportStatus: string | undefined): string {
  switch (exportStatus) {
    case 'pending':
    case 'running':
      return 'Queued — this can take a while for a large workspace.';
    case 'success':
      return 'Ready to download.';
    case 'failed':
      return 'Last export failed — try again.';
    default:
      return '';
  }
}

/**
 * Transient confirmation for a danger-zone action.
 *
 * An error is announced assertively and role="alert" — on this page a failed
 * action is something the user must not miss, unlike a success they asked for.
 */
function DangerToast({ toast }: { toast: InlineToast }) {
  const isError = toast.variant === 'error';
  return (
    <div
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      className={[
        'fixed bottom-[max(1.5rem,calc(var(--offline-banner-top,0px)+8px))] right-6 z-50 px-4 py-2.5 rounded-card border border-neutral-border text-[13px] font-medium',
        isError
          ? 'bg-semantic-critical text-semantic-on-critical'
          : 'bg-neutral-text-primary text-white dark:text-navy-900',
      ].join(' ')}
    >
      {toast.message}
    </div>
  );
}

/**
 * Workspace > Archive / Delete danger zone — transfer / export / delete (#641).
 *
 * Role gate (#4210). Export, Transfer ownership, and Delete are Owner-only
 * server-side (`IsWorkspaceOwner`, and the inline `request_is_workspace_owner()`
 * check on workspace delete) — one band above the Admin threshold
 * `RequireWorkspaceAdmin` enforces on the route this page sits inside. Before
 * this gate, a plain Admin (role 300) saw all three controls enabled and every
 * click 403'd — the same "enabled-but-403 shell of controls" defect #2012/#3330
 * fixed at the route level, recurring one role band down. This page fails
 * **closed** on its own, mirroring `WorkspaceMethodologyPage` (#3314): only a
 * positively-resolved `useIsWorkspaceOwner() === true` enables the controls;
 * loading, an error, or a payload missing `workspace_role` all render disabled
 * rather than armed. The server remains authoritative regardless — this is UI
 * integrity, not the security boundary.
 */
export function WorkspaceDangerPage() {
  const navigate = useNavigate();
  const clearTokens = useAuthStore((s) => s.clearTokens);

  const { data: workspace } = useWorkspaceSettings();
  const { members } = useWorkspaceMembers();

  // Fail closed (#4210): only a positively-resolved Owner may act. Loading, an
  // error, or a payload without `workspace_role` all render the three controls
  // disabled rather than armed — see the module docstring.
  const isOwner = useIsWorkspaceOwner() === true;
  const ownerBlocked = !isOwner;

  // Confirm phrase is the workspace name (always populated; subdomain may be
  // blank). The DELETE endpoint matches the X-Confirm-Workspace header to it.
  const confirmTarget = (workspace?.name ?? '').trim();

  const [toast, setToast] = useState<InlineToast | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  // --- Transfer ownership -------------------------------------------------
  const transfer = useTransferWorkspaceOwnership();
  const [newOwnerId, setNewOwnerId] = useState('');
  // Candidates: active members who are not already an owner.
  const transferCandidates = useMemo(
    () => members.filter((m) => m.status === 'active' && m.roleValue < WORKSPACE_OWNER_ROLE),
    [members],
  );

  const onTransfer = () => {
    if (!newOwnerId) return;
    transfer.mutate(Number(newOwnerId), {
      onSuccess: () => {
        setNewOwnerId('');
        setToast({
          message: 'Workspace ownership transferred. You are now an Admin.',
          variant: 'success',
        });
      },
      onError: (err) =>
        setToast({
          message: errorMessage(err, 'Could not transfer ownership.'),
          variant: 'error',
        }),
    });
  };

  // --- Export -------------------------------------------------------------
  const startExport = useStartWorkspaceExport();
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const { data: exportJob } = useWorkspaceExportJob(activeJobId);
  const [downloading, setDownloading] = useState(false);

  const onStartExport = () => {
    startExport.mutate(undefined, {
      onSuccess: (job) => {
        setActiveJobId(job.id);
        setToast({
          message: "Export queued — we'll email you a download link when it's ready.",
          variant: 'success',
        });
      },
      onError: (err) =>
        setToast({ message: errorMessage(err, 'Could not start the export.'), variant: 'error' }),
    });
  };

  const onDownload = async () => {
    if (!exportJob) return;
    setDownloading(true);
    try {
      await downloadWorkspaceExport(exportJob);
    } catch (err) {
      setToast({
        message: errorMessage(err, 'Download failed — the link may have expired.'),
        variant: 'error',
      });
    } finally {
      setDownloading(false);
    }
  };

  const exportStatus = exportJob?.status;
  const exportBusy =
    startExport.isPending || exportStatus === 'pending' || exportStatus === 'running';

  // --- Delete -------------------------------------------------------------
  const remove = useDeleteWorkspace();
  const [confirmText, setConfirmText] = useState('');
  const confirmed = confirmTarget !== '' && confirmText === confirmTarget;
  // Shell v2: the confirmation names what the delete takes with it, in the same shape as
  // the program close confirmation, with a 44px input and a full-width button on phone.
  const v2 = useFeatureFlag('shell_v2');
  const confirmId = useId();
  const deleteError = remove.error ? errorMessage(remove.error, 'Delete failed.') : null;

  const onDelete = () => {
    remove.mutate(confirmTarget, {
      onSuccess: () => {
        // The workspace (and the session's data) is gone — drop tokens and
        // bounce to login, where a fresh default workspace materializes.
        clearTokens();
        void navigate('/login', { replace: true });
      },
    });
  };

  return (
    <div>
      <SettingsPageTitle
        title="Archive / Delete"
        subtitle="Irreversible workspace-wide actions. Each requires explicit confirmation."
      />

      <div className="px-6 pb-8 max-w-[720px] space-y-4">
        {/* Export ----------------------------------------------------------- */}
        <div data-settings-field="Export all data" className="rounded-card border border-neutral-border bg-neutral-surface-raised p-4">
          <h2 className="text-[14px] font-semibold text-neutral-text-primary">Export all data</h2>
          <p className="text-[13px] text-neutral-text-secondary mt-1 leading-snug">
            Download a full archive (JSON + attachments) of all workspace data: members, groups,
            programs, projects, tasks, baselines, and history. We email a download link when it is
            ready; the link expires after a few days.
          </p>
          <LearnMoreLink href="administration/data-export" label="Learn more" />
          <LearnMoreLink
            href="administration/backup-restore"
            label="Backup and restore runbook"
            className="mt-1"
          />
          <div
            className={`mt-3 flex items-center gap-3 ${v2 ? 'max-md:flex-col max-md:items-stretch' : ''}`}
          >
            <ExportActionButton
              ready={exportStatus === 'success' && exportJob != null}
              downloading={downloading}
              exportBusy={exportBusy}
              ownerBlocked={ownerBlocked}
              onDownload={onDownload}
              onStartExport={onStartExport}
            />
            <p className="text-[12px] text-neutral-text-secondary" role="status" aria-live="polite">
              {exportStatusMessage(exportStatus)}
            </p>
          </div>
          {ownerBlocked ? <OwnerRequiredNote /> : null}
        </div>

        {/* Transfer ownership ---------------------------------------------- */}
        <div data-settings-field="Transfer ownership" className="rounded-card border border-neutral-border bg-neutral-surface-raised p-4">
          <h2 className="text-[14px] font-semibold text-neutral-text-primary">
            Transfer ownership
          </h2>
          <p className="text-[13px] text-neutral-text-secondary mt-1 leading-snug">
            Transfer workspace ownership to another active member. You will be demoted to Admin
            after the transfer.
          </p>
          <LearnMoreLink href="administration/rbac" label="Learn more" />
          <div
            className={`mt-3 flex items-center gap-2 ${v2 ? 'max-md:flex-col max-md:items-stretch' : ''}`}
          >
            <label htmlFor="new-owner" className="sr-only">
              New owner
            </label>
            <select
              id="new-owner"
              value={newOwnerId}
              onChange={(e) => setNewOwnerId(e.target.value)}
              disabled={transfer.isPending || transferCandidates.length === 0 || ownerBlocked}
              // not a placeholder (rule 122 scope): disabled while pending or when the caller is not the owner
              className="h-8 px-2 rounded-control border border-neutral-border bg-neutral-surface-raised text-[13px] text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-60"
            >
              <option value="">
                {transferCandidates.length === 0 ? 'No eligible members' : 'Select a member…'}
              </option>
              {transferCandidates.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} — {m.role}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={onTransfer}
              disabled={!newOwnerId || transfer.isPending || ownerBlocked}
              title={ownerBlocked ? OWNER_REQUIRED_TEXT : undefined}
              className="shrink-0 px-3 py-1.5 rounded-control border border-neutral-border text-[13px] font-medium text-neutral-text-primary hover:bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary"
            >
              {transfer.isPending ? 'Transferring…' : 'Transfer ownership…'}
            </button>
          </div>
          {ownerBlocked ? <OwnerRequiredNote /> : null}
        </div>

        {/* Delete — critical zone ------------------------------------------ */}
        <div data-settings-field="Delete workspace — permanent" className="rounded-card border border-semantic-critical bg-semantic-critical-bg p-4">
          <h2 className="text-[14px] font-bold text-semantic-critical">
            Delete workspace — permanent
          </h2>
          <p className="text-[13px] text-neutral-text-secondary mt-1 mb-3 leading-snug">
            Permanently deletes this workspace and{' '}
            <strong className="text-neutral-text-primary">all</strong> of its data — every program,
            project, task, baseline, group, and member. This cannot be undone. All members lose
            access immediately.
          </p>
          <div className="mb-3">
            <LearnMoreLink href="administration/workspace-settings" label="Learn more" />
          </div>
          {v2 ? (
            <div className="rounded-card border border-neutral-border bg-neutral-surface px-3 py-2.5 mb-3">
              <label htmlFor={confirmId} className="block text-[13px] text-neutral-text-primary">
                Type <span className="tppm-mono font-semibold">{confirmTarget || '…'}</span> to
                delete this workspace. Every program, project, task, baseline, group, and member in
                it is deleted, and all members lose access immediately.
              </label>
              <input
                id={confirmId}
                type="text"
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
                autoComplete="off"
                disabled={!confirmTarget || ownerBlocked}
                className={[
                  'mt-2 h-9 w-full max-w-[420px] rounded-control border bg-neutral-surface-raised px-2.5 tppm-mono text-[13px] text-neutral-text-primary max-md:h-11 [@media(pointer:coarse)]:h-11',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical',
                  confirmText && !confirmed ? 'border-semantic-critical' : 'border-neutral-border',
                ].join(' ')}
              />
            </div>
          ) : (
            <div className="rounded-card border border-neutral-border bg-neutral-surface px-3 py-2.5 mb-3">
              <div className="text-[12px] text-neutral-text-secondary mb-2">
                To confirm, type the workspace name:
              </div>
              <div className="flex items-center gap-2">
                <code className="px-2 py-0.5 rounded-chip bg-neutral-surface-sunken border border-neutral-border tppm-mono text-[12px] text-neutral-text-primary">
                  {confirmTarget || '…'}
                </code>
                <input
                  type="text"
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                  placeholder={confirmTarget ? `Type ${confirmTarget} to confirm` : 'Loading…'}
                  aria-label="Confirm delete by typing the workspace name"
                  disabled={!confirmTarget || ownerBlocked}
                  className={[
                    'w-[260px] h-8 px-2.5 rounded-control border tppm-mono text-[12px] text-neutral-text-primary bg-neutral-surface-raised',
                    'placeholder:text-neutral-text-secondary',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical',
                    confirmText && !confirmed
                      ? 'border-semantic-critical'
                      : 'border-neutral-border',
                  ].join(' ')}
                />
              </div>
            </div>
          )}
          <button
            type="button"
            disabled={!confirmed || remove.isPending || ownerBlocked}
            title={ownerBlocked ? OWNER_REQUIRED_TEXT : undefined}
            onClick={onDelete}
            className={[
              'px-4 py-2 rounded-control text-[13px] font-semibold text-semantic-on-critical bg-semantic-critical transition-opacity',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical focus-visible:ring-offset-1',
              v2 ? 'max-md:min-h-[44px] max-md:w-full' : '',
              confirmed && !remove.isPending && !ownerBlocked
                ? 'opacity-100 hover:opacity-90'
                : 'opacity-40 cursor-not-allowed',
            ].join(' ')}
          >
            {remove.isPending ? 'Deleting…' : 'Delete workspace permanently'}
          </button>
          {deleteError ? (
            <p className="mt-2 text-[11px] text-semantic-critical" role="alert">
              {deleteError}
            </p>
          ) : null}
          {ownerBlocked ? <OwnerRequiredNote /> : null}
        </div>
      </div>

      {toast && <DangerToast toast={toast} />}
    </div>
  );
}
