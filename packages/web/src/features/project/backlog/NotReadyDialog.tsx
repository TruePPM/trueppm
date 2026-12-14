/**
 * Advisory Definition-of-Ready check at sprint commit (#2699). It never blocks:
 * enforcement is not an OSS behavior, the team decides. Portaled out of the
 * backlog row, and it keeps its pointer and activation-key events from reaching
 * that row (React bubbles them through portals, and the row opens the story).
 */
import { createPortal } from 'react-dom';

import { Button } from '@/components/Button';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { blockerSummary } from '@/lib/dorBlockers';

interface Props {
  storyName: string;
  sprintLabel: string;
  blockers: string[] | undefined;
  onCancel: () => void;
  onConfirm: () => void;
}

export function NotReadyDialog({ storyName, sprintLabel, blockers, onCancel, onConfirm }: Props) {
  const trapRef = useFocusTrap<HTMLDivElement>(true, onCancel);
  const reasons = blockerSummary(blockers);
  return createPortal(
    <div
      role="presentation"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-neutral-overlay motion-safe:animate-scrim-fade"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onCancel();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      }}
    >
      <div
        ref={trapRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="not-ready-title"
        aria-describedby="not-ready-body"
        tabIndex={-1}
        className="bg-neutral-surface border border-neutral-border rounded-card w-full max-w-sm mx-4 p-5 text-left motion-safe:animate-modal-scale-in focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
      >
        <h2 id="not-ready-title" className="text-sm font-semibold text-neutral-text-primary mb-2">
          This story isn’t marked Ready
        </h2>
        <p id="not-ready-body" className="text-xs text-neutral-text-secondary mb-4 break-words">
          {storyName} has not passed the Definition of Ready
          {reasons ? `: ${reasons}.` : '.'} You can still add it to {sprintLabel}.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={onConfirm}>
            Add anyway
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
