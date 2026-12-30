import { FOCUS_RING } from '@/components/page2/classes';

/** A card just added while a sprint was selected, so the sprint view does not show it. */
export interface AddedOutside {
  id: string;
  name: string;
  sprintId: string;
}

/**
 * Says where a card went when the add put it outside the selected sprint (the add names no
 * sprint), and offers the view that shows it (#4758). It is not a live region: the page
 * announces the add, with where it went.
 */
export function AddedOutsideNotice({
  added,
  selectedSprintId,
  sprint,
  iteration,
  onShowAll,
  onDismiss,
}: {
  added: AddedOutside | null;
  selectedSprintId: string | null;
  /** Unresolved while the sprint list loads, or for a sprint since deleted. */
  sprint: { name: string } | null;
  /** The project's word for a sprint, lower case. */
  iteration: string;
  onShowAll: (cardId: string) => void;
  onDismiss: () => void;
}) {
  // Only under the sprint it was added from: any other scope explains itself.
  if (!added || added.sprintId !== selectedSprintId) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 rounded-md border border-p1-hairline bg-p1-surface-2 px-3 text-sm text-p1-text-1">
      <p className="m-0 min-w-0 flex-1 basis-60 break-words py-2" data-testid="added-outside">
        “{added.name}” was added outside {sprint?.name ?? `the selected ${iteration}`}, so this view
        does not show it.
      </p>
      <button
        type="button"
        onClick={() => onShowAll(added.id)}
        className={`h-9 rounded-md text-p1-text-1 underline max-md:h-11 ${FOCUS_RING}`}
      >
        Show all tasks
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className={`h-9 w-9 rounded-md text-p1-text-2 hover:text-p1-text-1 max-md:h-11 max-md:w-11 ${FOCUS_RING}`}
      >
        <span aria-hidden="true">✕</span>
      </button>
    </div>
  );
}
