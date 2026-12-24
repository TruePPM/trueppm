import { useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { PAGE_BUTTON } from '@/components/page2/classes';
import { ModalDialog } from '@/components/page2/ModalDialog';
import { SectionHeading } from '@/components/page2/PageTitle';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { extractValidationMessage } from '@/lib/apiError';
import { formatMoney } from '@/lib/formatMoney';
import { ExpenseDialog } from './ExpenseDialog';
import { CADENCES, categoryLabel, expenseWhen } from './expenseText';
import { useDeleteExpense, useExpenses, type Expense } from './useExpenses';

/** What tells one row from another when two share a category. */
function rowName(e: Expense): string {
  return [categoryLabel(e.category), e.note || expenseWhen(e)].filter(Boolean).join(', ');
}

/**
 * The project's expenses, beside the labor cost they are added to (ADR-1462). Rendered for
 * project Admin and above, who alone may read an amount. `readOnly` is an archived
 * project: the list still explains the total, and the server refuses every write.
 */
export function ExpensesPanel({
  projectId,
  currency,
  readOnly,
}: {
  projectId: string;
  currency: string;
  readOnly: boolean;
}) {
  const query = useExpenses(projectId);
  const remove = useDeleteExpense(projectId);
  const [editing, setEditing] = useState<Expense | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Expense | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const rows = query.data ?? [];
  const { tasks } = useScheduleTasks(projectId, { enabled: rows.some((e) => e.task !== null) });

  const confirmDelete = () => {
    if (!deleting) return;
    remove.mutate(deleting.id, {
      onSuccess: () => {
        setDeleting(null);
        // The button that opened the dialog went with its row.
        window.setTimeout(() => addRef.current?.focus(), 0);
      },
    });
  };

  return (
    <section
      aria-labelledby="ov2-expenses-h"
      className="flex flex-col gap-3"
      data-testid="overview2-expenses"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SectionHeading id="ov2-expenses-h">Expenses</SectionHeading>
        {!readOnly && (
          <Button
            ref={addRef}
            variant="secondary"
            size="lg"
            className={PAGE_BUTTON}
            onClick={() => setEditing('new')}
          >
            Add expense
          </Button>
        )}
      </div>
      {query.isLoading ? (
        <p role="status" className="m-0 text-sm text-p1-text-2">
          Loading expenses…
        </p>
      ) : query.isError ? (
        <QueryErrorState
          variant="inline"
          message="Expenses didn’t load"
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <p className="m-0 max-w-prose text-sm text-p1-text-2">
          No expenses yet. Record spend that isn’t someone’s time, such as a rental, a cloud bill or
          a license, and it counts in actual cost.
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0" aria-labelledby="ov2-expenses-h">
          {rows.map((e) => {
            const task = e.task ? tasks?.find((t) => t.id === e.task)?.name : undefined;
            const each =
              e.kind === 'recurring' ? CADENCES.find((c) => c.id === e.cadence)?.each : undefined;
            return (
              <li
                key={e.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-p1-hairline py-2"
              >
                <div className="min-w-0 flex-1 basis-52">
                  <div className="text-sm text-p1-text-1">{categoryLabel(e.category)}</div>
                  <div className="text-xs text-p1-text-2">{expenseWhen(e)}</div>
                  {task && <div className="text-xs text-p1-text-2">Task: {task}</div>}
                  {e.note && (
                    <div className="whitespace-pre-line break-words text-xs text-p1-text-2">
                      {e.note}
                    </div>
                  )}
                </div>
                {e.amount !== undefined && (
                  <div className="text-right">
                    <span className="font-mono text-sm tabular-nums text-p1-text-1">
                      {formatMoney(e.amount, currency)}
                    </span>
                    {each && <span className="text-xs text-p1-text-2"> {each}</span>}
                  </div>
                )}
                {!readOnly && (
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      size="lg"
                      className={PAGE_BUTTON}
                      aria-label={`Edit ${rowName(e)}`}
                      onClick={() => setEditing(e)}
                    >
                      Edit
                    </Button>
                    <Button
                      variant="secondary"
                      size="lg"
                      className={PAGE_BUTTON}
                      aria-label={`Delete ${rowName(e)}`}
                      onClick={() => {
                        remove.reset();
                        setDeleting(e);
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {editing !== null && (
        <ExpenseDialog
          projectId={projectId}
          expense={editing === 'new' ? null : editing}
          currency={currency}
          onClose={() => setEditing(null)}
        />
      )}
      <ModalDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        busy={remove.isPending}
        title="Delete this expense?"
        description={
          deleting
            ? `${rowName(deleting)}. It stops counting in actual cost, for past dates too. You can’t undo this.`
            : undefined
        }
        footer={
          <>
            <Button
              variant="secondary"
              size="lg"
              className={PAGE_BUTTON}
              onClick={() => setDeleting(null)}
              disabled={remove.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="lg"
              className={PAGE_BUTTON}
              onClick={confirmDelete}
              disabled={remove.isPending}
            >
              {remove.isPending ? 'Deleting…' : 'Delete expense'}
            </Button>
          </>
        }
      >
        {remove.isError && (
          <p role="alert" className="m-0 text-sm text-p1-critical">
            <span aria-hidden="true">✕ </span>
            Not deleted. {extractValidationMessage(remove.error, 'The server didn’t answer.')}
          </p>
        )}
      </ModalDialog>
    </section>
  );
}
