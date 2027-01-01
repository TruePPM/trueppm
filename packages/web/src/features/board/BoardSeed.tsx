import type { ReactNode } from 'react';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProjectId } from '@/hooks/useProjectId';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import {
  resolveBacklogSeeding,
  useBacklogSeed,
  type BacklogSeedState,
} from '@/features/project/backlog/hooks/useBacklogSeed';
import { SeedBanner } from '@/features/schedule/SeedBanner';
import { SeedFailureBanner } from '@/features/schedule/SeedFailureBanner';

interface BoardSeedProps {
  /** The board itself. */
  children: ReactNode;
  /** The v1 board fills its container and scrolls inside it; v2 scrolls with the page. */
  fill: boolean;
}

/**
 * The `?templateApplication=` landing around the board (#5650).
 *
 * An agile template opens here, so the board owes the same three statements the
 * Schedule and the product backlog make: the rows are still being written, here is what
 * was written, or the apply failed and why.
 */
export function BoardSeed({ children, fill }: Readonly<BoardSeedProps>) {
  const projectId = useProjectId();
  const seed = useBacklogSeed(projectId ?? undefined);
  const following = projectId && seed.applicationId;
  const banners = following ? (
    <BoardSeedBanners
      key="banners"
      projectId={projectId}
      applicationId={seed.applicationId as string}
      seed={seed}
    />
  ) : null;
  // Always wrapped, so dismissing the banner does not remount the board under it.
  const board = <BoardOrSeeding seed={seed}>{children}</BoardOrSeeding>;
  return fill ? (
    <div className="flex h-full flex-col">
      {banners}
      <div className="min-h-0 flex-1">{board}</div>
    </div>
  ) : (
    <>
      {banners}
      {board}
    </>
  );
}

function BoardSeedBanners({
  projectId,
  applicationId,
  seed,
}: Readonly<{ projectId: string; applicationId: string; seed: BacklogSeedState }>) {
  const { role } = useCurrentUserRole(projectId);
  const { tasks } = useScheduleTasks();
  return (
    <>
      {!seed.failureDismissed && (
        <SeedFailureBanner
          projectId={projectId}
          applicationId={applicationId}
          currentRole={role}
          onRetried={seed.handleRetried}
          onDismiss={seed.dismissFailure}
        />
      )}
      <SeedBanner
        projectId={projectId}
        applicationId={applicationId}
        tasks={tasks ?? []}
        currentRole={role}
        onDismiss={seed.dismiss}
        // ⌘Z on a board is for card deletes. A second press, or one after a refused
        // restore, must not fall through to removing the whole template.
        undoShortcut={false}
      />
    </>
  );
}

/** The board, or a placeholder while the template's rows are still being written. */
function BoardOrSeeding({
  seed,
  children,
}: Readonly<{ seed: BacklogSeedState; children: ReactNode }>) {
  const { tasks } = useScheduleTasks();
  if (!resolveBacklogSeeding(seed, tasks?.length ?? 0)) return <>{children}</>;
  return (
    <div role="status" aria-label="Setting up your board" className="flex flex-col gap-2 p-6">
      <p className="mb-2 text-[13px] text-neutral-text-secondary">Setting up your board…</p>
      {Array.from({ length: 4 }).map((_, i) => (
        <div
          key={i}
          aria-hidden="true"
          className="h-11 rounded-card bg-neutral-surface-sunken motion-safe:animate-pulse"
        />
      ))}
    </div>
  );
}
