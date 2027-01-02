import {
  Fragment,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentPropsWithRef,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { FOCUS_RING } from '@/components/page2/classes';
import { formatMinutesAsHm, parseTypedTime } from '@/lib/parseHours';

type TimeFieldProps = Omit<
  ComponentPropsWithRef<'input'>,
  'value' | 'onChange' | 'type' | 'inputMode' | 'className'
> & {
  /** The typed text. The parent owns it and derives what can be saved with `parseTypedTime`. */
  value: string;
  onChange: (value: string) => void;
  /** The accessible name, shown above the field unless `hideLabel`. */
  label?: string;
  hideLabel?: boolean;
  /** Timesheet cell layout: a narrow field with the choices beside it and no visible read-back. */
  compact?: boolean;
  /** The person picked hours or minutes. Called after `onChange`, so a cell can commit at once. */
  onChoose?: (minutes: number) => void;
  /** Controls on the input's own line, such as the day list's stepper. Compact layout only. */
  before?: ReactNode;
  after?: ReactNode;
  /**
   * Wraps the question, its choices and a refusal in one element with this class, so a
   * grid cell can float them together without stretching its row.
   */
  asideClassName?: string;
};

const REFUSALS = {
  unreadable: 'Type a time like 1:30, 1.5 or 90m.',
  over_a_day: 'More than 24:00 can’t be logged on one day.',
};

const CHOICE = `min-h-[44px] flex-1 whitespace-nowrap rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 ${FOCUS_RING}`;

function inWords(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? 'hour' : 'hours'}`);
  if (minutes > 0 || hours === 0) parts.push(`${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`);
  return parts.join(' ');
}

/**
 * The typed time field (ADR-1810 §1–2), shared by the log time form, the phone's
 * whole-day list and the timesheet cells.
 *
 * It reads the value back in words, and for a bare number over 10 asks hours or
 * minutes. A choice rewrites the text as `h:mm`, so the text stays the only state:
 * until then `parseTypedTime(value)` is a `question` and a parent has nothing to save.
 */
export function TimeField({
  value,
  onChange,
  label = 'Time',
  hideLabel = false,
  compact = false,
  onChoose,
  before,
  after,
  asideClassName,
  id,
  onBlur,
  onKeyDown,
  'aria-describedby': describedBy,
  ...inputProps
}: TimeFieldProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const readBackId = `${inputId}-read-back`;
  const questionId = `${inputId}-question`;
  const refusalId = `${inputId}-refusal`;
  const rootRef = useRef<HTMLDivElement>(null);
  // True once the person leaves the field or presses Enter, so a half-typed `1:` is
  // not called wrong. Over a day needs no wait: typing more cannot bring it back.
  const [settled, setSettled] = useState(false);

  const parsed = parseTypedTime(value);
  const readBack = parsed.kind === 'minutes' ? `= ${inWords(parsed.minutes)}` : '';
  const question = parsed.kind === 'question' ? parsed : null;
  const refusal =
    parsed.kind === 'refused' && (settled || parsed.reason === 'over_a_day')
      ? REFUSALS[parsed.reason]
      : null;
  const stepped = Boolean(before || after);
  const Aside = asideClassName ? 'div' : Fragment;
  // Narrow enough to sit between two steppers, and wide enough for "24:00".
  const size =
    before || after ? 'w-16 px-1 text-center' : compact ? 'w-20 px-3' : 'w-full pl-3 pr-44';

  const description = [
    readBack && readBackId,
    question && questionId,
    refusal && refusalId,
    describedBy,
  ]
    .filter(Boolean)
    .join(' ');

  const choose = (minutes: number) => {
    // The buttons unmount with the question, so put focus back before a parent moves it on.
    rootRef.current?.querySelector('input')?.focus();
    onChange(formatMinutesAsHm(minutes));
    onChoose?.(minutes);
  };

  return (
    <div
      ref={rootRef}
      // A stepped field sits at a row's end, and stays there when the choices wrap under it.
      className={
        compact ? `flex flex-wrap items-center ${stepped ? 'justify-end' : ''}` : undefined
      }
    >
      <label
        htmlFor={inputId}
        className={hideLabel ? 'sr-only' : 'mb-1 block text-xs text-p1-text-2'}
      >
        {label}
      </label>
      {before}
      <div className="relative">
        <input
          {...inputProps}
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={value}
          onChange={(event: ChangeEvent<HTMLInputElement>) => {
            setSettled(false);
            onChange(event.target.value);
          }}
          onBlur={(event: FocusEvent<HTMLInputElement>) => {
            setSettled(true);
            onBlur?.(event);
          }}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (event.key === 'Enter') setSettled(true);
            onKeyDown?.(event);
          }}
          aria-invalid={refusal ? true : inputProps['aria-invalid']}
          aria-describedby={description || undefined}
          className={`h-11 rounded-md border border-p1-hairline-strong bg-p1-surface-1 font-mono text-base tabular-nums text-p1-text-1 placeholder:text-p1-text-2 aria-invalid:border-p1-risk ${size} ${FOCUS_RING}`}
        />
        <span
          id={readBackId}
          aria-live="polite"
          className={
            compact
              ? 'sr-only'
              : 'pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-p1-text-2'
          }
        >
          {readBack}
        </span>
      </div>
      {after}
      <Aside {...(asideClassName ? { className: asideClassName } : {})}>
        {/* Always mounted: a live region inserted with its text is not reliably announced. */}
        <div aria-live="polite" className={compact && refusal ? 'basis-full' : undefined}>
          {question && (
            <p
              id={questionId}
              className={compact ? 'sr-only' : 'mt-2 text-sm font-semibold text-p1-text-1'}
            >
              {question.hoursFit
                ? 'Is that hours or minutes?'
                : `${question.amount} hours is more than a day. Did you mean minutes?`}
            </p>
          )}
          {refusal && (
            <p id={refusalId} className="mt-2 text-sm text-p1-risk-text">
              {refusal}
            </p>
          )}
        </div>
        {question && (
          <div
            role="group"
            aria-labelledby={questionId}
            className={compact ? 'ml-2 flex gap-2' : 'mt-2 flex gap-2'}
          >
            {[
              { unit: 'minutes', minutes: question.amount },
              ...(question.hoursFit ? [{ unit: 'hours', minutes: question.amount * 60 }] : []),
            ].map((choice) => (
              <button
                key={choice.unit}
                type="button"
                disabled={inputProps.disabled}
                // Keeps focus in the field on a pointer pick, so a cell's blur does not fire first.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(choice.minutes)}
                className={CHOICE}
              >
                {question.amount} {choice.unit}
              </button>
            ))}
          </div>
        )}
      </Aside>
    </div>
  );
}
