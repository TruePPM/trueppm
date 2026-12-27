import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { FieldWriteActions } from '@/components/FieldWrite';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useRetrySync, type PendingWrite } from '@/hooks/useSyncStatus';
import { revertAllFieldWrites, useFieldWriteStore } from '@/stores/fieldWriteStore';

export interface ReviewChangesDialogProps {
  /** Failed writes that are not a single field's edit (a create, a reorder). */
  others: PendingWrite[];
  onClose: () => void;
}

/**
 * Every change the server did not save, in one list, with a Retry and a Revert per field
 * and for all of them. Opened from the status slot; the count there and the rows here
 * come from the same entries.
 */
export function ReviewChangesDialog({ others, onClose }: ReviewChangesDialogProps) {
  const queryClient = useQueryClient();
  const retryAll = useRetrySync();
  const writes = useFieldWriteStore((s) => s.writes);
  // A row being retried stays until it lands, so a second refusal does not make it jump.
  const rows = Object.values(writes)
    .filter((w) => w.status === 'failed' || (w.status === 'pending' && w.retrying))
    .sort((a, b) => a.label.localeCompare(b.label) || a.taskId.localeCompare(b.taskId));
  const failed = rows.filter((w) => w.status === 'failed').length + others.length;
  const total = rows.length + others.length;
  const trapRef = useFocusTrap<HTMLDivElement>(true, onClose);
  const listRef = useRef<HTMLUListElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // Resolving a row removes the button that was pressed. Step to the next refusal, or to
  // Close once there is none, so focus never falls out of the dialog.
  useEffect(() => {
    if (trapRef.current?.contains(document.activeElement)) return;
    const next = listRef.current?.querySelector<HTMLElement>('button') ?? closeRef.current;
    next?.focus();
  }, [failed, total, trapRef]);

  const revertAll = () => {
    revertAllFieldWrites();
    // The cache was rolled back when each of these failed; forgetting the mutation is
    // what stops it being counted and retried.
    const cache = queryClient.getMutationCache();
    for (const { id } of others) {
      const mutation = cache.getAll().find((m) => m.mutationId === id);
      if (mutation) cache.remove(mutation);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Changes not saved"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      <div className="fixed inset-0 bg-neutral-overlay" aria-hidden="true" onClick={onClose} />
      <div
        ref={trapRef}
        tabIndex={-1}
        className="relative z-10 flex max-h-[80vh] w-[min(92vw,30rem)] flex-col gap-3 overflow-hidden rounded-card border border-neutral-border bg-neutral-surface p-5 focus:outline-none"
      >
        <h2 className="text-sm font-semibold text-neutral-text-primary">Changes not saved</h2>
        <p role="status" className="text-xs text-neutral-text-secondary">
          {total === 0
            ? 'Nothing left to review.'
            : `${total} ${total === 1 ? 'change' : 'changes'} to review. Your values are kept until you retry or revert.`}
        </p>
        <ul ref={listRef} className="flex min-h-0 flex-col gap-2 overflow-y-auto">
          {rows.map((w) => (
            <li
              key={`${w.taskId}:${w.field}`}
              className="rounded-control border border-neutral-border px-3 py-2"
            >
              <p className="text-sm text-neutral-text-primary">
                <span className="font-semibold">{w.label}</span> · {w.taskName}
              </p>
              <p className="truncate text-xs text-neutral-text-secondary">
                Your value: {w.display === '' ? '(empty)' : w.display}
              </p>
              {w.status === 'failed' ? (
                <>
                  <p className="mt-1 break-words text-xs text-semantic-critical">
                    {w.refusal?.message}
                    {w.refusal?.detail ? ` ${w.refusal.detail}` : ''}
                  </p>
                  <FieldWriteActions write={w} />
                </>
              ) : (
                <p className="mt-1 text-xs text-neutral-text-secondary">◌ saving…</p>
              )}
            </li>
          ))}
          {others.map((w) => (
            <li key={w.id} className="rounded-control border border-neutral-border px-3 py-2">
              <p className="text-sm font-semibold text-neutral-text-primary">{w.label}</p>
              <p className="mt-1 text-xs text-semantic-critical">Not saved.</p>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap justify-end gap-2">
          <Button ref={closeRef} variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
          {failed > 0 && (
            <>
              <Button variant="secondary" size="sm" onClick={revertAll}>
                Revert all
              </Button>
              <Button variant="primary" size="sm" onClick={() => void retryAll()}>
                Retry all
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
