import { useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { ChangesetSheet } from './ChangesetSheet';

/**
 * Opens the decision sheet from the Baselines surfaces (#4813). There is one sheet: with
 * no open changes it is the Rebaseline dialog, and with some it lists them, so this
 * button cannot be used to skip their reasons.
 */
export function RebaselineButton({
  projectId,
  currentRole,
  onSheetOpenChange,
}: {
  projectId: string;
  currentRole: number | null;
  /** A host with its own focus trap yields it while the sheet is open. */
  onSheetOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const set = (next: boolean) => {
    setOpen(next);
    onSheetOpenChange?.(next);
  };
  return (
    <>
      <Button
        ref={ref}
        variant="secondary"
        size="sm"
        className="max-md:min-h-11"
        onClick={() => set(true)}
      >
        Rebaseline…
      </Button>
      {open && (
        <ChangesetSheet
          projectId={projectId}
          currentRole={currentRole}
          onClose={() => {
            set(false);
            ref.current?.focus();
          }}
        />
      )}
    </>
  );
}
