import { useEffect, useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { extractValidationMessage } from '@/lib/apiError';
import { formatHours, formatMoney } from '@/lib/formatMoney';
import { useRatePreview, useSaveRate, type RateChange, type RateRow } from './useRates';

/** Mirrors the server field: up to 10 whole digits and 2 decimals, never negative. */
const AMOUNT = /^\d{1,10}(\.\d{1,2})?$/;
const PREVIEW_DELAY_MS = 300;

/** Compares two amounts as text, so "85" and "85.00" are the same rate. */
function normalize(value: string): string {
  const [whole, fraction = ''] = value.split('.');
  return `${whole.replace(/^0+(?=\d)/, '')}.${fraction.padEnd(2, '0')}`;
}

/**
 * What the change does, in words, before it is saved. Every number is from the
 * server's dry run. There is one current rate and no history, so a new rate re-prices
 * hours already logged; the sentence says so rather than implying a start date.
 */
function consequence(name: string, change: RateChange): string {
  const { currency, cost_rate_after: after, total_hours: hours, total_delta: delta } = change;
  const rate = after === null ? null : `${formatMoney(after, currency)}/h`;
  const sentences: string[] = [];
  if (Number(hours) === 0) {
    sentences.push(
      rate === null
        ? `${name} has no logged hours, so no cost changes.`
        : `${name} has no logged hours yet. Hours they log will cost ${rate}.`,
    );
  } else {
    sentences.push(
      rate === null
        ? `Saving leaves all ${formatHours(hours)} of ${name}’s logged hours without a price.`
        : `Saving costs all ${formatHours(hours)} of ${name}’s logged hours at ${rate}, past and future.`,
    );
    const amount = formatMoney(delta.replace('-', ''), currency);
    sentences.push(
      Number(delta) === 0
        ? 'Cost to date doesn’t change.'
        : delta.startsWith('-')
          ? `Takes ${amount} off cost to date.`
          : `Adds ${amount} to cost to date.`,
    );
  }
  const left = change.missing_rate_count_after;
  sentences.push(
    left === 0
      ? 'Everyone in the Directory will have a rate.'
      : `${left} in the Directory will ${rate === null ? '' : 'still '}have no rate.`,
  );
  return sentences.join(' ');
}

export interface RateEditorProps {
  row: RateRow;
  currency: string;
  onCancel: () => void;
  onSaved: (change: RateChange) => void;
}

/**
 * One rate, previewed then saved. The same form sits in the table row on desktop and
 * in the sheet on a phone. Save stays off until the preview for exactly the amount in
 * the box has arrived: nobody re-prices past hours without having been told.
 */
export function RateEditor({ row, currency, onCancel, onSaved }: RateEditorProps) {
  const current = row.cost_rate ?? null;
  const [text, setText] = useState(current ?? '');
  const [settled, setSettled] = useState(text);
  const save = useSaveRate();
  const online = useOnlineStatus();
  const inputId = useId();
  const messageId = useId();

  const value = text.trim();
  const valid = value === '' || AMOUNT.test(value);
  const costRate = value === '' ? null : value;
  const unchanged =
    costRate === null || current === null
      ? costRate === current
      : valid && normalize(costRate) === normalize(current);
  const canPreview = valid && !unchanged && online;

  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value]);

  const preview = useRatePreview(row.id, costRate, canPreview && settled === value);
  const change = canPreview && settled === value ? preview.data : undefined;
  const canSave = change !== undefined && !preview.isFetching && !save.isPending;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (canSave) save.mutate({ id: row.id, costRate }, { onSuccess: onSaved });
  };

  let message = 'Type a rate to see what it changes.';
  if (!online) message = 'You’re offline. Reconnect to change a rate.';
  else if (!valid) message = 'Enter an amount such as 85 or 85.50.';
  else if (unchanged && current !== null)
    message = 'This is the current rate. Clear the box to remove it.';
  else if (change) message = consequence(row.name, change);
  else if (canPreview && !preview.isError) message = 'Checking what this changes…';

  return (
    // Escape is a shortcut for the Cancel button, from anywhere in the form.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      onSubmit={submit}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !save.isPending) {
          e.stopPropagation();
          onCancel();
        }
      }}
      aria-label={`Rate for ${row.name}`}
      className="flex min-w-0 flex-col gap-2"
    >
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={inputId} className="text-xs text-p1-text-2">
            Hourly rate ({currency})
          </label>
          <input
            id={inputId}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            // The person asked to edit this one field by opening the editor.
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            value={text}
            readOnly={save.isPending}
            onChange={(e) => {
              setText(e.target.value);
              save.reset();
            }}
            aria-invalid={!valid || undefined}
            aria-describedby={messageId}
            className={`h-11 w-36 rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 text-right font-mono text-base tabular-nums text-p1-text-1 ${FOCUS_RING}`}
          />
        </div>
        <Button type="submit" size="lg" className={PAGE_BUTTON} disabled={!canSave}>
          {save.isPending ? 'Saving…' : 'Save rate'}
        </Button>
        <Button
          variant="secondary"
          size="lg"
          className={PAGE_BUTTON}
          onClick={onCancel}
          disabled={save.isPending}
        >
          Cancel
        </Button>
      </div>
      <p
        id={messageId}
        role="status"
        data-testid="rate-consequence"
        className="m-0 max-w-prose text-sm text-p1-text-2"
      >
        {message}
      </p>
      {canPreview && preview.isError && (
        <p role="alert" className="m-0 text-sm text-p1-critical">
          <span aria-hidden="true">✕ </span>
          Couldn’t check this rate.{' '}
          {extractValidationMessage(preview.error, 'The server didn’t answer.')}{' '}
          <button
            type="button"
            onClick={() => void preview.refetch()}
            className={`min-h-[44px] rounded underline ${FOCUS_RING}`}
          >
            Try again
          </button>
        </p>
      )}
      {save.isError && (
        <p role="alert" className="m-0 text-sm text-p1-critical">
          <span aria-hidden="true">✕ </span>
          Rate not saved. {extractValidationMessage(save.error, 'The server didn’t answer.')}
        </p>
      )}
    </form>
  );
}
