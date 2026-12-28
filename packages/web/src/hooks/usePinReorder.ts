/**
 * Manual order of the caller's own pins (#2663, ADR-1740).
 *
 * The client names a neighbor and never a number: the server computes the rank under a
 * lock and returns the whole list, which replaces the cached one.
 */
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { PinnedItem } from '@/api/types';
import { toast } from '@/components/Toast';
import { optimisticListUpdate } from '@/lib/optimisticCache';
import { PINNED_KEY } from './usePins';

/** Where to put the moved pin. Ids are the pinned project's or program's own id. */
export type PinAnchor = { before_id: string } | { after_id: string } | { to_end: true };

export interface ReorderPinVars {
  id: string;
  /** Used verbatim in the error toast. */
  name: string;
  anchor: PinAnchor;
}

/** What a queued request carries: the move, and the list as it was before it. */
type QueuedPinVars = ReorderPinVars & { previous: PinnedItem[] | undefined };

const REORDER_KEY = ['me', 'pinned', 'reorder'] as const;

/**
 * The list with one pin moved, ranked densely the way the server ranks it. Returns the
 * list unchanged when the pin or its anchor is not in it.
 */
export function movePin(list: PinnedItem[], id: string, anchor: PinAnchor): PinnedItem[] {
  const moved = list.find((p) => p.id === id);
  const rest = list.filter((p) => p.id !== id);
  if (!moved) return list;
  let index = rest.length;
  if (!('to_end' in anchor)) {
    const anchorId = 'before_id' in anchor ? anchor.before_id : anchor.after_id;
    const at = rest.findIndex((p) => p.id === anchorId);
    if (at === -1) return list;
    index = 'before_id' in anchor ? at : at + 1;
  }
  return [...rest.slice(0, index), moved, ...rest.slice(index)].map((p, i) => ({
    ...p,
    position: i + 1,
  }));
}

/** True inside a callback when no later move is still waiting to be sent. */
function isLastMove(qc: QueryClient): boolean {
  return qc.isMutating({ mutationKey: REORDER_KEY }) <= 1;
}

/** A one-place move worked out against the list as it is now. */
export interface PinStep {
  /** `null` when the pin is already at that end: there is nothing to send. */
  anchor: PinAnchor | null;
  /** The 1-based place the pin will be in. */
  position: number;
  total: number;
}

/**
 * Move one pin, optimistically.
 *
 * Both halves read the cache and never a rendered list: a second press can land before
 * React has re-rendered the first, and a neighbor taken from that render would repeat
 * the same move. So `plan` works out the neighbor from the live list, and `mutate`
 * writes the new order in the press itself (`onMutate` runs only after an await).
 *
 * Moves are queued (`scope`), because pressing Move up three times sends three requests
 * whose anchors only make sense in order. While later moves wait, an earlier answer is
 * not written back: it would undo on screen what the person has already done.
 *
 * `onFailure` is a hook option because the callbacks passed to `mutate` run only for the
 * latest call, so an earlier queued move would fail without them.
 */
export function useReorderPin({ onFailure }: { onFailure?: () => void } = {}) {
  const qc = useQueryClient();
  const { mutate } = useMutation({
    mutationKey: REORDER_KEY,
    scope: { id: 'pin-reorder' },
    mutationFn: async ({ id, anchor }: QueuedPinVars) => {
      const res = await apiClient.post<PinnedItem[]>('/me/pinned/reorder/', { id, ...anchor });
      return res.data;
    },
    onSuccess: (data) => {
      if (isLastMove(qc) && Array.isArray(data)) qc.setQueryData(PINNED_KEY, data);
    },
    onError: (_err, { name, previous }) => {
      if (isLastMove(qc) && previous) qc.setQueryData(PINNED_KEY, previous);
      // Refetch as well: with several moves in flight the snapshot can hold an earlier
      // move that also failed.
      void qc.invalidateQueries({ queryKey: PINNED_KEY });
      toast.error(`Couldn't move ${name} — try again.`);
      onFailure?.();
    },
  });

  return {
    /** `null` when the pin is no longer in the list. */
    plan(id: string, direction: 'up' | 'down'): PinStep | null {
      const list = qc.getQueryData<PinnedItem[]>(PINNED_KEY) ?? [];
      const index = list.findIndex((p) => p.id === id);
      if (index === -1) return null;
      const target = direction === 'up' ? index - 1 : index + 1;
      const neighbor = list[target];
      if (!neighbor) return { anchor: null, position: index + 1, total: list.length };
      return {
        anchor: direction === 'up' ? { before_id: neighbor.id } : { after_id: neighbor.id },
        position: target + 1,
        total: list.length,
      };
    },
    mutate(vars: ReorderPinVars) {
      // Not awaited: the cancel and its revert happen inside this call, so the write
      // below lands on top and the cancelled refetch cannot overwrite it.
      void qc.cancelQueries({ queryKey: PINNED_KEY });
      const previous = optimisticListUpdate<PinnedItem>(qc, PINNED_KEY, (list) =>
        movePin(list, vars.id, vars.anchor),
      );
      mutate({ ...vars, previous });
    },
  };
}
