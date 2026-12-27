import { useReportComposerDirty } from '../ComposerDirtyContext';
import { LockIcon } from '@/components/Icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { IDLE_COMMIT_MS, useTaskField } from '@/hooks/useTaskField';
import { useUpdateTask, type UpdateTaskPayload } from '@/hooks/useTaskMutations';
import { FieldWriteStatus, fieldWriteClass } from '@/components/FieldWrite/FieldWriteStatus';
import { sendFieldWrite, settleFieldWrite } from '@/lib/fieldWrites';
import { useFieldWrite } from '@/stores/fieldWriteStore';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import {
  BLOCKER_TYPES,
  BLOCKER_TYPE_LABEL,
  blockerTypeLabel,
  formatBlockedAge,
  SOFT_LINK_CAVEAT,
  SOFT_LINK_CAVEAT_SHORT,
} from '@/lib/blocker';
import type { DrawerSectionProps } from '@/lib/widget-registry';
import { canEditTask } from '@/lib/roles';
import { queueOfflineBlocker } from '@/features/blocker/offline/useBlockerOffline';
import {
  useBlockerPendingOp,
  useBlockerSyncedSignal,
} from '@/features/blocker/offline/blockerOutboxStore';
import { BlockerPendingBadge } from '@/features/blocker/BlockerPendingBadge';
import type { BlockerOpKind } from '@/features/blocker/offline/blockerQueue';
import { useDrawerSectionStore } from '@/stores/drawerSectionStore';

const LABEL_CLASS =
  'text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-2';
const CONTROL_CLASS =
  'w-full rounded-control border border-neutral-border bg-neutral-surface px-3 py-2 ' +
  'text-sm text-neutral-text-primary placeholder:text-neutral-text-secondary ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

/**
 * The team-visible blocker signals: badge, type, age, who flagged it.
 *
 * Rendered identically in the read-only and editor views — it is the summary
 * everyone on the project can see, as distinct from the reason, which is
 * private to the assignee and anyone they @mentioned.
 */
function BlockerSignalChips({
  blockerType,
  age,
  blockedBy,
  freshQueuedFlag = false,
  pendingOp = null,
}: {
  blockerType?: string | null;
  age: string | null;
  blockedBy?: { id: string; username: string } | null;
  /** Offline flag not yet acknowledged, so there is no server-stamped age. */
  freshQueuedFlag?: boolean;
  pendingOp?: { kind: BlockerOpKind } | null;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="inline-flex items-center rounded-chip bg-semantic-at-risk-bg px-2 py-0.5 text-xs font-medium text-semantic-at-risk">
        Blocked
      </span>
      {blockerType && (
        <span className="inline-flex items-center rounded-chip bg-neutral-surface-sunken px-2 py-0.5 text-xs text-neutral-text-secondary">
          {blockerTypeLabel(blockerType)}
        </span>
      )}
      {freshQueuedFlag ? (
        // No server-stamped age yet — the pending badge carries the sync state.
        <span className="text-xs text-neutral-text-secondary">queued</span>
      ) : (
        age && <span className="tppm-mono text-xs text-neutral-text-secondary">{age}</span>
      )}
      {blockedBy && (
        <span className="text-xs text-neutral-text-secondary">flagged by {blockedBy.username}</span>
      )}
      {pendingOp && <BlockerPendingBadge kind={pendingOp.kind} compact />}
    </div>
  );
}

/**
 * Blocker — the human "I'm stuck" flag (ADR-0124), distinct from the
 * board's dependency-readiness `isBlocked`. The flag of record is
 * `blockedReason` (non-empty ⇒ flagged); `blocker_type` + the soft `blocking_task`
 * link are optional triage metadata, and `blocked_since`/`blocked_by`/age are
 * server-stamped. The free-text reason is private to the assignee + @-mentioned
 * (the server gates it out for everyone else — when that happens `blockedReason`
 * is `undefined` and we show a privacy notice instead of the text).
 *
 * `blocking_task` is a SOFT "waiting on" link, NOT a CPM dependency — it never
 * moves schedule dates; the UI labels it accordingly so a PM doesn't
 * mistake it for a real predecessor.
 */
export function BlockerSection({ taskId, projectId, userRole, canEdit }: DrawerSectionProps) {
  const { tasks } = useScheduleTasks();
  const task = tasks?.find((t) => t.id === taskId);
  const { mutate: updateTask, isPending } = useUpdateTask();

  // ADR-0133/1142: gate write controls off the server-derived verdict; fall back to the client role rule only when absent.
  const editable = canEdit ?? canEditTask(userRole);

  // Offline blocker write path (ADR-0247): when offline, flag/save/unblock queue a
  // durable write instead of a failing live PATCH — the field-PM's #1 no-signal action.
  const online = useOnlineStatus();
  const queryClient = useQueryClient();
  const pendingOp = useBlockerPendingOp(taskId);
  const syncedAt = useBlockerSyncedSignal(taskId);

  const [formOpen, setFormOpen] = useState(false);
  const [reason, setReason] = useState<string | null>(null);
  const [type, setType] = useState<string | null>(null);
  const [blocking, setBlocking] = useState<string | null>(null);

  // Live-region text: announced once when a write is queued, and once when a
  // queued write later syncs (the flush sets `lastSynced` only on success, so a
  // 409 conflict — which shows its own toast — never triggers a false "synced").
  const [announcement, setAnnouncement] = useState('');
  const lastAnnouncedSync = useRef(syncedAt);
  useEffect(() => {
    if (syncedAt != null && syncedAt !== lastAnnouncedSync.current) {
      setAnnouncement('Blocker synced.');
    }
    lastAnnouncedSync.current = syncedAt;
  }, [syncedAt]);

  // Other tasks in the project, for the soft "waiting on" link picker.
  const linkOptions = useMemo(
    () => (tasks ?? []).filter((t) => t.id !== taskId).map((t) => ({ id: t.id, name: t.name })),
    [tasks, taskId],
  );

  // Only the new-flag form holds unsent text: an existing flag's fields commit (#2153).
  useReportComposerDirty(formOpen && (reason ?? '').trim() !== '');

  /**
   * Commits one field of an existing flag. Offline it goes to the durable blocker queue
   * (ADR-0247) instead of waiting in memory, carrying the flag's other fields with it
   * because a queued op replaces the one before it.
   */
  function commitField(payload: UpdateTaskPayload) {
    if (online || !task) {
      updateTask(payload);
      return;
    }
    queueOfflineBlocker(queryClient, {
      projectId,
      taskId,
      kind: 'flag',
      // `null` when the caller can't read the private reason: a type or link edit must
      // not overwrite a stored reason it never saw.
      reason: payload.blocked_reason ?? task.blockedReason ?? null,
      blockerType: payload.blocker_type ?? task.blockerType ?? '',
      blockingTask:
        payload.blocking_task !== undefined ? payload.blocking_task : (task.blockingTask ?? null),
    });
    settleFieldWrite(payload, { kind: 'released' });
    keepBlockerRevealed();
    setAnnouncement('Blocker changes queued — they will sync when you reconnect.');
  }

  const reasonField = useTaskField({
    task: task ?? null,
    projectId,
    field: 'blocked_reason',
    label: 'Blocker reason',
    serverValue: task?.blockedReason ?? '',
    // A blank reason is what clears the flag, so leaving the field empty sends nothing.
    // Unblock is a button, never a side effect of deleting text.
    toPatch: (v) => (v.trim() === '' ? null : { blocked_reason: v.trim() }),
    mutate: commitField,
    idleMs: IDLE_COMMIT_MS,
  });
  const typeWrite = useFieldWrite(taskId, 'blocker_type');
  const linkWrite = useFieldWrite(taskId, 'blocking_task');

  if (!task) return null;

  const isFlagged = task.blockedAgeSeconds != null;
  const canReadReason = task.blockedReason !== undefined;

  // The new-flag form drafts its values until Flag blocked; an existing flag has none.
  const reasonDraft = reason ?? '';
  const typeDraft = isFlagged
    ? (typeWrite?.value ?? task.blockerType ?? '')
    : (type ?? task.blockerType ?? '');
  const blockingDraft = isFlagged
    ? (linkWrite?.value ?? task.blockingTask ?? '')
    : (blocking ?? task.blockingTask ?? '');
  const age = formatBlockedAge(task.blockedAgeSeconds);

  // A fresh offline flag has no server-stamped age yet — show "queued", not a fake
  // duration; an offline edit to an already-flagged task keeps the real age. A
  // queued unblock optimistically clears the row, so its badge rides the affordance.
  const freshQueuedFlag = pendingOp?.kind === 'flag' && !pendingOp.wasFlagged;
  const pendingUnblock = pendingOp?.kind === 'unblock';

  function resetDrafts() {
    setReason(null);
    setType(null);
    setBlocking(null);
  }

  // A queued offline write renders its "will sync when you reconnect" badge inside
  // THIS section. Keep the section revealed so ADR-0605 progressive disclosure
  // (which folds an `isPopulated === false` section behind "Add detail") does not
  // fold it — and the badge — away when the optimistic patch flips the populated
  // signal. An offline *unblock* clears `blockedAgeSeconds`, so without this the
  // whole section (and its "Unblock queued" badge) vanishes the moment it queues.
  function keepBlockerRevealed() {
    useDrawerSectionStore.getState().reveal(taskId, 'blocker');
  }

  function flag() {
    if (!reasonDraft.trim()) return; // reason is the flag of record
    if (!online) {
      // Offline: queue the flag and optimistically show it as blocked (ADR-0247).
      queueOfflineBlocker(queryClient, {
        projectId,
        taskId,
        kind: 'flag',
        reason: reasonDraft.trim(),
        blockerType: typeDraft,
        blockingTask: blockingDraft || null,
      });
      keepBlockerRevealed();
      setAnnouncement('Blocker flagged. Queued — it will sync when you reconnect.');
      setFormOpen(false);
      resetDrafts();
      return;
    }
    updateTask(
      {
        id: taskId,
        projectId,
        blocked_reason: reasonDraft.trim(),
        blocker_type: typeDraft,
        blocking_task: blockingDraft || null,
      },
      { onSuccess: () => { setFormOpen(false); resetDrafts(); } },
    );
  }

  /** A choice on an existing flag is its own commit; in the new-flag form it is a draft. */
  function pick(field: 'blocker_type' | 'blocking_task', value: string) {
    if (!isFlagged) {
      (field === 'blocker_type' ? setType : setBlocking)(value);
      return;
    }
    const isType = field === 'blocker_type';
    sendFieldWrite(commitField, {
      id: taskId,
      projectId,
      ...(isType ? { blocker_type: value } : { blocking_task: value || null }),
      fieldWrite: {
        field,
        label: isType ? 'Blocker type' : 'Related task',
        taskName: task?.name ?? '',
        value,
        display: isType
          ? (blockerTypeLabel(value) ?? 'No type')
          : (linkOptions.find((o) => o.id === value)?.name ?? 'None'),
      },
    });
  }

  function unblock() {
    reasonField.cancel();
    if (!online) {
      queueOfflineBlocker(queryClient, {
        projectId,
        taskId,
        kind: 'unblock',
        reason: '',
        blockerType: '',
        blockingTask: null,
      });
      keepBlockerRevealed();
      setAnnouncement('Unblock queued — it will sync when you reconnect.');
      resetDrafts();
      return;
    }
    // Empty reason clears the flag; the server then clears type/link/stamps.
    updateTask({ id: taskId, projectId, blocked_reason: '' }, { onSuccess: resetDrafts });
  }

  // Shared editable controls (type picker + soft link) used in both states.
  const editableFields = (
    <>
      <div>
        <label htmlFor="blocker-type" className={LABEL_CLASS}>
          Type <span className="font-normal normal-case tracking-normal text-neutral-text-disabled">(optional)</span>
        </label>
        <select
          id="blocker-type"
          value={typeDraft}
          onChange={(e) => pick('blocker_type', e.target.value)}
          className={CONTROL_CLASS}
        >
          <option value="">No type</option>
          {BLOCKER_TYPES.map((t) => (
            <option key={t} value={t}>
              {BLOCKER_TYPE_LABEL[t]}
            </option>
          ))}
        </select>
        <FieldWriteStatus write={typeWrite} inputId="blocker-type" className="mt-1" />
      </div>

      <div>
        <label htmlFor="blocker-link" className={LABEL_CLASS}>
          Related task{' '}
          <span className="font-normal normal-case tracking-normal text-neutral-text-disabled">
            (informational)
          </span>
        </label>
        <select
          id="blocker-link"
          value={blockingDraft}
          onChange={(e) => pick('blocking_task', e.target.value)}
          className={CONTROL_CLASS}
        >
          <option value="">None</option>
          {linkOptions.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
        <FieldWriteStatus write={linkWrite} inputId="blocker-link" className="mt-1" />
        <p className="mt-1 text-xs text-neutral-text-secondary">{SOFT_LINK_CAVEAT}</p>
      </div>
    </>
  );

  // Read-only "waiting on" link name for the read display (the soft link is
  // not shown in the team-visible summary chips, so surface it here as text).
  const blockingTaskName = task.blockingTask
    ? (linkOptions.find((o) => o.id === task.blockingTask)?.name ?? null)
    : null;

  // Non-editor view: the team-visible signals (badge / type / age / who flagged)
  // and the private reason (when readable) render, but no write control does.
  if (!editable) {
    return (
      <div className="space-y-4">
        {!isFlagged ? (
          <div className="flex items-center gap-2">
            <span className="text-sm text-neutral-text-secondary">Not blocked</span>
            {/* A queued unblock optimistically cleared the row; a viewer has no
                write control, so this badge is their only sign it is unsynced. */}
            {pendingUnblock && <BlockerPendingBadge kind="unblock" />}
          </div>
        ) : (
          <div className="space-y-4">
            <BlockerSignalChips
              blockerType={task.blockerType}
              age={age}
              blockedBy={task.blockedBy}
              freshQueuedFlag={freshQueuedFlag}
              pendingOp={pendingOp}
            />

            {canReadReason ? (
              <div>
                <div className={LABEL_CLASS}>Reason</div>
                <p className="text-sm text-neutral-text-primary whitespace-pre-wrap break-words">
                  {task.blockedReason}
                </p>
              </div>
            ) : (
              <p className="flex items-center gap-1.5 rounded-control border border-neutral-border bg-neutral-surface-sunken px-3 py-2 text-xs text-neutral-text-secondary">
                <LockIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
                The reason is private to the assignee and anyone they @mentioned.
              </p>
            )}

            {blockingTaskName && (
              <div>
                <div className={LABEL_CLASS}>Related task</div>
                <p className="text-sm text-neutral-text-primary">{blockingTaskName}</p>
                <p className="mt-1 text-xs text-neutral-text-secondary">{SOFT_LINK_CAVEAT_SHORT}</p>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Announces queued/synced blocker writes to assistive tech (WCAG 4.1.3). */}
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
      {!isFlagged ? (
        formOpen ? (
          <div className="space-y-4">
            <div>
              <label htmlFor="blocker-reason" className={LABEL_CLASS}>
                Reason
              </label>
              <textarea
                id="blocker-reason"
                rows={3}
                value={reasonDraft}
                onChange={(e) => setReason(e.target.value)}
                placeholder="What's blocking this task?"
                className={CONTROL_CLASS}
              />
              <p className="mt-1 flex items-center gap-1 text-xs text-neutral-text-secondary">
                <LockIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
                Only you and anyone you @mention can read this. Your team sees the type, age, and who
                flagged it — never the reason.
              </p>
            </div>
            {editableFields}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={flag}
                disabled={!reasonDraft.trim() || isPending}
                className="rounded-control bg-sage-500 px-3 py-2 text-sm font-medium text-navy-900 border border-sage-600
                  disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary disabled:border-neutral-border/55 disabled:cursor-not-allowed
                  focus:outline-none focus:ring-2 focus:ring-navy-700 focus:ring-offset-1 focus:ring-offset-sage-500"
              >
                Flag blocked
              </button>
              <button
                type="button"
                onClick={() => { setFormOpen(false); resetDrafts(); }}
                className="rounded-control border border-neutral-border px-3 py-2 text-sm text-neutral-text-primary
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
              >
                Cancel
              </button>
            </div>
            {!online && (
              <p className="text-xs text-neutral-text-secondary">
                Offline — this will be saved and synced when you reconnect.
              </p>
            )}
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-sm text-neutral-text-secondary">Not blocked</span>
              {/* A queued unblock optimistically cleared the row; keep its sync state visible. */}
              {pendingUnblock && <BlockerPendingBadge kind="unblock" />}
            </div>
            <button
              type="button"
              onClick={() => setFormOpen(true)}
              className="rounded-control border border-neutral-border px-3 py-2 text-sm font-medium text-neutral-text-primary
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
            >
              Flag as blocked
            </button>
          </div>
        )
      ) : (
        <div className="space-y-4">
          {/* Read-only flag summary — team-visible signals */}
          <BlockerSignalChips
            blockerType={task.blockerType}
            age={age}
            blockedBy={task.blockedBy}
            freshQueuedFlag={freshQueuedFlag}
            pendingOp={pendingOp}
          />

          {/* Reason — editable for the assignee/@mentioned, private notice otherwise */}
          {canReadReason ? (
            <div>
              <label htmlFor="blocker-reason" className={LABEL_CLASS}>
                Reason
              </label>
              <textarea
                id="blocker-reason"
                rows={3}
                value={reasonField.value}
                onChange={(e) => reasonField.onChange(e.target.value)}
                onBlur={reasonField.commit}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && reasonField.cancel()) e.stopPropagation();
                }}
                aria-invalid={reasonField.write?.status === 'failed' || undefined}
                className={`${CONTROL_CLASS} ${fieldWriteClass(reasonField.write)}`}
              />
              {reasonField.dirty && reasonField.value.trim() === '' && (
                <p className="mt-1 text-xs text-neutral-text-secondary">
                  Leaving this empty keeps the saved reason. To clear the blocker, use Unblock.
                </p>
              )}
              <FieldWriteStatus
                write={reasonField.write}
                inputId="blocker-reason"
                className="mt-1"
              />
              <p className="mt-1 flex items-center gap-1 text-xs text-neutral-text-secondary">
                <LockIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
                Only you and anyone you @mention can read this.
              </p>
            </div>
          ) : (
            <p className="flex items-center gap-1.5 rounded-control border border-neutral-border bg-neutral-surface-sunken px-3 py-2 text-xs text-neutral-text-secondary">
              <LockIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
              The reason is private to the assignee and anyone they @mentioned.
            </p>
          )}

          {editableFields}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={unblock}
              disabled={isPending}
              className="rounded-control border border-neutral-border px-3 py-2 text-sm text-neutral-text-primary
                disabled:cursor-not-allowed disabled:text-neutral-text-disabled
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
            >
              Unblock
            </button>
          </div>
          {!online && (
            <p className="text-xs text-neutral-text-secondary">
              Offline — changes will be saved and synced when you reconnect.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
