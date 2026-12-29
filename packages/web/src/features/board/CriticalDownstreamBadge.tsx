import { useCallback, useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useCriticalDownstreamTasks } from '@/hooks/useCriticalDownstream';
import { useVisibleProjectViews } from '@/features/shell/useVisibleProjectViews';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { useCriticalDownstreamCount } from './criticalDownstreamContext';

const FOCUS = 'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1';

/** "3 critical tasks downstream", in the singular when it is one. */
function phrase(count: number): string {
  return `${count} critical task${count === 1 ? '' : 's'} downstream`;
}

/**
 * How many critical tasks come after this card, and a list of them on click (#610,
 * web rule 508).
 *
 * States a count the server computed and no slip: nothing stored says how far each one
 * would move. Renders nothing for a reader the server gives no counts to.
 */
export function CriticalDownstreamBadge({
  taskId,
  taskName,
  className = '',
}: {
  taskId: string;
  taskName: string;
  className?: string;
}) {
  const found = useCriticalDownstreamCount(taskId);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const dismiss = useCallback(() => setOpen(false), []);
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({ open, width: 280, estimatedHeight: 240, onDismiss: dismiss });

  useEffect(() => {
    if (open) popoverRef.current?.focus();
  }, [open, popoverRef]);

  if (!found) return null;
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${phrase(found.count)} of ${taskName}. Show the list.`}
        // The card around it drags on pointer down and opens on click.
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
        className={`relative inline-flex shrink-0 items-center rounded-chip border border-semantic-critical/30 bg-semantic-critical-bg px-1.5 py-px text-xs font-medium text-semantic-critical before:absolute before:inset-[-13px] before:content-[''] ${FOCUS} ${className}`}
      >
        <span className="tppm-mono mr-1">{found.count}</span>downstream
      </button>
      {open &&
        popoverStyle &&
        createPortal(
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the dialog catches Escape while it holds focus, and stops a portaled click from opening the card
          <div
            ref={popoverRef}
            id={panelId}
            role="dialog"
            aria-label={`${phrase(found.count)} of ${taskName}`}
            tabIndex={-1}
            style={popoverStyle}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.stopPropagation();
              setOpen(false);
              triggerRef.current?.focus();
            }}
            // A portal still bubbles React events to the card that rendered it.
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="z-50 overflow-y-auto rounded-card border border-neutral-border bg-neutral-surface p-3 text-sm text-neutral-text-primary focus:outline-none"
          >
            <DownstreamList projectId={found.projectId} taskId={taskId} />
          </div>,
          document.body,
        )}
    </>
  );
}

function DownstreamList({ projectId, taskId }: { projectId: string; taskId: string }) {
  const { data, isError, refetch } = useCriticalDownstreamTasks(projectId, taskId);
  const { visibleViews } = useVisibleProjectViews(projectId);
  return (
    <>
      <p className="text-xs text-neutral-text-secondary">
        These come after this task on the critical path. If it finishes late, they can move too.
      </p>
      {isError ? (
        <p role="alert" className="mt-2">
          Couldn&apos;t load the list.{' '}
          <button
            type="button"
            onClick={() => void refetch()}
            className={`rounded-control text-brand-primary underline ${FOCUS}`}
          >
            Try again
          </button>
        </p>
      ) : !data ? (
        <p role="status" className="mt-2 text-neutral-text-secondary">
          Loading…
        </p>
      ) : (
        <>
          <ul className="mt-2 flex flex-col gap-1">
            {data.tasks.map((t) => (
              <li key={t.task_id} className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 break-words">{t.name}</span>
                <span className="tppm-mono shrink-0 text-xs text-neutral-text-secondary">
                  {t.finish ? fmtUtcShort(t.finish) : 'No date'}
                </span>
              </li>
            ))}
          </ul>
          {data.truncated && (
            <p className="mt-1 text-xs text-neutral-text-secondary">
              And {data.downstream_count - data.tasks.length} more.
            </p>
          )}
        </>
      )}
      {visibleViews.has('schedule') && (
        <Link
          to={`/projects/${projectId}/schedule#task-${taskId}`}
          className={`mt-2 inline-flex min-h-11 items-center rounded-control text-brand-primary underline underline-offset-2 md:min-h-0 ${FOCUS}`}
        >
          View in Schedule
        </Link>
      )}
    </>
  );
}
