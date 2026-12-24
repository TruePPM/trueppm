import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { UnsavedChangesDialog } from '@/components/dialog/UnsavedChangesDialog';
import { useUnsavedChangesGuard } from '@/components/dialog/useUnsavedChangesGuard';
import { DateFormatEcho } from '@/components/DateFormatEcho';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { ModalDialog } from '@/components/page2/ModalDialog';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { extractValidationMessage } from '@/lib/apiError';
import { CADENCES, CATEGORIES, categoryLabel } from './expenseText';
import { useSaveExpense, type Expense, type ExpenseWrite } from './useExpenses';

/** Mirrors the server field: up to 12 whole digits and 2 decimals, never negative. */
const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;

interface Draft {
  category: string;
  kind: Expense['kind'];
  amount: string;
  date: string;
  start: string;
  end: string;
  cadence: string;
  task: string;
  note: string;
}

type DraftErrors = Partial<Record<keyof Draft, string>>;

function draftOf(expense: Expense | null): Draft {
  return {
    category: expense?.category ?? 'other',
    kind: expense?.kind ?? 'one_time',
    amount: expense?.amount ?? '',
    date: expense?.date ?? '',
    start: expense?.start ?? '',
    end: expense?.end ?? '',
    cadence: expense?.cadence || 'monthly',
    task: expense?.task ?? '',
    note: expense?.note ?? '',
  };
}

function validate(d: Draft): DraftErrors {
  const errors: DraftErrors = {};
  if (!AMOUNT.test(d.amount.trim())) errors.amount = 'Enter an amount such as 1200 or 1200.50.';
  if (d.kind === 'one_time') {
    if (!d.date) errors.date = 'Pick the day it is spent.';
    return errors;
  }
  if (!d.start) errors.start = 'Pick the first day it is spent.';
  if (!d.end) errors.end = 'Pick the last day it can be spent.';
  // ISO dates sort as text.
  else if (d.start && d.end < d.start) errors.end = 'The end must be on or after the start.';
  return errors;
}

/** The fields this kind of expense has. The server clears the other kind's dates itself. */
function bodyOf(d: Draft): ExpenseWrite {
  const shared = {
    category: d.category,
    kind: d.kind,
    amount: d.amount.trim(),
    task: d.task || null,
    note: d.note.trim(),
  };
  return d.kind === 'one_time'
    ? { ...shared, date: d.date }
    : { ...shared, start: d.start, end: d.end, cadence: d.cadence };
}

/**
 * Only what differs from the stored row. Sending the rest back would fail an edit to the
 * amount when the linked task has since been deleted, because the server refuses a write
 * that names a deleted task.
 */
function changesTo(expense: Expense, body: ExpenseWrite): ExpenseWrite {
  return Object.fromEntries(
    Object.entries(body).filter(([key, value]) => expense[key as keyof Expense] !== value),
  );
}

const CONTROL = `h-11 w-full rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 text-base text-p1-text-1 aria-invalid:border-p1-critical ${FOCUS_RING}`;

function Field({
  label,
  error,
  children,
}: {
  label: string;
  error?: string;
  children: (ids: { id: string; describedBy?: string; invalid?: true }) => ReactNode;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs text-p1-text-2">
        {label}
      </label>
      {children({
        id,
        describedBy: error ? errorId : undefined,
        invalid: error ? true : undefined,
      })}
      {error && (
        <p id={errorId} className="m-0 text-xs text-p1-critical">
          <span aria-hidden="true">✕ </span>
          {error}
        </p>
      )}
    </div>
  );
}

export interface ExpenseDialogProps {
  projectId: string;
  /** The row being edited, or null to add one. */
  expense: Expense | null;
  currency: string;
  onClose: () => void;
}

/** Add or edit one expense. Mount it per edit: the draft starts from `expense`. */
export function ExpenseDialog({ projectId, expense, currency, onClose }: ExpenseDialogProps) {
  const [initial] = useState(() => draftOf(expense));
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const formId = useId();
  const save = useSaveExpense(projectId);
  const online = useOnlineStatus();
  const { tasks } = useScheduleTasks(projectId);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const { requestClose, guardOpen, keepEditing, discard } = useUnsavedChangesGuard({
    dirty,
    onClose,
    escapeToClose: false, // The dialog's own focus trap routes Escape to onClose.
  });
  const errors = submitted ? validate(draft) : {};

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    save.reset();
  };

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!online || save.isPending) return;
    setSubmitted(true);
    const found = validate(draft);
    const first = Object.keys(found)[0];
    if (first) {
      // Put the person on the field the message is about.
      e.currentTarget.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
      return;
    }
    const body = bodyOf(draft);
    const changes = expense ? changesTo(expense, body) : body;
    if (expense && Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    save.mutate({ id: expense?.id ?? null, body: changes }, { onSuccess: onClose });
  };

  if (guardOpen) {
    return <UnsavedChangesDialog onKeepEditing={keepEditing} onDiscard={discard} />;
  }

  const dateField = (key: 'date' | 'start' | 'end', label: string) => (
    <Field label={label} error={errors[key]}>
      {(ids) => (
        <>
          <input
            id={ids.id}
            name={key}
            type="date"
            value={draft[key]}
            onChange={(e) => set(key, e.target.value)}
            aria-invalid={ids.invalid}
            aria-describedby={ids.describedBy}
            className={CONTROL}
          />
          <DateFormatEcho value={draft[key]} />
        </>
      )}
    </Field>
  );

  return (
    <ModalDialog
      open
      onClose={requestClose}
      busy={save.isPending}
      title={expense ? 'Edit expense' : 'Add expense'}
      description="Money the project spends that is not someone’s time."
      footer={
        <>
          <Button
            variant="secondary"
            size="lg"
            className={PAGE_BUTTON}
            onClick={requestClose}
            disabled={save.isPending}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            size="lg"
            className={PAGE_BUTTON}
            disabled={save.isPending || !online}
          >
            {save.isPending ? 'Saving…' : 'Save expense'}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="flex flex-col gap-3">
        <Field label="Category">
          {(ids) => (
            <select
              id={ids.id}
              value={draft.category}
              onChange={(e) => set('category', e.target.value)}
              className={CONTROL}
            >
              {CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
              {!CATEGORIES.some((c) => c.id === initial.category) && (
                <option value={initial.category}>{categoryLabel(initial.category)}</option>
              )}
            </select>
          )}
        </Field>
        <fieldset className="m-0 border-0 p-0">
          <legend className="p-0 text-xs text-p1-text-2">How often</legend>
          <div className="flex flex-wrap gap-x-6">
            {(
              [
                ['one_time', 'One time'],
                ['recurring', 'Recurring'],
              ] as const
            ).map(([kind, label]) => (
              <label
                key={kind}
                className="flex min-h-[44px] items-center gap-2 text-sm text-p1-text-1"
              >
                <input
                  type="radio"
                  name="kind"
                  value={kind}
                  checked={draft.kind === kind}
                  onChange={() => set('kind', kind)}
                  className={FOCUS_RING}
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <Field
          label={
            draft.kind === 'recurring' ? `Amount each time (${currency})` : `Amount (${currency})`
          }
          error={errors.amount}
        >
          {(ids) => (
            <input
              id={ids.id}
              name="amount"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={draft.amount}
              onChange={(e) => set('amount', e.target.value)}
              aria-invalid={ids.invalid}
              aria-describedby={ids.describedBy}
              className={`${CONTROL} text-right font-mono tabular-nums`}
            />
          )}
        </Field>
        {draft.kind === 'one_time' ? (
          dateField('date', 'Date')
        ) : (
          <>
            <Field label="Repeats">
              {(ids) => (
                <select
                  id={ids.id}
                  value={draft.cadence}
                  onChange={(e) => set('cadence', e.target.value)}
                  className={CONTROL}
                >
                  {CADENCES.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {dateField('start', 'First date')}
              {dateField('end', 'Last date')}
            </div>
          </>
        )}
        <Field label="Task (optional)">
          {(ids) => (
            <select
              id={ids.id}
              value={draft.task}
              onChange={(e) => set('task', e.target.value)}
              className={CONTROL}
            >
              <option value="">No task</option>
              {/* The list is still loading, or the linked task has been deleted. */}
              {initial.task && !tasks?.some((t) => t.id === initial.task) && (
                <option value={initial.task}>The task it is linked to now</option>
              )}
              {(tasks ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Note (optional)">
          {(ids) => (
            <textarea
              id={ids.id}
              rows={2}
              value={draft.note}
              onChange={(e) => set('note', e.target.value)}
              className={`${CONTROL} h-auto py-2`}
            />
          )}
        </Field>
        {!online && (
          <p role="status" className="m-0 text-sm text-p1-text-2">
            You’re offline. Reconnect to save this expense.
          </p>
        )}
        {save.isError && (
          <p role="alert" className="m-0 text-sm text-p1-critical">
            <span aria-hidden="true">✕ </span>
            Expense not saved. {extractValidationMessage(save.error, 'The server didn’t answer.')}
          </p>
        )}
      </form>
    </ModalDialog>
  );
}
