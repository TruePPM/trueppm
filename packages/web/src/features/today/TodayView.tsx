import { PageTitleLevelContext } from '@/components/page2/pageTitleLevel';
import { BoardRoute } from '@/features/board/v2/BoardRoute';
import { SHELL_V2_FLAG } from '@/features/shell2/ShellGate';
import { useProjectId } from '@/hooks/useProjectId';
import { useFeatureFlag } from '@/lib/featureFlags';
import { SchedulePulse } from './SchedulePulse';

/**
 * Unified "Today" split view (issue 412, ADR-0180) — the dual-hat PM + Scrum-Master
 * home that the `unified` role-context lens lands on. A vertical split: the compact,
 * read-only {@link SchedulePulse} schedule strip on top, the existing first-class
 * board embedded UNCHANGED below (its own toolbar, columns, keyboard, and scroll):
 * {@link BoardRoute}, so it is the same board the `board` route shows. The strip surfaces the active sprint's live progress (board → schedule
 * rollup); nothing here edits sprint content — the flow is strictly one-way.
 *
 * The board reads the project from the route (`/projects/:projectId/today`), so it
 * needs no props.
 */
export function TodayView() {
  const projectId = useProjectId();
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);
  if (!projectId) return null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <h1 className="sr-only">Today</h1>
      <SchedulePulse projectId={projectId} />
      {/* The shell v2 Board is as tall as its cards and scrolls with whatever holds it; the
          previous one scrolls inside itself. */}
      <section
        aria-label="Sprint board"
        className={`min-h-0 flex-1 ${shellV2 ? 'overflow-y-auto pt-2' : ''}`}
      >
        <PageTitleLevelContext value="h2">
          <BoardRoute />
        </PageTitleLevelContext>
      </section>
    </div>
  );
}
