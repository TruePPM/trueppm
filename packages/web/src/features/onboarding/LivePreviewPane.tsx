import type { ReactNode } from 'react';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { StatusChip } from '@/components/page2/StatusChip';
import { isNearCriticalByFloat } from '@/features/schedule/nearCritical';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import type { Task, TaskStatus } from '@/types';

const COLUMNS: ReadonlyArray<{ status: TaskStatus; label: string }> = [
  { status: 'NOT_STARTED', label: 'To do' },
  { status: 'IN_PROGRESS', label: 'In progress' },
  { status: 'REVIEW', label: 'Review' },
];
const CARDS_PER_COLUMN = 3;

/** The card's schedule signal, from the server's critical flag and float. Nothing when neither is known. */
function FloatDot({ task, nearCriticalDays }: { task: Task; nearCriticalDays: number | null }) {
  if (task.isCritical) return <StatusChip tone="critical" label="Critical" truncate />;
  if (isNearCriticalByFloat(task, nearCriticalDays))
    return <StatusChip tone="risk" label="Near critical" truncate />;
  if (task.totalFloat == null) return null;
  return <StatusChip tone="neutral" label={`${task.totalFloat}d float`} truncate />;
}

function MiniBoard({
  tasks,
  nearCriticalDays,
}: {
  tasks: Task[];
  nearCriticalDays: number | null;
}) {
  const leaves = tasks.filter((t) => !t.isSummary);
  return (
    <div className="grid grid-cols-3 gap-2">
      {COLUMNS.map((c) => {
        const cards = leaves.filter((t) => t.status === c.status);
        return (
          <section
            key={c.status}
            aria-label={c.label}
            className="min-h-32 min-w-0 rounded-md bg-neutral-surface-sunken p-2"
          >
            <p className="flex justify-between gap-1 text-xs font-medium text-neutral-text-secondary">
              {c.label} <span className="tppm-mono">{cards.length}</span>
            </p>
            {cards.slice(0, CARDS_PER_COLUMN).map((t) => (
              <div
                key={t.id}
                className="mt-2 rounded-md border border-neutral-border bg-neutral-surface p-2"
              >
                <p title={t.name} className="line-clamp-2 text-xs text-neutral-text-primary">
                  {t.name}
                </p>
                <div className="mt-1 flex min-w-0">
                  <FloatDot task={t} nearCriticalDays={nearCriticalDays} />
                </div>
              </div>
            ))}
            {cards.length > CARDS_PER_COLUMN && (
              <p className="mt-2 text-xs text-neutral-text-secondary">
                +{cards.length - CARDS_PER_COLUMN} more
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}

function ProjectBoard({
  projectId,
  nearCriticalDays,
}: {
  projectId: string;
  nearCriticalDays: number | null;
}) {
  const { tasks, error, isLoading } = useScheduleTasks(projectId);
  if (error)
    return <QueryErrorState variant="inline" message="Couldn't load the board." error={error} />;
  if (isLoading || tasks === undefined)
    return <LoadingSkeleton label="Loading board…" variant="rows" rows={3} />;
  return <MiniBoard tasks={tasks} nearCriticalDays={nearCriticalDays} />;
}

export interface LivePreviewPaneProps {
  workspaceName: string;
  projectName: string;
  /** Set once a project exists: the board then shows its real tasks. */
  projectId?: string | null;
  /** True once this stage's start is made, project or program. */
  live?: boolean;
  nearCriticalDays?: number | null;
  /** Replaces the board, where the step has a server answer of its own to show. */
  children?: ReactNode;
}

/**
 * The live preview beside each setup stage. It shows what was typed over an empty board
 * until a start is chosen, and from then on only what the server returned: there is no
 * example data here, so nothing in it can be mistaken for the admin's own project.
 */
export function LivePreviewPane({
  workspaceName,
  projectName,
  projectId = null,
  live = false,
  nearCriticalDays = null,
  children,
}: LivePreviewPaneProps) {
  return (
    <section
      aria-label="Live preview"
      className="rounded-card border border-neutral-border bg-neutral-surface p-4"
    >
      <p className="text-xs font-semibold text-neutral-text-secondary">
        {live ? 'Your workspace is live' : 'Live preview'}
      </p>
      <p className="mt-1 truncate text-xs text-neutral-text-secondary" title={workspaceName}>
        {workspaceName.trim() || 'Your workspace'}
      </p>
      <p className="truncate text-base font-semibold text-neutral-text-primary" title={projectName}>
        {projectName.trim() || 'Your project'}
      </p>
      <div className="mt-4">
        {children ??
          (projectId ? (
            <ProjectBoard projectId={projectId} nearCriticalDays={nearCriticalDays} />
          ) : (
            <MiniBoard tasks={[]} nearCriticalDays={null} />
          ))}
      </div>
    </section>
  );
}
