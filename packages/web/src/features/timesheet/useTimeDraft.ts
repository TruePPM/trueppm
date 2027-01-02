/**
 * The draft of one typed time that saves itself: a timesheet cell, and each entry in a
 * cell's list (ADR-1810 §1-2). `TimeField` draws it.
 *
 * It saves on Enter, on leaving the field and when hours or minutes are picked. A bare
 * number that still needs a unit is never saved and stays typed; text that cannot be read
 * goes back to the saved value.
 */
import { useEffect, useRef, useState, type FocusEvent } from 'react';
import { formatMinutesAsHm, parseTypedTime } from '@/lib/parseHours';

interface TimeDraftOptions {
  /** The saved value. 0 shows as an empty field. */
  minutes: number;
  /** A blank field clears the value (a cell). Otherwise blank goes back to it (a list entry). */
  blankClears: boolean;
  /** Called with a new value, 0 to clear. */
  onSave: (minutes: number) => void;
  /** A typed value that still waited for hours or minutes when the field last went away. */
  initialDraft?: string;
}

export function useTimeDraft({ minutes, blankClears, onSave, initialDraft }: TimeDraftOptions) {
  const committed = minutes > 0 ? formatMinutesAsHm(minutes) : '';
  const [draft, setDraft] = useState(initialDraft ?? committed);
  const [editing, setEditing] = useState(false);
  // Typed since the last save. Without it, leaving a field after Enter would send again,
  // and would repeat a change the server had just refused.
  const typedSince = useRef(false);
  // Set when the blur that is about to happen must not save again.
  const skipBlur = useRef(false);
  const pending = parseTypedTime(draft).kind === 'question';

  // Follow the saved value (a refetch, an optimistic write) while nobody is typing. An
  // unanswered question stays.
  useEffect(() => {
    if (!editing && !pending) setDraft(committed);
  }, [committed, editing, pending]);

  function save(next: number) {
    typedSince.current = false;
    if (next !== minutes) onSave(next);
  }

  function commit() {
    if (!typedSince.current) return;
    const typed = parseTypedTime(draft);
    if (typed.kind === 'question') return;
    if (typed.kind === 'minutes') save(typed.minutes);
    else if (typed.kind === 'empty' && blankClears) save(0);
    else {
      typedSince.current = false;
      setDraft(committed);
    }
  }

  return {
    draft,
    /** A number waits for its unit, so nothing has been saved. */
    pending,
    editing,
    dirty: draft !== committed,
    change: (value: string) => {
      typedSince.current = true;
      setDraft(value);
    },
    /** A pick of hours or minutes: saved at once. */
    choose: save,
    commit,
    revert: () => {
      typedSince.current = false;
      setDraft(committed);
    },
    /**
     * Blur whatever in the field has focus. `skipSave` because the caller has just saved or
     * reverted, and `draft` in the blur handler is still the old one.
     */
    leave: (root: HTMLElement | null, skipSave: boolean) => {
      const focused = document.activeElement as HTMLElement | null;
      if (!focused || !root?.contains(focused)) return;
      skipBlur.current = skipSave;
      focused.blur();
    },
    /** Spread on the element around the field, so that a pick of a unit is not a blur. */
    wrapper: {
      onFocus: () => setEditing(true),
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (skipBlur.current) skipBlur.current = false;
        else commit();
        setEditing(false);
      },
    },
  };
}
