/**
 * ExternalLinksSection — task drawer section for git-aware links (ADR-0049 §3, #637).
 *
 * Paste a GitLab/GitHub/any URL on a task; each link shows a cached status badge
 * (open / draft / merged / closed / unknown) with an explicit per-link refresh
 * (synchronous, ~5s — no background polling). When a git provider needs a PAT
 * the user hasn't connected, refresh returns 422 and the row offers a "Connect"
 * shortcut to /me/settings/connected-accounts instead of an error.
 *
 * Registered against `task_detail.section` (priority 450). The reserved
 * `task_detail.external_links` slot (ADR-0076) stays available for Enterprise
 * per-provider card extensions.
 */

import { useReportComposerDirty } from '../ComposerDirtyContext';
import { useState } from 'react';
import type { DrawerSectionProps } from '@/lib/widget-registry';
import { canEditTask } from '@/lib/roles';
import { detectProvider } from '@/lib/detectProvider';
import type { DetectedProvider } from '@/lib/detectProvider';
import { previewTypeIcon } from '@/lib/previewType';
import { safeExternalHref } from '@/lib/safeExternalHref';
import { formatRelative } from '@/lib/formatRelative';
import { CloseIcon, ExternalLinkIcon, LinkIcon, PencilIcon, WarningIcon } from '@/components/Icons';
import { Tooltip } from '@/components/Tooltip';
import {
  isFileProvider,
  LabelPills,
  providerIcon,
  StatusBadge,
  TypeChip,
} from '@/components/linkPresentation';
import {
  linkDisplayTitle,
  useCreateTaskLink,
  useDeleteTaskLink,
  useRefreshTaskLink,
  useUpdateTaskLink,
  useTaskLinks,
} from '@/hooks/useTaskLinks';
import type { TaskExternalLink } from '@/hooks/useTaskLinks';

/** Live "provider detected" hint for the add-link field (issues 637, 571).
 *  Plain text — the leading provider emoji was dropped (#1748); the provider name
 *  is already in the hint and the row renders a house kind-mark. */
function addHint(detected: DetectedProvider | null): string {
  switch (detected) {
    case 'github':
      return 'GitHub detected · refresh fetches live status';
    case 'gitlab':
      return 'GitLab detected · refresh fetches live status';
    case 'google_drive':
      return 'Google Drive detected · refresh loads a preview';
    case 'dropbox':
      return 'Dropbox detected · refresh loads a preview';
    case 'box':
      return 'Box detected · refresh loads a preview';
    case 'onedrive':
      return 'OneDrive detected · refresh loads a preview';
    case 'generic':
      return 'Saved as a generic link (no live status)';
    default:
      return '';
  }
}

/** Right-aligned slot: a type chip for previewed file links, a git status badge
 *  otherwise. A file link not yet refreshed (no `preview_type`) shows nothing —
 *  the "never refreshed" stamp + refresh button are the call to action. */
function LinkRightSlot({ link }: { link: TaskExternalLink }) {
  if (isFileProvider(link.provider)) {
    return link.preview_type ? <TypeChip type={link.preview_type} /> : null;
  }
  return <StatusBadge status={link.status} provider={link.provider} />;
}

/**
 * Cloud-file preview block (issue 571, ADR-0163): a thumbnail + description rendered
 * only once a file link has been unfurled. The thumbnail is decorative
 * (`alt=""`) — the link title and description carry the meaning — lazy-loaded,
 * and falls back to a preview-type glyph when the image is absent (private file,
 * no `og:image`) or fails to load (offline — the external image can't be fetched
 * with no network, but the card itself renders from the synced fields).
 */
function FilePreview({ link }: { link: TaskExternalLink }) {
  const [imgFailed, setImgFailed] = useState(false);
  // Nothing to show until a preview has been fetched.
  if (!link.description && !link.thumbnail_url) return null;
  const showImage = !!link.thumbnail_url && !imgFailed;
  const PreviewIcon = previewTypeIcon(link.preview_type || 'file');
  return (
    <div className="flex items-start gap-2">
      <div
        className="flex h-14 w-14 flex-shrink-0 items-center justify-center overflow-hidden
          rounded-card border border-neutral-border bg-neutral-surface-sunken"
      >
        {showImage ? (
          <img
            src={link.thumbnail_url}
            alt=""
            aria-hidden="true"
            loading="lazy"
            onError={() => setImgFailed(true)}
            className="h-full w-full object-cover"
          />
        ) : (
          <PreviewIcon className="h-6 w-6 text-neutral-text-secondary" aria-hidden="true" />
        )}
      </div>
      {link.description && (
        <p className="text-xs text-neutral-text-secondary line-clamp-2" title={link.description}>
          {link.description}
        </p>
      )}
    </div>
  );
}

/** Short ref for the meta line: `!42` (MR), `#42` (PR/issue), else the host. */
function shortRef(link: TaskExternalLink): string {
  try {
    const u = new URL(link.url);
    const m = u.pathname.match(/\/(?:merge_requests)\/(\d+)/);
    if (m) return `!${m[1]}`;
    const p = u.pathname.match(/\/(?:pull|issues)\/(\d+)/);
    if (p) return `#${p[1]}`;
    return u.host;
  } catch {
    return link.url;
  }
}

interface LabelChipInputProps {
  labels: string[];
  onChange: (labels: string[]) => void;
}

/**
 * Editable label chips (#970). Enter or comma commits the draft; Backspace on an
 * empty draft removes the last chip. De-dupes case-insensitively and caps at 12
 * — mirrors the server's `validate_labels` so the UI never offers what the API
 * would reject. The wrapper carries the focus ring (rule 157) since the inner
 * input's outline is suppressed.
 */
function LabelChipInput({ labels, onChange }: LabelChipInputProps) {
  const [draft, setDraft] = useState('');
  const atCap = labels.length >= 12;

  function commitDraft() {
    const label = draft.trim().slice(0, 40);
    setDraft('');
    if (!label || atCap) return;
    if (labels.some((l) => l.toLowerCase() === label.toLowerCase())) return;
    onChange([...labels, label]);
  }

  function removeAt(index: number) {
    onChange(labels.filter((_, i) => i !== index));
  }

  return (
    <div
      className="flex flex-wrap items-center gap-1 rounded-card border border-neutral-border
        bg-neutral-surface px-2 py-1
        focus-within:ring-2 focus-within:ring-brand-primary focus-within:ring-offset-1"
    >
      {labels.map((label, i) => (
        <span
          key={`${label}-${i}`}
          className="inline-flex items-center gap-1 rounded-chip bg-neutral-surface-sunken px-1.5 py-0.5
            text-xs text-neutral-text-secondary"
        >
          {label}
          <button
            type="button"
            onClick={() => removeAt(i)}
            aria-label={`Remove label ${label}`}
            className="rounded-control text-neutral-text-secondary hover:text-semantic-critical
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none"
          >
            ×
          </button>
        </span>
      ))}
      <input
        type="text"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            commitDraft();
          } else if (e.key === 'Backspace' && !draft && labels.length > 0) {
            removeAt(labels.length - 1);
          }
        }}
        onBlur={commitDraft}
        maxLength={40}
        placeholder={atCap ? 'Label limit reached' : labels.length ? 'Add another…' : 'Add labels…'}
        disabled={atCap}
        aria-label="Add a label"
        className="min-w-[6rem] flex-1 bg-transparent text-xs text-neutral-text-primary
          placeholder:text-neutral-text-secondary focus-visible:outline-none disabled:cursor-not-allowed"
      />
    </div>
  );
}

interface ExternalLinkRowProps {
  link: TaskExternalLink;
  projectId: string;
  taskId: string;
  canEdit: boolean;
}

function ExternalLinkRow({ link: storedLink, projectId, taskId, canEdit }: ExternalLinkRowProps) {
  const refresh = useRefreshTaskLink();
  const remove = useDeleteTaskLink();
  const update = useUpdateTaskLink();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [connectPrompt, setConnectPrompt] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  // A non-creator's refresh is not saved to the shared row (#4081): the response
  // carries the values fetched with *their* credential, shown only to them. It is
  // pinned to the row version it was fetched against, so any real change to the
  // row (server_version moves) drops it and the stored values win again.
  const [transient, setTransient] = useState<TaskExternalLink | null>(null);
  const link =
    transient && transient.server_version === storedLink.server_version
      ? {
          ...storedLink,
          status: transient.status,
          title: transient.title,
          description: transient.description,
          thumbnail_url: transient.thumbnail_url,
          preview_type: transient.preview_type,
          fetched_at: transient.fetched_at,
        }
      : storedLink;
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(link.custom_title);
  const [draftLabels, setDraftLabels] = useState<string[]>(link.labels);
  useReportComposerDirty(
    editing && (draftTitle !== link.custom_title || draftLabels.join() !== link.labels.join()),
  );

  const title = linkDisplayTitle(link);
  const ts = link.fetched_at ? formatRelative(new Date(link.fetched_at)) : 'never refreshed';
  // Only bind the URL to an href if it is a safe http(s) link. A stored
  // javascript:/data:/malformed URL would otherwise execute on click (#898);
  // when it is unsafe we render the title as inert text instead of an anchor.
  const safeHref = safeExternalHref(link.url);

  function handleRefresh() {
    setConnectPrompt(null);
    setRefreshFailed(false);
    refresh.mutate(
      { projectId, taskId, linkId: link.id },
      {
        onSuccess: (data) => setTransient(data),
        onError: (err: unknown) => {
          const data = (err as { response?: { data?: { code?: string; provider?: string } } })
            .response?.data;
          if (data?.code === 'credential_required') {
            setConnectPrompt(data.provider ?? link.provider);
          } else {
            setRefreshFailed(true);
          }
        },
      },
    );
  }

  function handleDelete() {
    remove.mutate(
      { projectId, taskId, linkId: link.id },
      { onSettled: () => setConfirmingDelete(false) },
    );
  }

  function startEdit() {
    setDraftTitle(link.custom_title);
    setDraftLabels(link.labels);
    setEditing(true);
  }

  function handleSaveEdit() {
    update.mutate(
      { projectId, taskId, linkId: link.id, customTitle: draftTitle.trim(), labels: draftLabels },
      { onSuccess: () => setEditing(false) },
    );
  }

  if (editing) {
    return (
      <li
        className="flex flex-col gap-2 p-3 rounded-card border border-neutral-border bg-neutral-surface-raised"
        aria-label={`Edit link: ${title}`}
      >
        <input
          type="text"
          value={draftTitle}
          onChange={(e) => setDraftTitle(e.target.value)}
          maxLength={512}
          placeholder="Title (optional)"
          aria-label="Link title"
          className="h-8 px-2 text-sm rounded-control border border-neutral-border bg-neutral-surface
            text-neutral-text-primary placeholder:text-neutral-text-secondary
            focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
        />
        <LabelChipInput labels={draftLabels} onChange={setDraftLabels} />
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleSaveEdit}
            disabled={update.isPending}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="text-xs border border-neutral-border rounded-control px-3 h-8 font-medium
              text-neutral-text-primary hover:bg-neutral-surface disabled:opacity-50
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
          >
            {update.isPending ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="text-xs text-neutral-text-secondary rounded-control px-3 h-8 hover:bg-neutral-surface
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
          >
            Cancel
          </button>
          {update.isError && (
            <span className="text-xs text-semantic-critical" role="alert">
              Save failed.
            </span>
          )}
        </div>
      </li>
    );
  }

  return (
    <li
      className="flex flex-col gap-1 p-3 rounded-card border border-neutral-border bg-neutral-surface-raised"
      aria-label={`Link: ${title}`}
    >
      <div className="flex items-start gap-2 min-w-0">
        <span className="flex-shrink-0" aria-hidden="true">
          {providerIcon(link.provider)}
        </span>
        {safeHref ? (
          <a
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm font-medium text-neutral-text-primary truncate hover:underline
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none rounded-control"
          >
            {title}
            <span className="sr-only"> (opens in new tab)</span>
          </a>
        ) : (
          // Tooltip (#2454, rule 287) — real detail beyond the sr-only
          // fragment, so `describe` stays the default `true`.
          <Tooltip content="This link can't be opened — it isn't a valid web address.">
            <span className="text-sm font-medium text-neutral-text-secondary truncate focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1">
              {title}
              <span className="sr-only"> (invalid link — not opened)</span>
            </span>
          </Tooltip>
        )}
        <span className={`ml-auto flex-shrink-0 ${refresh.isPending ? 'opacity-60' : ''}`}>
          <LinkRightSlot link={link} />
        </span>
      </div>

      <div className="flex items-center gap-2 min-w-0">
        <span className="text-xs text-neutral-text-secondary tppm-mono truncate">
          {shortRef(link)} · {ts}
        </span>
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refresh.isPending}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="text-xs text-neutral-text-secondary hover:text-neutral-text-primary rounded-control px-2 h-7
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none disabled:opacity-50"
            aria-label={`Refresh status for ${title}`}
          >
            <span className={refresh.isPending ? 'inline-block motion-safe:animate-spin' : ''}>
              ⟳
            </span>
          </button>
          {canEdit && !confirmingDelete && (
            <button
              type="button"
              onClick={startEdit}
              className="text-xs text-neutral-text-secondary hover:text-neutral-text-primary rounded-control px-2 h-7
                focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
              aria-label={`Edit ${title}`}
            >
              <PencilIcon aria-hidden="true" className="h-4 w-4" />
            </button>
          )}
          {canEdit &&
            (!confirmingDelete ? (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                className="text-xs text-neutral-text-secondary hover:text-semantic-critical rounded-control px-2 h-7
                  focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
                aria-label={`Delete ${title}`}
              >
                <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={handleDelete}
                  disabled={remove.isPending}
                  // not a placeholder (rule 122 scope): disabled while the request is pending
                  className="text-xs bg-semantic-critical text-semantic-on-critical rounded-control px-2 h-7 font-medium
                    hover:opacity-90 disabled:opacity-50
                    focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
                  aria-label={`Confirm delete ${title}`}
                >
                  {remove.isPending ? 'Deleting…' : 'Confirm'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(false)}
                  className="text-xs text-neutral-text-secondary rounded-control px-2 h-7 hover:bg-neutral-surface
                    focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
                >
                  Cancel
                </button>
              </>
            ))}
        </span>
      </div>

      <FilePreview link={link} />

      <LabelPills labels={link.labels} />

      {connectPrompt && (
        <a
          href={`/me/settings/connected-accounts#${connectPrompt}`}
          className="text-xs text-brand-primary hover:underline mt-1"
          aria-label={`Connect ${connectPrompt} to see status for this link`}
        >
          Connect {connectPrompt} to see status{' '}
          <ExternalLinkIcon aria-hidden="true" className="inline-block h-3 w-3 align-[-0.125em]" />
        </a>
      )}
      {refreshFailed && (
        <span className="text-xs text-semantic-critical mt-1" role="alert">
          <WarningIcon aria-hidden="true" className="inline-block h-3 w-3 align-[-0.125em]" />{' '}
          Couldn&apos;t refresh — try again.
        </span>
      )}
      {remove.isError && (
        <span className="text-xs text-semantic-critical mt-1" role="alert">
          Delete failed.
        </span>
      )}
    </li>
  );
}

interface AddLinkInputProps {
  projectId: string;
  taskId: string;
}

function AddLinkInput({ projectId, taskId }: AddLinkInputProps) {
  const create = useCreateTaskLink();
  const [url, setUrl] = useState('');
  const [customTitle, setCustomTitle] = useState('');
  const [labels, setLabels] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const detected = detectProvider(url);
  // Title and labels only render while a URL is detected, so counting them would
  // report "unsaved" text nobody can see once the URL is cleared.
  useReportComposerDirty(url.trim() !== '');

  function handleSubmit() {
    if (!detected) return;
    setError(null);
    create.mutate(
      { projectId, taskId, url: url.trim(), customTitle: customTitle.trim(), labels },
      {
        onSuccess: () => {
          setUrl('');
          setCustomTitle('');
          setLabels([]);
        },
        onError: (err) => setError(err.message || 'Could not add link.'),
      },
    );
  }

  const hint = addHint(detected);

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <input
          type="text"
          inputMode="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') handleSubmit();
          }}
          placeholder="Paste a GitLab, GitHub, or any URL…"
          aria-label="Add a link URL"
          aria-describedby="external-link-hint"
          className="flex-1 h-9 px-2 text-sm rounded-control border border-neutral-border bg-neutral-surface
            text-neutral-text-primary placeholder:text-neutral-text-secondary
            focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
        />
        <button
          type="button"
          onClick={handleSubmit}
          disabled={!detected || create.isPending}
          // not a placeholder (rule 122 scope): disabled while the request is pending, or until the required input is provided
          className="text-xs border border-neutral-border rounded-control px-3 h-9 font-medium
            text-neutral-text-primary hover:bg-neutral-surface
            focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none disabled:opacity-50"
        >
          {create.isPending ? 'Adding…' : 'Add'}
        </button>
      </div>

      {/* Title + labels are progressive — revealed once a valid URL is entered so
          the empty state stays a single paste field. */}
      {detected && (
        <>
          <input
            type="text"
            value={customTitle}
            onChange={(e) => setCustomTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSubmit();
            }}
            maxLength={512}
            placeholder="Title (optional)"
            aria-label="Link title"
            className="h-8 px-2 text-sm rounded-control border border-neutral-border bg-neutral-surface
              text-neutral-text-primary placeholder:text-neutral-text-secondary
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
          />
          <LabelChipInput labels={labels} onChange={setLabels} />
        </>
      )}

      <span
        id="external-link-hint"
        className="text-xs text-neutral-text-secondary"
        aria-live="polite"
      >
        {hint}
      </span>
      {error && (
        <span className="text-xs text-semantic-critical" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * Drawer section body. `canEdit` follows task-edit permission — Viewers can see
 * and refresh links but not add or delete them (1046). The role is threaded
 * through `DrawerSectionProps.userRole`; `canEditTask` returns false while it
 * loads, so the add/delete affordances never flash before the role resolves.
 * The server still 403s a Viewer's write — this is the trust-preserving UX gate.
 */
export function ExternalLinksSection({
  taskId,
  projectId,
  userRole,
  canEdit: canEditCap,
}: DrawerSectionProps) {
  const { links, isLoading, error } = useTaskLinks(projectId, taskId);
  // ADR-0133: prefer the server-derived per-task verdict; fall back to the client
  // role rule only when it is absent (pre-field synced rows).
  const canEdit = canEditCap ?? canEditTask(userRole);

  return (
    <div className="flex flex-col gap-2">
      {isLoading && (
        <div
          role="status"
          className="flex flex-col gap-2"
          aria-busy="true"
          aria-label="Loading links"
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
          Couldn&apos;t load links.
        </p>
      )}

      {!isLoading && !error && links.length === 0 && (
        <p
          role="note"
          className="text-xs text-neutral-text-secondary border border-dashed border-neutral-border
            bg-neutral-surface-sunken rounded-card px-4 py-3"
        >
          <LinkIcon
            aria-hidden="true"
            className="inline-block w-3.5 h-3.5 mr-1 align-text-bottom"
          />
          Paste a GitLab, GitHub, Drive, Dropbox, Box, or OneDrive URL. Git links show live status;
          cloud-file links show a preview. Add a title and labels.
        </p>
      )}

      {!isLoading && !error && links.length > 0 && (
        <ul
          aria-label={`External links — ${links.length} total`}
          className="flex flex-col gap-2 list-none"
        >
          {links.map((link) => (
            <ExternalLinkRow
              key={link.id}
              link={link}
              projectId={projectId}
              taskId={taskId}
              canEdit={canEdit}
            />
          ))}
        </ul>
      )}

      {!isLoading && !error && canEdit && <AddLinkInput projectId={projectId} taskId={taskId} />}
    </div>
  );
}
