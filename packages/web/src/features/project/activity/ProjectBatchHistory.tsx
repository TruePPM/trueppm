/**
 * The "Batches" sub-view of the project Activity tab (#3392, ADR-0810 amendment).
 *
 * A batch write used to be reversible only from the toast that followed it. This list
 * keeps the same undo in reach for as long as the server keeps its record. Every verdict
 * on a row (whether it can be undone, and why not) is the server's; nothing here reads
 * the caller's role.
 */

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { UndoIcon } from '@/components/Icons';
import { QueryErrorState } from '@/components/QueryErrorState';
import { RefusalAlert } from '@/components/dialog';
import { fieldLabel } from '@/features/schedule/activityFormat';
import { describeUndo, useUndoBatchOperation } from '@/hooks/useBatchOperations';
import { useDemoMode } from '@/hooks/useDemoMode';
import { DEMO_DISABLED_NOTE } from '@/lib/demoReadOnly';
import { formatRelative } from '@/lib/formatRelative';
import { describeWriteRefusal } from '@/lib/writeRefusal';
import { useProjectBatchOperations, type ProjectBatchOperation } from './useProjectBatchOperations';

const FOCUS_RING = 'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1';
/** 44px on a phone, compact beside a row on a wide screen. */
const ROW_BUTTON = `min-h-[44px] md:min-h-[32px] ${FOCUS_RING}`;

function tasks(count: number): string {
  return `${count} task${count === 1 ? '' : 's'}`;
}

/** Fields named before the rest collapse into "and N more". */
const MAX_FIELDS = 3;

/**
 * Kinds whose undo deletes tasks. A delete takes the task's whole subtree, so these also
 * keep an unchanged task that sits above one that stays, and their copy has to say so.
 */
function undoDeletes(kind: ProjectBatchOperation['kind']): boolean {
  return kind === 'paste' || kind === 'template' || kind === 'csv_import';
}

/** What the batch did, in one line. */
export function describeBatch(op: ProjectBatchOperation): string {
  switch (op.kind) {
    case 'paste':
      return `Pasted ${tasks(op.task_count)}`;
    case 'classification':
      return `Changed the classification of ${tasks(op.task_count)}`;
    case 'template':
      return `Applied the template “${op.label}”: ${tasks(op.task_count)}`;
    case 'csv_import': {
      const sourceName = op.label ? `“${op.label}”` : 'a spreadsheet';
      return `Imported ${sourceName}: ${tasks(op.task_count)}`;
    }
    case 'bulk_edit': {
      const names = op.changed_fields.map((f) => (f === 'owners' ? 'Owners' : fieldLabel(f)));
      const more = names.length - MAX_FIELDS;
      const list = names.slice(0, MAX_FIELDS).join(', ') + (more > 0 ? ` and ${more} more` : '');
      const listSuffix = list ? `: ${list}` : '';
      return `Edited ${tasks(op.task_count)}${listSuffix}`;
    }
  }
}

/** Where the batch stands now. Empty when a plain undo would reverse all of it. */
export function describeBatchState(op: ProjectBatchOperation): string {
  switch (op.undo_blocked_reason) {
    case 'already_undone': {
      const when = op.undone_at ? ` ${formatRelative(new Date(op.undone_at))}` : '';
      const kept = op.undo_result?.kept ?? 0;
      const keptSuffix = kept > 0 ? `, ${tasks(kept)} kept` : '';
      return `Undone${when}${keptSuffix}`;
    }
    case 'rows_changed': {
      const subject = op.task_count === 1 ? 'The task' : 'Every task';
      return undoDeletes(op.kind)
        ? `Nothing left to undo: ${subject.toLowerCase()} has changed since or has a task under it that stays`
        : `${subject} has changed since, so there is nothing left to undo`;
    }
    case 'forbidden':
      return 'Undoing this needs the Project Manager role';
    case 'project_archived':
      return 'The project is archived, so this can’t be undone';
    case 'not_completed':
      return 'This didn’t finish, so there is nothing to undo';
    case '':
      if (!op.would_keep_count) return '';
      return undoDeletes(op.kind)
        ? `${op.would_keep_count} of ${tasks(op.task_count)} will be kept: changed since, or above a task that stays`
        : `${op.would_keep_count} of ${tasks(op.task_count)} changed since and will be kept`;
  }
}

export function ProjectBatchHistory({ projectId }: { projectId: string | undefined }) {
  const q = useProjectBatchOperations(projectId);
  const { isDemoReadOnly } = useDemoMode();
  // One region for the list, mounted before it has anything to say: a row that announced
  // its own result would be inserted with its text, which some readers skip (rule 335).
  const [announcement, setAnnouncement] = useState('');
  const rows = q.data?.pages.flatMap((p) => p.results) ?? [];

  if (q.isLoading) {
    return (
      <div role="status" aria-label="Loading batches" className="divide-y divide-neutral-border">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} aria-hidden="true" className="px-4 py-3">
            <div className="h-4 w-2/3 rounded bg-neutral-surface-raised motion-safe:animate-pulse" />
          </div>
        ))}
      </div>
    );
  }
  // Only a list that never loaded is an error page: a failed refetch keeps its rows.
  if (q.isError && rows.length === 0) {
    return (
      <div className="px-4 py-4">
        <QueryErrorState
          variant="inline"
          message="Couldn't load batches."
          onRetry={() => void q.refetch()}
        />
      </div>
    );
  }

  return (
    <>
      <p role="status" className="sr-only" data-testid="batch-undo-announcement">
        {announcement}
      </p>
      {rows.length === 0 ? (
        <EmptyState
          icon={UndoIcon}
          title="No batches yet"
          description="When someone pastes rows, edits several tasks at once, applies a template, or imports a spreadsheet, it’s listed here so it can still be undone later."
        />
      ) : (
        <ul className="divide-y divide-neutral-border" data-testid="batch-list">
          {rows.map((op) => (
            <BatchRow
              key={`${op.kind}:${op.id}`}
              op={op}
              projectId={projectId ?? null}
              demoReadOnly={isDemoReadOnly}
              onUndone={setAnnouncement}
            />
          ))}
        </ul>
      )}
      {q.hasNextPage && (
        <div className="flex justify-center px-4 py-3">
          <Button
            variant="secondary"
            size="sm"
            className={ROW_BUTTON}
            aria-disabled={q.isFetchingNextPage}
            onClick={() => {
              if (!q.isFetchingNextPage) void q.fetchNextPage();
            }}
          >
            {q.isFetchingNextPage ? 'Loading…' : 'Show older'}
          </Button>
        </div>
      )}
    </>
  );
}

function BatchRow({
  op,
  projectId,
  demoReadOnly,
  onUndone,
}: {
  op: ProjectBatchOperation;
  projectId: string | null;
  demoReadOnly: boolean;
  onUndone: (message: string) => void;
}) {
  const undo = useUndoBatchOperation(projectId);
  // A batch can be weeks old here and there is no redo, so the undo asks once.
  const [confirming, setConfirming] = useState(false);
  const rowRef = useRef<HTMLLIElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  /** Each step replaces the button that has focus, so each says where focus goes next. */
  const nextFocus = useRef<'confirm' | 'undo' | 'row' | null>(null);
  useEffect(() => {
    const target = nextFocus.current;
    if (!target) return;
    nextFocus.current = null;
    const el = { confirm: confirmRef, undo: undoRef, row: rowRef }[target].current;
    (el ?? rowRef.current)?.focus();
  });

  const what = describeBatch(op);
  const offered = op.is_undoable && !undo.isSuccess;
  const canUndo = offered && !demoReadOnly;
  // The refetch replaces this with the server's own line; until then the reply says it.
  const state =
    undo.isSuccess && op.is_undoable
      ? describeUndo(undo.data.undo)
      : [describeBatchState(op), offered && demoReadOnly ? DEMO_DISABLED_NOTE : '']
          .filter(Boolean)
          .join('. ');
  const wipes = undoDeletes(op.kind);
  const affected = op.task_count - (op.would_keep_count ?? 0);

  const ask = (open: boolean) => {
    nextFocus.current = open ? 'confirm' : 'undo';
    setConfirming(open);
  };
  const run = () => {
    if (undo.isPending) return;
    undo.mutate(
      { kind: op.kind, id: op.id },
      {
        onSuccess: (data) => {
          nextFocus.current = 'row';
          setConfirming(false);
          onUndone(describeUndo(data.undo));
        },
        onError: () => {
          nextFocus.current = 'undo';
          setConfirming(false);
        },
      },
    );
  };

  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      aria-label={what}
      data-testid={`batch-row-${op.id}`}
      className={`px-4 py-3 ${FOCUS_RING}`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-60">
          <p className="break-words text-sm font-medium text-neutral-text-primary">{what}</p>
          <p className="mt-0.5 text-xs text-neutral-text-secondary">
            {op.applied_by && `${op.applied_by.display_name} · `}
            <time dateTime={op.created_at} className="tppm-mono">
              {formatRelative(new Date(op.created_at))}
            </time>
            {state && ` · ${state}`}
          </p>
        </div>
        {canUndo && !confirming && (
          <Button
            ref={undoRef}
            variant="secondary"
            size="sm"
            className={ROW_BUTTON}
            aria-label={`Undo: ${what}`}
            onClick={() => ask(true)}
          >
            Undo
          </Button>
        )}
        {canUndo && confirming && (
          <div
            role="group"
            aria-label="Confirm undo"
            className="flex flex-wrap items-center gap-2 text-xs text-neutral-text-primary"
          >
            <span id={`batch-confirm-${op.id}`}>
              {wipes
                ? `This removes ${tasks(affected)}.`
                : `This puts ${tasks(affected)} back as before.`}
            </span>
            <Button
              ref={confirmRef}
              variant={wipes ? 'danger' : 'primary'}
              size="sm"
              className={ROW_BUTTON}
              aria-describedby={`batch-confirm-${op.id}`}
              aria-disabled={undo.isPending}
              onClick={run}
            >
              {undo.isPending ? 'Undoing…' : 'Undo now'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={ROW_BUTTON}
              aria-disabled={undo.isPending}
              onClick={() => {
                if (!undo.isPending) ask(false);
              }}
            >
              Cancel
            </Button>
          </div>
        )}
      </div>
      <RefusalAlert
        persistent
        refusal={
          undo.isError ? describeWriteRefusal(undo.error, 'Couldn’t undo this batch.') : null
        }
        testId={`batch-undo-error-${op.id}`}
        className="mt-2"
      />
    </li>
  );
}
