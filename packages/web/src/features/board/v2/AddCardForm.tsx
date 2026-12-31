import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';

export interface NewCard {
  name: string;
  /** The phase to file it under, or null for no phase. */
  phaseId: string | null;
}

const FIELD = `h-9 rounded-md border border-p1-hairline bg-p1-surface-1 px-2 text-sm text-p1-text-1 max-md:h-11 ${FOCUS_RING}`;

/**
 * Names a new card and says which phase it goes in. The picker is here and not only on the
 * lane headers because a phase with no cards has no lane to press.
 */
export function AddCardForm({
  nameLabel,
  submitLabel,
  phases,
  initialPhaseId,
  initialName = '',
  takeFocus = true,
  onSubmit,
  onCancel,
}: {
  nameLabel: string;
  submitLabel: string;
  /** Empty when there is no phase to choose, which leaves the picker out. */
  phases: readonly { id: string; name: string }[];
  initialPhaseId: string | null;
  initialName?: string;
  /** False when the form comes back by itself and the person has moved on (rule 457). */
  takeFocus?: boolean;
  onSubmit: (card: NewCard) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [picked, setPicked] = useState(initialPhaseId);
  const input = useRef<HTMLInputElement>(null);
  // A phase can be deleted while the form is open; never file under one that is gone.
  const phaseId = phases.some((p) => p.id === picked) ? picked : null;
  useEffect(() => {
    const opener = document.activeElement;
    if (takeFocus) input.current?.focus();
    // The form unmounts on submit and on cancel; hand focus back to what opened it.
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
    // Mount only: focus is taken, or left alone, as the form appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    // Escape bubbles here from either field.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      aria-label="Add card"
      className="flex flex-wrap items-center gap-2"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        onCancel();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) onSubmit({ name: name.trim(), phaseId });
      }}
    >
      <input
        ref={input}
        aria-label={nameLabel}
        value={name}
        onChange={(e) => setName(e.target.value)}
        className={`min-w-0 flex-1 ${FIELD}`}
      />
      {phases.length > 0 && (
        <select
          aria-label="Phase"
          value={phaseId ?? ''}
          onChange={(e) => setPicked(e.target.value || null)}
          className={`min-w-0 max-w-[16rem] ${FIELD}`}
        >
          <option value="">No phase</option>
          {phases.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      )}
      <Button size="sm" type="submit" className={PAGE_BUTTON}>
        {submitLabel}
      </Button>
    </form>
  );
}
