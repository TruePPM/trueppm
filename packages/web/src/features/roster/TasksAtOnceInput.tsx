/**
 * The capacity editor for a non-human on a project: a whole number of tasks at once.
 * Saves on blur or Enter, so typing "12" never writes 1 on the way.
 */
import { useId, useState } from 'react';
import { FOCUS_RING } from '@/components/page2/classes';

interface TasksAtOnceInputProps {
  value: number;
  onChange: (value: number) => void;
  isOverride: boolean;
}

export function TasksAtOnceInput({ value, onChange, isOverride }: TasksAtOnceInputProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const inputId = useId();
  const errorId = useId();

  function commit() {
    if (draft === null) return;
    const n = Number(draft);
    if (draft.trim() === '' || !Number.isInteger(n) || n < 0 || n > 99) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(null);
    if (n !== value) onChange(n);
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-sm font-medium text-neutral-text-primary">
          Tasks at once
        </label>
        {isOverride && (
          <span className="text-xs px-1.5 py-0.5 rounded border border-brand-primary/40 text-brand-primary">
            Project override
          </span>
        )}
      </div>
      <input
        id={inputId}
        type="number"
        inputMode="numeric"
        min={0}
        max={99}
        step={1}
        value={draft ?? String(value)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
        aria-invalid={invalid}
        aria-describedby={invalid ? errorId : undefined}
        className={`min-h-[44px] w-24 rounded border border-neutral-border bg-neutral-surface px-3 text-sm text-neutral-text-primary ${FOCUS_RING}`}
      />
      {invalid && (
        <p id={errorId} role="alert" className="text-xs text-semantic-critical">
          Enter a whole number from 0 to 99.
        </p>
      )}
    </div>
  );
}
