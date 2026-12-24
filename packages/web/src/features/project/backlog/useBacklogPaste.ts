/**
 * Paste-many for the product backlog (#2917): one clipboard line per item, sent as
 * a single `tasks/bulk/` batch and reported through the schedule's paste receipt.
 *
 * Unlike the schedule's `usePasteMany`, rows are flat: only the first tab-separated
 * cell is read (the title), and indentation is not turned into hierarchy — backlog
 * grouping is by epic, not by outline depth.
 */

import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from '@/components/Toast';
import { useUndoPasteManyOperation, describeUndo } from '@/hooks/useBatchOperations';
import { useBulkCreateTasks } from '@/hooks/useTaskMutations';
import { formatDrfErrorSummary } from '@/lib/apiError';
import type { PasteSummary } from '@/features/schedule/buildMode/pasteMany/buildPasteOperations';
import { parsePastedText } from '@/features/schedule/buildMode/pasteMany/parsePastedText';
import type { QuickAddType } from './quickAddTypes';
import { productBacklogKeys } from './hooks/useProductBacklog';

/** Mirrors the server's `TASK_BULK_MAX_OPERATIONS`. */
export const BACKLOG_PASTE_MAX_ROWS = 500;

/** A first line that is only a column title is a header, not an item. Exact match on
 *  purpose: a keyword search would swallow a story such as "Name the release". */
const HEADER_CELLS = new Set(['name', 'title', 'story', 'summary']);

export interface BacklogPasteReceipt {
  summary: PasteSummary;
  operationId: string | null;
  canUndo: boolean | undefined;
}

export function useBacklogPaste(projectId: string | undefined) {
  const qc = useQueryClient();
  const bulkCreate = useBulkCreateTasks(projectId ?? null, 'paste');
  const undoOperation = useUndoPasteManyOperation(projectId ?? null);
  const [receipt, setReceipt] = useState<BacklogPasteReceipt | null>(null);

  const refresh = useCallback(
    () => void qc.invalidateQueries({ queryKey: productBacklogKeys.root(projectId) }),
    [qc, projectId],
  );

  /** Returns true when the text was a multi-line paste and has been taken over. */
  const handlePaste = useCallback(
    (text: string, type: QuickAddType): boolean => {
      let rows = parsePastedText(text);
      if (rows.length < 2) return false;
      const header = HEADER_CELLS.has(rows[0]?.cells[0]?.toLowerCase() ?? '') ? rows[0] : null;
      if (header) rows = rows.slice(1);
      const named = rows.filter((r) => r.cells[0]);
      if (named.length === 0) {
        toast.error("Nothing to paste — every row's title cell was blank.");
        return true;
      }
      if (named.length > BACKLOG_PASTE_MAX_ROWS) {
        toast.error(`Paste at most ${BACKLOG_PASTE_MAX_ROWS} rows at a time.`);
        return true;
      }
      const extraColumns = Math.max(...named.map((r) => r.cells.length)) - 1;
      bulkCreate.mutate(
        named.map((r) => ({
          op: 'create' as const,
          id: crypto.randomUUID(),
          data: { name: r.cells[0], type, status: 'BACKLOG' },
        })),
        {
          onSuccess: (res) => {
            refresh();
            const created = res.applied.filter((entry) => entry.op === 'create').length;
            const refused = res.rejected.length;
            if (refused > 0) {
              toast.error(
                `${refused} row${refused === 1 ? ' was' : 's were'} not added: ${res.rejected[0]?.message}`,
              );
            }
            if (created === 0) return;
            setReceipt({
              summary: {
                rowCount: created,
                levelCount: 1,
                matchedFields: [],
                ignoredColumnCount: extraColumns,
                ignoredColumnNames: header?.cells.slice(1).filter(Boolean) ?? [],
                needsDurationCount: 0,
                unmatchedOwnerCount: 0,
                ambiguousOwnerCount: 0,
                droppedEstimateCount: 0,
                estimatesRestricted: false,
              },
              operationId: res.operation_id,
              canUndo: res.can_undo,
            });
          },
          onError: (err) =>
            toast.error(formatDrfErrorSummary(err, "Couldn't paste those rows — try again.")),
        },
      );
      return true;
    },
    [bulkCreate, refresh],
  );

  const undo = useCallback(() => {
    // Only on an affirmative server verdict (web rule 373) — the undo endpoint is Admin+.
    if (!receipt?.operationId || receipt.canUndo !== true || undoOperation.isPending) return;
    undoOperation.mutate(receipt.operationId, {
      onSuccess: (data) => {
        refresh();
        setReceipt(null);
        if (data.undo.kept > 0) toast.info(describeUndo(data.undo));
      },
      onError: (err) =>
        toast.error(formatDrfErrorSummary(err, "Couldn't undo the paste — try again.")),
    });
  }, [receipt, undoOperation, refresh]);

  const keep = useCallback(() => setReceipt(null), []);

  return {
    handlePaste,
    receipt,
    undo,
    keep,
    isUndoing: undoOperation.isPending,
    isPasting: bulkCreate.isPending,
  };
}
