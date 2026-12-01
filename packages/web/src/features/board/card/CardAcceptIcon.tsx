import type { Task } from '@/types';
import { CheckIcon } from '@/components/Icons';
import { useIsCoarsePointer } from '@/hooks/useIsCoarsePointer';
import type { BoardCardScopeActions } from './types';

interface CardAcceptIconProps {
  task: Task;
  isPending: boolean;
  scopeActions?: BoardCardScopeActions;
  /** Iteration vocabulary ("sprint" / "iteration") for the accept copy. */
  iterationLabel: string;
  /** Compact card: the ✓ sits between the chip row and the `···` menu. */
  boundPad?: boolean;
}

/** Whether the accept ✓ renders — the compact body reserves its slot on the same test. */
export function showsAcceptIcon(isPending: boolean, scopeActions?: BoardCardScopeActions): boolean {
  return isPending && !!scopeActions?.canManage && !scopeActions.offline;
}

/**
 * Single-tap accept ✓ for a pending scope injection (ADR-0102 §5). Additive
 * action → no confirm (frontend rule 150). Sits left of the ··· menu. Gated
 * by canManage; hidden offline (rule 152). Reject is in the overflow menu.
 */

export function CardAcceptIcon({
  task,
  isPending,
  scopeActions,
  iterationLabel,
  boundPad = false,
}: CardAcceptIconProps) {
  const coarsePointer = useIsCoarsePointer();
  if (!scopeActions || !showsAcceptIcon(isPending, scopeActions)) return null;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        scopeActions.onAccept(task);
      }}
      aria-label={`Accept ${task.name} into the ${iterationLabel}`}
      title={`Accept into the ${iterationLabel}`}
      // On a coarse pointer a compact card's pad takes half the 4px gap to the
      // menu on each side, keeping its height (web-rule 481, #4966).
      className={`absolute top-2 right-9 w-6 h-6 flex items-center justify-center rounded-control
          text-brand-primary hover:bg-brand-primary/10
          before:absolute before:inset-[-10px] before:content-['']
          focus:opacity-100 focus:ring-2 focus:ring-brand-primary
          focus:ring-offset-1 focus:outline-none ${
            boundPad && coarsePointer ? 'before:!inset-x-[-2px]' : ''
          }`}
    >
      <CheckIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
    </button>
  );
}
