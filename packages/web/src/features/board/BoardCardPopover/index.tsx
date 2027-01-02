import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import type { Task } from '@/types';
import { useSprints } from '@/hooks/useSprints';
import { useProject } from '@/hooks/useProject';
import { CardPopoverShell } from './CardPopoverShell';
import { CardPopoverBodyA } from './CardPopoverBodyA';
import { CardPopoverFooter } from './CardPopoverFooter';
import { InlineLogTimeForm } from '@/features/timeentry/InlineLogTimeForm';

export interface BoardCardPopoverProps {
  task: Task;
  /** Project context — used to resolve the sprint name for the chip. */
  projectId: string;
  /** Card element the popover is anchored to (desktop). Ignored on mobile. */
  anchor: HTMLElement | null;
  /** True when the calling viewport is below the `md` breakpoint. */
  isMobile: boolean;
  /** Open the existing TaskDetailDrawer for this task. */
  onOpenDetail: () => void;
  /** Open the drawer in edit mode (one-line swap target for #305 modal). */
  onEdit: () => void;
  /** Close the popover (Esc, outside click, route change, or after a footer action). */
  onClose: () => void;
}

/**
 * Card information popover (issue #304, ADR-0051). Variation A is the
 * production body — rows, footer with Open detail / Log time / Edit, no Move picker
 * (Marcus's audit-trail concern is sidestepped by deferring B's Move).
 *
 * Body is swappable via a single import — variation B was deliberately not
 * implemented; YAGNI. When B becomes useful, add `CardPopoverBodyB.tsx`
 * alongside this file and swap the import here.
 */
export function BoardCardPopover({
  task,
  projectId,
  anchor,
  isMobile,
  onOpenDetail,
  onEdit,
  onClose,
}: BoardCardPopoverProps) {
  const openDetailRef = useRef<HTMLButtonElement>(null);
  const logTimeRef = useRef<HTMLButtonElement>(null);
  const [logOpen, setLogOpen] = useState(false);
  const { data: project } = useProject(projectId);
  // Fails closed: rows that predate the field (undefined) never offer the action.
  const canLogTime = task.canLogTime === true;
  const collapseLog = useCallback(() => {
    setLogOpen(false);
    // The form's controls unmount; return focus to the trigger rather than <body>.
    window.setTimeout(() => logTimeRef.current?.focus(), 0);
  }, []);
  const titleId = `card-popover-title-${task.id}`;

  // Resolve sprint name when the task is sprint-committed. Loading state
  // renders a placeholder chip ("Sprint: …") to avoid layout shift. A settled read
  // (failed, or resolved without this id) is never "…" — that would be permanent.
  const {
    sprints,
    isLoading: sprintsLoading,
    error: sprintsError,
  } = useSprints(task.sprintId ? projectId : null);
  const sprintName = task.sprintId
    ? (sprints.find((s) => s.id === task.sprintId)?.name ??
      (sprintsError || !sprintsLoading ? 'unavailable' : '…'))
    : null;

  // Move focus to the primary CTA on open so keyboard users land on the
  // most likely next action.
  useEffect(() => {
    const id = window.setTimeout(() => openDetailRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, []);

  // Close on route change — guards against stale popover when the user
  // navigates away (e.g. via a deep link in another tab).
  const { pathname } = useLocation();
  const openPathRef = useRef(pathname);
  useEffect(() => {
    if (pathname !== openPathRef.current) {
      onClose();
    }
  }, [pathname, onClose]);

  return (
    <CardPopoverShell anchor={anchor} isMobile={isMobile} titleId={titleId} onClose={onClose}>
      <CardPopoverBodyA task={task} sprintName={sprintName} />
      {canLogTime && logOpen && (
        <div className="border-t border-neutral-border px-4 py-3">
          <InlineLogTimeForm
            task={{
              id: task.id,
              name: task.name,
              ref: task.qualifiedId ?? task.shortIdDisplay,
              projectId,
              projectName: project?.name,
            }}
            // Logged, started a timer, or left for the timesheet: the popover is done.
            onClose={onClose}
            onCancel={collapseLog}
          />
        </div>
      )}
      <CardPopoverFooter
        // A toggle: a pointer or touch user has no Escape to collapse the form with.
        onLogTime={canLogTime ? () => setLogOpen((open) => !open) : undefined}
        logTimeExpanded={logOpen}
        logTimeRef={logTimeRef}
        onOpenDetail={onOpenDetail}
        onEdit={onEdit}
        openDetailRef={openDetailRef}
      />
    </CardPopoverShell>
  );
}
