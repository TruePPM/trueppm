import { useRef, useState, type FormEvent } from 'react';
import { useCreateTask } from '@/hooks/useTaskMutations';
import { toast } from '@/components/Toast';
import { Button } from '@/components/Button';
import { parseDurationInput } from '../buildMode/EditableCell';
import { ROW_VOCABULARY } from '../rowVocabulary';

const INPUT_CLASS =
  'min-h-11 rounded-control border border-neutral-border bg-neutral-surface px-3 text-base text-neutral-text-primary placeholder:text-neutral-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary';

/**
 * Keyboard-lite fast capture for the phone Schedule (#1634): name, optional
 * duration, Enter, and the cursor is back in the name field for the next row.
 *
 * Sits above the list rather than at the foot so the on-screen keyboard never
 * covers it. Rows are created at the top level: a phone shows no persistent row
 * selection, so nesting under one would be invisible. The caller owns the
 * permission gate. Offline submits are refused with the text kept, because
 * offline writes are not queued on this surface (ADR-0348).
 */
export function MobileQuickAdd({ projectId }: { projectId: string }) {
  const createTask = useCreateTask(projectId);
  const [name, setName] = useState('');
  const [duration, setDuration] = useState('');
  const [status, setStatus] = useState('');
  const [problem, setProblem] = useState('');
  const [badDuration, setBadDuration] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      nameRef.current?.focus();
      return;
    }
    const days = duration.trim() ? parseDurationInput(duration) : 1;
    const invalid = days === null || days < 1;
    setBadDuration(invalid);
    if (invalid) {
      setProblem('Enter a duration of at least 1 day, such as 3d or 2w.');
      return;
    }
    if (!navigator.onLine) {
      setProblem("You're offline. Reconnect to add this.");
      return;
    }
    setProblem('');
    setStatus('');
    setName('');
    setDuration('');
    nameRef.current?.focus();
    // mutateAsync, not mutate: several adds can be in flight at once, and
    // mutate's per-call callbacks only fire for the latest one.
    createTask.mutateAsync({ name: trimmed, duration: days }).then(
      () => setStatus(`Added ${trimmed}`),
      () => {
        toast.error(`Couldn't add ${trimmed}. Try again.`);
        // Give the text back, unless the next row is already being typed.
        setName((current) => current || trimmed);
      },
    );
  };

  return (
    <form
      aria-label={ROW_VOCABULARY.quickAdd.formLabel}
      onSubmit={submit}
      noValidate
      className="flex-shrink-0 border-b border-neutral-border bg-neutral-surface px-4 py-2"
    >
      <div className="flex items-center gap-2">
        <input
          ref={nameRef}
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-label={ROW_VOCABULARY.quickAdd.nameLabel}
          placeholder={ROW_VOCABULARY.quickAdd.namePlaceholder}
          maxLength={512}
          autoComplete="off"
          enterKeyHint="next"
          className={`${INPUT_CLASS} min-w-0 flex-1`}
        />
        <input
          value={duration}
          onChange={(e) => setDuration(e.target.value)}
          aria-label="Duration"
          aria-invalid={badDuration || undefined}
          placeholder="1d"
          autoComplete="off"
          enterKeyHint="next"
          className={`${INPUT_CLASS} w-16 shrink-0`}
        />
        {/* preventDefault on pointer-down keeps the keyboard up across a tap. */}
        <Button
          type="submit"
          variant="secondary"
          onPointerDown={(e) => e.preventDefault()}
          className="min-h-11 min-w-11 shrink-0"
        >
          Add
        </Button>
      </div>
      {problem && (
        <p role="alert" className="mt-1 text-xs text-semantic-critical">
          {problem}
        </p>
      )}
      <p
        role="status"
        className={status ? 'mt-1 truncate text-xs text-neutral-text-secondary' : 'sr-only'}
      >
        {status}
      </p>
    </form>
  );
}
