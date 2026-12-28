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

/**
 * Move one pin, optimistically.
 *
 * Moves are queued (`scope`), because pressing Move up three times sends three requests
 * whose anchors only make sense in order. While later moves wait, an earlier answer is
 * not written back: it would undo on screen what the person has already done.
 */
export function useReorderPin() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: REORDER_KEY,
    scope: { id: 'pin-reorder' },
    mutationFn: async ({ id, anchor }: ReorderPinVars) => {
      const res = await apiClient.post<PinnedItem[]>('/me/pinned/reorder/', { id, ...anchor });
      return res.data;
    },
    onMutate: async ({ id, anchor }) => {
      await qc.cancelQueries({ queryKey: PINNED_KEY });
      return {
        previous: optimisticListUpdate<PinnedItem>(qc, PINNED_KEY, (list) =>
          movePin(list, id, anchor),
        ),
      };
    },
    onSuccess: (data) => {
      if (isLastMove(qc) && Array.isArray(data)) qc.setQueryData(PINNED_KEY, data);
    },
    onError: (_err, { name }, context) => {
      if (isLastMove(qc) && context?.previous) qc.setQueryData(PINNED_KEY, context.previous);
      // Refetch as well: with several moves in flight the snapshot can hold an earlier
      // move that also failed.
      void qc.invalidateQueries({ queryKey: PINNED_KEY });
      toast.error(`Couldn't move ${name} — try again.`);
    },
  });
}
