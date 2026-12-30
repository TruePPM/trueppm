import { useState } from 'react';
import { FOCUS_RING } from '@/components/page2/classes';
import type { InboxCopy } from '../inboxCopy';

/**
 * Quick capture for the backlog (#1973): type a title, press Enter, keep typing.
 * `onCapture` gets a `restore` to call when the create fails, which puts the text back
 * unless the next one is already being typed.
 */
export function BacklogCapture({
  enabled,
  copy,
  pending,
  onCapture,
  className,
}: {
  /** False renders nothing: the viewer cannot create a card here. */
  enabled: boolean;
  copy: InboxCopy;
  pending: boolean;
  onCapture: (name: string, restore: () => void) => void;
  className?: string;
}) {
  const [draft, setDraft] = useState('');
  if (!enabled) return null;
  return (
    <form
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        const name = draft.trim();
        if (!name || pending) return;
        setDraft('');
        onCapture(name, () => setDraft((current) => current || name));
      }}
    >
      <input
        type="text"
        data-board2-capture
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        // `readOnly`, not `disabled`: a disabled field is blurred and drops the caret
        // between two ideas (rule 411).
        readOnly={pending}
        placeholder={copy.capturePlaceholder}
        aria-label={copy.captureLabel}
        aria-keyshortcuts="Enter"
        className={`h-11 w-full rounded-md border border-p1-hairline bg-p1-surface-1 px-2 text-sm text-p1-text-1 placeholder:text-p1-text-2 read-only:cursor-progress md:h-9 ${FOCUS_RING}`}
      />
    </form>
  );
}
