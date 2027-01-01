/**
 * AttachmentSection — task drawer section showing pinned + uploaded
 * attachments (ADR-0075 §A.1, #310).
 *
 * Phase 1 scope: list/download/delete. Upload UI (drop-zone, file picker,
 * link-pin modal) lands in phase 2 alongside the offline IndexedDB queue.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import {
  BanIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FolderIcon,
  PaperclipIcon,
  PinIcon,
} from '@/components/Icons';
import type { DrawerSectionProps } from '@/lib/widget-registry';
import { canEditTask } from '@/lib/roles';
import { useProject } from '@/hooks/useProject';
import {
  useCreateAttachment,
  useDeleteAttachment,
  useSignedDownloadUrl,
  useTaskAttachments,
} from '@/hooks/useTaskAttachments';
import { formatRelative } from '@/lib/formatRelative';
import { safeExternalHref } from '@/lib/safeExternalHref';
import type { TaskAttachment } from '@/types';
import { useDemoMode } from '@/hooks/useDemoMode';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { DEMO_DISABLED_NOTE } from '@/lib/demoReadOnly';
import { extractFormLevelMessage } from '@/lib/apiError';
import { AttachmentDropZone, validateFileForUpload } from './AttachmentDropZone';
import { LinkInputModal } from './LinkInputModal';

/** Human-readable file size string (KB / MB) from a byte count. */
function formatBytes(bytes: number | null): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * File icon based on MIME. Local files use the house SVG file-type set (#1739);
 * external/pinned links use a house kind-mark from `externalLinkIcon` (#1748).
 */
function fileIcon(mime: string, isExternal: boolean, externalUrl: string | null): ReactNode {
  if (isExternal) return externalLinkIcon(externalUrl);
  const cls = 'h-4 w-4 text-neutral-text-secondary';
  if (mime.startsWith('image/')) return <FileImageIcon className={cls} aria-hidden="true" />;
  if (mime === 'application/pdf') return <FileTextIcon className={cls} aria-hidden="true" />;
  if (mime.includes('spreadsheet') || mime === 'text/csv')
    return <FileSpreadsheetIcon className={cls} aria-hidden="true" />;
  if (mime.includes('wordprocessing')) return <FileTextIcon className={cls} aria-hidden="true" />;
  return <PaperclipIcon className={cls} aria-hidden="true" />;
}

/** Cloud file-storage hosts that render the folder kind-mark rather than the
 *  generic external-link mark (#1748). A stored file/folder (Drive, SharePoint /
 *  OneDrive, Dropbox, Box) reads as a folder; every other host is a plain web
 *  link. Matched by `hostMatches` (exact label, never a raw substring). */
const FILE_HOST_TOKENS = [
  'drive.google.com',
  'docs.google.com',
  'sharepoint',
  'onedrive',
  'office.com',
  'dropbox',
  'box.com',
];

/**
 * True when `host` is `token`, a subdomain of it, or carries `token` as a
 * dot-delimited label — so a brand label matches both the SaaS host
 * (`github.com`) and a self-hosted one (`jira.corp.example`). Matching parsed
 * host labels by equality (never a raw `host.includes(token)` substring, which
 * a look-alike like `github.evil.example` would satisfy) keeps the glyph
 * honest; the check is decorative, but exact-label matching is simply correct.
 */
function hostMatches(host: string, token: string): boolean {
  return host === token || host.endsWith(`.${token}`) || host.split('.').includes(token);
}

/**
 * House kind-mark for a pinned external URL (#1748). Cloud file-storage hosts
 * render a folder mark; every other link renders the neutral external-link mark.
 * Never a third-party brand logo — the full hostname is rendered next to the
 * title on the `meta` line, so the glyph is decorative (`aria-hidden`) and a
 * house kind-mark carries the WCAG fallback without the trademark/asset cost of
 * shipping recognizable brand logos.
 */
function externalLinkIcon(externalUrl: string | null): ReactNode {
  let isFile = false;
  if (externalUrl) {
    try {
      const host = new URL(externalUrl).host.toLowerCase();
      isFile = FILE_HOST_TOKENS.some((token) => hostMatches(host, token));
    } catch {
      isFile = false;
    }
  }
  const Glyph = isFile ? FolderIcon : ExternalLinkIcon;
  return (
    <Glyph
      className="h-4 w-4 text-neutral-text-secondary"
      aria-hidden="true"
      data-testid={isFile ? 'provider-glyph-file' : 'provider-glyph-link'}
    />
  );
}

/**
 * Host string for a pinned external URL's meta line. A malformed `external_url`
 * would otherwise throw in `new URL(...)` and crash the whole row render
 * (#898), so unparseable values fall back to a neutral label.
 */
function externalHost(externalUrl: string | null): string {
  if (!externalUrl) return 'external link';
  try {
    return new URL(externalUrl).host;
  } catch {
    return 'external link';
  }
}

interface AttachmentRowProps {
  attachment: TaskAttachment;
  projectId: string;
  taskId: string;
  canEdit: boolean;
}

function AttachmentRow({ attachment, projectId, taskId, canEdit }: AttachmentRowProps) {
  const signedUrl = useSignedDownloadUrl();
  const deleteAttachment = useDeleteAttachment();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // The Delete -> Confirm/Cancel swap unmounts the focused button, which would
  // drop focus to <body> (WCAG 2.4.3). Seat focus on Cancel — the non-destructive
  // choice first (rule 245) — and hand it back to Delete when the swap reverses.
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const restoreDeleteFocus = useRef(false);
  useEffect(() => {
    if (confirmingDelete) {
      cancelButtonRef.current?.focus();
    } else if (restoreDeleteFocus.current) {
      restoreDeleteFocus.current = false;
      deleteButtonRef.current?.focus();
    }
  }, [confirmingDelete]);

  const isExternal = !!attachment.external_url;
  const displayName = isExternal
    ? attachment.external_title || attachment.external_url
    : attachment.file_name;
  const meta = isExternal
    ? externalHost(attachment.external_url)
    : formatBytes(attachment.file_size);
  const uploader = attachment.uploaded_by?.display_name ?? 'Unknown';
  const ts = formatRelative(new Date(attachment.created_at));

  function handleDownload() {
    if (isExternal) {
      // Only open a safe http(s) URL — a stored javascript:/data: URL must
      // never reach window.open (#898). Malformed/unsafe URLs are inert.
      const safeUrl = safeExternalHref(attachment.external_url ?? '');
      if (safeUrl) {
        window.open(safeUrl, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    // Fire-and-forget — onSuccess opens the signed URL; onError surfaces via
    // mutation state. The outer handler is sync to satisfy the click-handler
    // void-return contract.
    signedUrl.mutate(
      { projectId, taskId, attachmentId: attachment.id },
      {
        onSuccess: ({ url }) => {
          window.open(url, '_blank', 'noopener,noreferrer');
        },
      },
    );
  }

  function handleDelete() {
    deleteAttachment.mutate(
      { projectId, taskId, attachmentId: attachment.id },
      {
        onSettled: () => setConfirmingDelete(false),
      },
    );
  }

  return (
    <li
      className="flex flex-col gap-1 p-3 rounded-card border border-neutral-border bg-neutral-surface-raised"
      aria-label={`Attachment: ${displayName}`}
    >
      <div className="flex items-start gap-2 min-w-0">
        <span className="flex-shrink-0" aria-hidden="true">
          {fileIcon(attachment.file_mime, isExternal, attachment.external_url)}
        </span>
        <div className="flex flex-col min-w-0 flex-1">
          <span className="text-sm font-medium text-neutral-text-primary truncate">
            {attachment.is_pinned && (
              // No `title` (#2454, rule 287) — it restated the aria-label
              // verbatim, which already covers this decorative, non-interactive
              // glyph for assistive tech.
              <span role="img" aria-label="Pinned" className="mr-1 inline-flex align-[-0.125em]">
                <PinIcon className="h-3 w-3" aria-hidden="true" />
              </span>
            )}
            {displayName}
          </span>
          <span className="text-xs text-neutral-text-secondary tppm-mono">
            {meta && <>{meta} · </>}
            {uploader} · {ts}
          </span>
        </div>
      </div>
      {/* a11y rule 214: these standalone action buttons use focus: not
          focus-visible: so a pointer click paints a ring in Firefox/desktop
          Safari, which don't match :focus-visible on click (WCAG 2.4.7). */}
      <div className="flex items-center gap-1 mt-1">
        <button
          type="button"
          onClick={handleDownload}
          disabled={signedUrl.isPending}
          // not a placeholder (rule 122 scope): disabled while the request is pending
          className="text-xs border border-neutral-border rounded-control px-2 min-h-11 md:min-h-7 font-medium
            text-neutral-text-primary hover:bg-neutral-surface
            focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
            focus:outline-none disabled:opacity-50"
          aria-label={isExternal ? `Open ${displayName}` : `Download ${displayName}`}
        >
          {isExternal ? (
            <>
              <ExternalLinkIcon
                aria-hidden="true"
                className="mr-1 inline-block h-3 w-3 align-[-0.125em]"
              />
              Open
            </>
          ) : (
            <>
              <DownloadIcon
                aria-hidden="true"
                className="mr-1 inline-block h-3 w-3 align-[-0.125em]"
              />
              Download
            </>
          )}
        </button>
        {canEdit &&
          (!confirmingDelete ? (
            <button
              ref={deleteButtonRef}
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="text-xs text-neutral-text-secondary hover:text-semantic-critical
              rounded-control px-2 min-h-11 md:min-h-7
              focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
              focus:outline-none"
              aria-label={`Delete ${displayName}`}
            >
              Delete
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleteAttachment.isPending}
                // not a placeholder (rule 122 scope): disabled while the request is pending
                className="text-xs bg-semantic-critical text-semantic-on-critical rounded-control px-2 min-h-11 md:min-h-7 font-medium
                hover:opacity-90 disabled:opacity-50
                focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
                focus:outline-none"
                aria-label={`Confirm delete ${displayName}`}
              >
                {deleteAttachment.isPending ? 'Deleting…' : 'Confirm'}
              </button>
              <button
                ref={cancelButtonRef}
                type="button"
                onClick={() => {
                  restoreDeleteFocus.current = true;
                  setConfirmingDelete(false);
                }}
                className="text-xs text-neutral-text-secondary rounded-control px-2 min-h-11 md:min-h-7
                hover:bg-neutral-surface
                focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
                focus:outline-none"
              >
                Cancel
              </button>
            </>
          ))}
        {canEdit && deleteAttachment.isError && (
          <span className="text-xs text-semantic-critical ml-1" role="alert">
            Delete failed
          </span>
        )}
        {/* #573: the signed-url action 501s when the storage backend can't
            actually sign a URL (e.g. FileSystemStorage in dev / a local-disk
            self-hosted deploy) — surface that instead of a silently-inert
            button, matching the delete-failed pattern above. */}
        {signedUrl.isError && (
          <span className="text-xs text-semantic-critical ml-1" role="alert">
            Download failed
          </span>
        )}
      </div>
    </li>
  );
}

export function AttachmentSection({
  taskId,
  projectId,
  userRole,
  canEdit: canEditCap,
}: DrawerSectionProps) {
  const { attachments, isLoading, error } = useTaskAttachments(projectId, taskId);
  // 1046 / ADR-0133: Viewers can list/download but not upload, pin, or delete.
  // Prefer the server-derived per-task verdict; fall back to the client role rule
  // only when it is absent (and it returns false while the role loads, so the
  // controls never flash).
  const canEdit = canEditCap ?? canEditTask(userRole);

  // Resolved attachment policy for this project (ADR-0153, issue 976). When uploads
  // are disabled we keep listing/downloading existing files but replace the
  // add-controls with one muted note. The allow-list drives client-side type
  // validation so the client mirrors the server policy instead of a static Set.
  // Default to enabled / empty allow-list while the project loads — the server
  // is authoritative either way, so a brief permissive flash never lets a
  // disallowed upload through (it 400s server-side).
  const { data: project } = useProject(projectId);
  const attachmentsEnabled = project?.effective_attachments_enabled ?? true;
  const allowedMimes = useMemo(
    () => project?.effective_allowed_attachment_types ?? [],
    [project?.effective_allowed_attachment_types],
  );
  const createAttachment = useCreateAttachment();
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Offline guard — blocks drop zone + upload buttons + pin link button while
  // the browser reports no connectivity. Uses the shared
  // connectivity hook. IndexedDB write queue is deferred
  // to #311 phase 2c; for now we surface a clear blocked state instead of
  // letting a 100 MB multipart sit pending for 30s before failing.
  const isOnline = useOnlineStatus();
  // ADR-1197 D3 — the read-only demo refuses the upload POST, so the add-controls are
  // disabled up front rather than after a visitor has picked a file. Folded into the
  // existing predicate so the drop zone, "+ Attach file" and "+ Pin link" all inherit
  // it from one place; the `title` below names the reason, which `!isOnline` already
  // explains for itself elsewhere.
  const { isDemoReadOnly } = useDemoMode();
  const uploadBlocked = !isOnline || createAttachment.isPending || isDemoReadOnly;
  const demoDisabledTitle = isDemoReadOnly ? DEMO_DISABLED_NOTE : undefined;
  const demoNoteId = useId();

  // Pinned float to top — server returns pinned-first by default but a stale
  // optimistic mutation could shuffle order, so sort defensively.
  const sorted = useMemo(
    () =>
      [...attachments].sort((a, b) => {
        if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      }),
    [attachments],
  );

  function uploadFile(file: File) {
    const err = validateFileForUpload(file, allowedMimes);
    if (err) {
      setUploadError(err);
      return;
    }
    setUploadError(null);
    createAttachment.mutate(
      { projectId, taskId, file },
      {
        onError: (err) => {
          // The server says why it refused a file (type, size, unreadable image).
          setUploadError(extractFormLevelMessage(err) ?? (err.message || 'Upload failed.'));
        },
      },
    );
  }

  function handleFilePickerChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    for (const file of files) uploadFile(file);
    // Allow re-picking the same file (input.value carries last selection).
    e.target.value = '';
  }

  function handleLinkSubmit(url: string, title: string) {
    setUploadError(null);
    createAttachment.mutate(
      { projectId, taskId, externalUrl: url, externalTitle: title },
      {
        onSuccess: () => setLinkModalOpen(false),
        onError: (err) => setUploadError(err.message || 'Pin link failed.'),
      },
    );
  }

  // Add-controls require edit rights AND the project's resolved policy allowing
  // uploads (ADR-0153, issue 976). When uploads are off, existing files still
  // list/download — only the add affordances are replaced with a muted note.
  const showAddControls = !isLoading && !error && canEdit && attachmentsEnabled;
  // Show the "disabled" note only to users who would otherwise see the controls
  // (canEdit) — a Viewer never had add-controls, so the note would be noise.
  const showDisabledNote = !isLoading && !error && canEdit && !attachmentsEnabled;

  return (
    <div className="flex flex-col gap-2">
      {/* Drop zone: always-visible when grid is empty (teach the affordance);
          hover-to-show otherwise (keeps the section quiet). */}
      {showAddControls && (
        <AttachmentDropZone
          alwaysVisible={sorted.length === 0}
          disabled={uploadBlocked}
          onFile={uploadFile}
          onError={setUploadError}
          allowedMimes={allowedMimes}
        />
      )}

      {isLoading && (
        <div
          role="status"
          className="flex flex-col gap-2"
          aria-busy="true"
          aria-label="Loading attachments"
        >
          {[0, 1].map((i) => (
            <div
              key={i}
              className="h-16 rounded-card border border-neutral-border motion-safe:animate-pulse bg-neutral-surface-raised"
            />
          ))}
        </div>
      )}

      {error && (
        <p className="text-sm text-semantic-critical" role="alert">
          Couldn&apos;t load attachments.
        </p>
      )}

      {!isLoading && !error && sorted.length > 0 && (
        <ul
          aria-label={`Attachments — ${sorted.length} total`}
          className="grid grid-cols-1 md:grid-cols-2 gap-2 list-none"
        >
          {sorted.map((a) => (
            <AttachmentRow
              key={a.id}
              attachment={a}
              projectId={projectId}
              taskId={taskId}
              // Withdrawn in the read-only demo, like every other mutating control
              // on this surface: a live Delete that 403s into a red "Couldn't
              // delete." beside a drop zone politely explaining the mode is the
              // half-gated state that reads as a broken product (web rule 430).
              canEdit={canEdit && !isDemoReadOnly}
            />
          ))}
        </ul>
      )}

      {showDisabledNote && (
        <p role="note" className="text-xs text-neutral-text-secondary mt-1">
          <BanIcon className="inline-block h-3 w-3 align-[-0.125em] mr-1" aria-hidden="true" /> File
          attachments are disabled for this project.
        </p>
      )}

      {showAddControls && (
        <div className="mt-1">
          <input
            ref={fileInputRef}
            type="file"
            className="sr-only"
            onChange={handleFilePickerChange}
            aria-hidden="true"
            tabIndex={-1}
          />
          {/* Buttons live in their own non-shrinking row; status/error messages
              stack below so a long validation message can never squeeze the
              buttons and wrap their labels (e.g. "+ Attach\nfile"). */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploadBlocked}
              title={demoDisabledTitle}
              aria-describedby={isDemoReadOnly ? demoNoteId : undefined}
              // not a placeholder (rule 122 scope): disabled offline, in the demo (permission) or while uploading (pending)
              className="text-xs border border-neutral-border rounded-control px-3 min-h-11 md:min-h-7 font-medium
                shrink-0 whitespace-nowrap
                text-neutral-text-primary hover:bg-neutral-surface
                focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none
                disabled:opacity-50"
            >
              + Attach file
            </button>
            <button
              type="button"
              onClick={() => setLinkModalOpen(true)}
              disabled={uploadBlocked}
              title={demoDisabledTitle}
              aria-describedby={isDemoReadOnly ? demoNoteId : undefined}
              // not a placeholder (rule 122 scope): disabled offline, in the demo (permission) or while uploading (pending)
              className="text-xs border border-neutral-border rounded-control px-3 min-h-11 md:min-h-7 font-medium
                shrink-0 whitespace-nowrap
                text-neutral-text-primary hover:bg-neutral-surface
                focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none
                disabled:opacity-50"
            >
              + Pin link
            </button>
          </div>
          {/* A VISIBLE sibling, not just the `title` above: a `title` on a `disabled`
              button reaches nobody — Tab skips it, Firefox and Safari suppress the
              tooltip on a disabled element, and touch has no equivalent. */}
          {isDemoReadOnly && (
            <p id={demoNoteId} className="text-xs text-neutral-text-secondary mt-1.5">
              {DEMO_DISABLED_NOTE}
            </p>
          )}
          {(createAttachment.isPending || !isOnline || uploadError) && (
            <div className="flex flex-col gap-1 mt-1.5">
              {createAttachment.isPending && (
                <span className="text-xs text-neutral-text-secondary" aria-live="polite">
                  Uploading…
                </span>
              )}
              {!isOnline && (
                <span className="text-xs text-neutral-text-secondary" role="status">
                  You&apos;re offline — attachments resume when you reconnect.
                </span>
              )}
              {uploadError && (
                <span className="text-xs text-semantic-critical" role="alert">
                  {uploadError}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <LinkInputModal
        open={linkModalOpen}
        onClose={() => setLinkModalOpen(false)}
        onSubmit={handleLinkSubmit}
        submitting={createAttachment.isPending}
      />
    </div>
  );
}
