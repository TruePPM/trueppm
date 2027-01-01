import { refusedOffline, whenOnline } from '@/lib/offlineUndo';
import { useCallback, useEffect } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { toast } from '@/components/Toast/toast';
import { UNDO_WINDOW_MS, useToastStore } from '@/components/Toast/toastStore';
import type { BulkRowRejection } from '@/hooks/useTaskMutations';
import { productBacklogKeys } from '@/features/project/backlog/hooks/useProductBacklog';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { claimActUndo, isUndoShortcutClaimed } from '@/hooks/useGlobalShortcut';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';
import { describeWriteRefusal } from '@/lib/writeRefusal';
import type { Task } from '@/types';
import {
  deleteRoots,
  describeDelete,
  describeUndo,
  quoted,
  retentionSentence,
  type DeleteReceipt,
} from './deleteReceipt';
import { useDeleteSession, type UndoableDelete } from './deleteSession';
import { onNextForecast } from './forecastSignal';

/** Long enough to read a refusal that names another task (WCAG 2.2.1). */
const REFUSAL_MS = 10_000;

const deleteKey = (projectId: string | null) => ['task-delete', projectId];

export interface DeleteTarget {
  id: string;
  name: string;
}

export interface DeleteHandlers {
  onDeleted?: (receipt: DeleteReceipt) => void;
  /** Rows of a batch the server kept, when others were deleted. */
  onRefused?: (ids: string[]) => void;
  onUndone?: (receipt: DeleteReceipt) => void;
}

interface DeleteResult {
  receipt: DeleteReceipt | null;
  rejected: BulkRowRejection[];
  /** How long the Undo is an undo, measured on the server's clock. */
  undoForMs: number;
}

function undoForMs(receipt: DeleteReceipt | null, dateHeader: unknown): number {
  if (!receipt) return 0;
  // The two times come from one clock, so a wrong local clock cannot end the Undo early.
  const now = typeof dateHeader === 'string' ? Date.parse(dateHeader) : Number.NaN;
  return Date.parse(receipt.expires_at) - (Number.isNaN(now) ? Date.now() : now);
}

async function sendDelete(projectId: string, targets: DeleteTarget[]): Promise<DeleteResult> {
  if (targets.length === 1) {
    const res = await apiClient.delete<DeleteReceipt>(`/tasks/${targets[0].id}/`);
    return {
      receipt: res.data,
      rejected: [],
      undoForMs: undoForMs(res.data, res.headers?.['date']),
    };
  }
  const res = await apiClient.post<{
    rejected: BulkRowRejection[];
    delete_receipt: DeleteReceipt | null;
  }>(`/projects/${projectId}/tasks/bulk/`, {
    operations: targets.map((t) => ({ op: 'delete', id: t.id })),
  });
  const receipt = res.data.delete_receipt;
  return {
    receipt,
    rejected: res.data.rejected ?? [],
    undoForMs: undoForMs(receipt, res.headers?.['date']),
  };
}

/** `ids` and everything under them, by the parent links the views draw from. */
function withDescendants(tasks: Task[], ids: Iterable<string>): Set<string> {
  const gone = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of tasks) {
      if (t.parentId && gone.has(t.parentId) && !gone.has(t.id)) {
        gone.add(t.id);
        grew = true;
      }
    }
  }
  return gone;
}

/**
 * Deletes tasks at once and offers Undo, the same way on every view (ADR-1719).
 *
 * The rows leave the cached list on the click and come back if the server refuses.
 * The toast is written from the server's receipt. Everything after the request runs
 * from the promise, not from per-call mutation callbacks, because the drawer or menu
 * that started it is usually gone by then (rule 469).
 */
export function useTaskDelete(projectId: string | null) {
  const queryClient = useQueryClient();

  const refresh = useCallback(
    (project: string, taskIds: string[]) => {
      for (const key of [
        ['tasks', project],
        ['tasks-trash', project],
        ['dependencies', project],
        // A delete or its undo changes the sprint totals.
        ['sprints', project],
      ]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      void queryClient.invalidateQueries({ queryKey: productBacklogKeys.root(project) });
      invalidateGettingStarted(queryClient);
      for (const id of taskIds) {
        void queryClient.invalidateQueries({ queryKey: ['task-history', project, id] });
      }
    },
    [queryClient],
  );

  const { mutateAsync: remove, isPending } = useMutation({
    mutationKey: deleteKey(projectId),
    mutationFn: ({ project, targets }: { project: string; targets: DeleteTarget[] }) =>
      sendDelete(project, targets),
    onMutate: async ({ project, targets }) => {
      await queryClient.cancelQueries({ queryKey: ['tasks', project] });
      const before = queryClient.getQueryData<Task[]>(['tasks', project]);
      if (Array.isArray(before)) {
        const gone = withDescendants(
          before,
          targets.map((t) => t.id),
        );
        queryClient.setQueryData<Task[]>(
          ['tasks', project],
          before.filter((t) => !gone.has(t.id)),
        );
      }
      return { before };
    },
    onError: (_error, { project }, context) => {
      if (context?.before) queryClient.setQueryData(['tasks', project], context.before);
    },
    onSettled: (_data, _error, { project, targets }) =>
      refresh(
        project,
        targets.map((t) => t.id),
      ),
  });

  const { mutateAsync: restore } = useMutation({
    mutationFn: async (entry: UndoableDelete) => {
      await apiClient.post('/tasks/restore/', { undo_token: entry.receipt.undo_token });
    },
    onSettled: (_data, _error, entry) =>
      refresh(
        entry.projectId,
        entry.receipt.deleted.map((t) => t.id),
      ),
  });

  const undo = useCallback(
    (entry: UndoableDelete) => {
      // Refused before the entry is forgotten, so it can be undone once back online.
      if (refusedOffline()) return;
      // Forgotten first, so a second ⌘Z takes back the delete before this one.
      useDeleteSession.getState().forget(entry.receipt.undo_token);
      // Its button would send the same token again and be refused.
      if (entry.toastId) toast.dismiss(entry.toastId);
      restore(entry).then(
        () => {
          entry.onUndone?.(entry.receipt);
          toast.success(describeUndo(entry.receipt));
        },
        (error: unknown) => {
          const refusal = describeWriteRefusal(error, 'The server did not answer.');
          toast.action(
            'Couldn’t restore.',
            {
              label: 'Open Trash',
              onClick: () => useDeleteSession.getState().openTrash(entry.projectId),
            },
            {
              variant: 'error',
              detail: refusal?.message,
              durationMs: REFUSAL_MS,
              trailBacked: true,
            },
          );
        },
      );
    },
    [restore],
  );

  const announce = useCallback(
    (entry: UndoableDelete, aliveMs: number) => {
      const { receipt } = entry;
      const words = describeDelete(receipt);
      const trash = {
        label: 'In Trash',
        title: retentionSentence(receipt.retention_days),
        onClick: () => useDeleteSession.getState().openTrash(entry.projectId),
      };
      const expiresAt = Date.now() + aliveMs;
      let detail = words.detail ?? 'Forecast updating…';
      // Offered again on reconnect (#5618), so this records the id now on screen, and
      // offers Trash once the Undo's window has closed.
      const offer = (onClick: () => void) => {
        const open = Date.now() < expiresAt;
        entry.toastId = toast.action(
          words.message,
          open ? { label: 'Undo', onClick } : { label: trash.label, onClick: trash.onClick },
          {
            detail,
            detailOptional: words.detail === null,
            link: open && deleteRoots(receipt).length > 1 ? trash : undefined,
            durationMs: UNDO_WINDOW_MS,
            trailBacked: true,
          },
        );
      };
      offer(whenOnline(() => undo(entry), offer));
      const { update } = useToastStore.getState();
      if (words.detail === null) {
        onNextForecast(entry.projectId, (finish, previous) => {
          detail = forecastSentence(finish, previous);
          update(entry.toastId!, { detail });
        });
      }
      // A hovered or focused toast can outlast the Undo it offers.
      setTimeout(
        () =>
          update(entry.toastId!, {
            action: { label: trash.label, onClick: trash.onClick },
            link: undefined,
          }),
        Math.max(0, aliveMs),
      );
    },
    [undo],
  );

  const deleteTasks = useCallback(
    (targets: DeleteTarget[], handlers: DeleteHandlers = {}) => {
      if (!projectId || targets.length === 0) return;
      const attempt = () => {
        remove({ project: projectId, targets }).then(
          ({ receipt, rejected, undoForMs: aliveMs }) => {
            if (receipt) {
              const entry = { projectId, receipt, onUndone: handlers.onUndone };
              useDeleteSession.getState().remember(entry);
              announce(entry, aliveMs);
              handlers.onDeleted?.(receipt);
            }
            if (rejected.length > 0) {
              toast.error(rejected[0].message, REFUSAL_MS);
              handlers.onRefused?.(rejected.flatMap((r) => (r.id ? [r.id] : [])));
            }
          },
          (error: unknown) => {
            const what = targets.length === 1 ? quoted(targets[0].name) : `${targets.length} tasks`;
            const back = targets.length === 1 ? 'It’s back in place.' : 'They’re back in place.';
            const refusal = describeWriteRefusal(error, '');
            const message = `Couldn’t delete ${what}. ${back}`;
            // Retry would send the same request to the same answer, so a refusal gets
            // the server's reason instead.
            if (refusal?.retryable) {
              toast.action(message, { label: 'Retry', onClick: attempt }, { variant: 'error' });
            } else {
              toast.error([message, refusal?.message].filter(Boolean).join(' '), REFUSAL_MS);
            }
          },
        );
      };
      attempt();
    },
    [projectId, remove, announce],
  );

  return { deleteTasks, undo, isPending };
}

function forecastSentence(finish: string | null, previous: string | null): string {
  if (!finish) return 'Forecast updated.';
  if (previous && previous.slice(0, 10) !== finish.slice(0, 10)) {
    return `Finish moved ${fmtUtcShort(previous)} → ${fmtUtcShort(finish)}.`;
  }
  return previous
    ? `Finish unchanged, ${fmtUtcShort(finish)}.`
    : `Finish is ${fmtUtcShort(finish)}.`;
}

/**
 * Keeps ⌘Z from reaching `SeedBanner`, which would undo the whole template, while
 * `projectId` has a delete this tab can take back or one still being sent. Every page
 * that mounts the banner needs this; {@link useDeleteUndoKey} includes it.
 */
export function useClaimUndoForDeletes(projectId: string | null) {
  const undoable = useDeleteSession((s) => s.deletes.some((d) => d.projectId === projectId));
  const sending = useIsMutating({ mutationKey: deleteKey(projectId) }) > 0;
  const claimed = undoable || sending;
  useEffect(() => {
    if (!claimed) return;
    const release = claimActUndo();
    // Undoing forgets the delete during the keypress, and React can run this cleanup
    // before the banner's own listener sees that keypress. Released in a later task,
    // the claim covers both listeners whichever runs first.
    return () => void setTimeout(release, 0);
  }, [claimed]);
}

/**
 * ⌘Z / Ctrl+Z takes back this tab's newest delete in `projectId`. For views with no
 * undo stack of their own; the Schedule's trail reaches the same deletes itself.
 */
export function useDeleteUndoKey(projectId: string | null, undo: (entry: UndoableDelete) => void) {
  useClaimUndoForDeletes(projectId);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z')
        return;
      if (isUndoShortcutClaimed()) return;
      const el = e.target instanceof HTMLElement ? e.target : null;
      // Typing has its own undo, and it is the one the user means there.
      if (e.defaultPrevented || el?.closest('input, textarea, select, [contenteditable="true"]')) {
        return;
      }
      const entry = useDeleteSession
        .getState()
        .deletes.filter((d) => d.projectId === projectId)
        .at(-1);
      if (!entry) return;
      e.preventDefault();
      undo(entry);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [projectId, undo]);
}
