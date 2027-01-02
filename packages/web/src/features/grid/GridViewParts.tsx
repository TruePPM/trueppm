/**
 * Render-tree pieces lifted out of `GridView`.
 *
 * These are extracted for one measured reason: `GridView`'s cognitive complexity
 * lived almost entirely in its JSX, not in its state. With the render tree stubbed
 * out the component body scores nothing — the conditional density of the tree
 * (mode switch, toast) was carrying the whole number. Each piece below is
 * a self-contained conditional region, so the shell reads as composition instead of
 * a wall of `{cond && …}`.
 */

import type { ReactNode } from 'react';
import type { Task } from '@/types';
import { FlatMode } from './FlatMode';
import { GroupedMode } from './GroupedMode';
import { OutlineMode } from './OutlineMode';
import { TaskFormModal } from '@/features/board/TaskFormModal';
import type { GridMatch } from './filters';
import type { GridGroupBy, GridMode } from './persistence';

/** The one visible mode. Exactly one of the three renders; there is no "none" state. */
export function GridModeBody({
  mode,
  groupBy,
  match,
  onClearFilters,
  filteredEmptyState,
  onOpenDetail,
  canEdit,
  onDeleteRow,
  expandAllCounter,
  collapseAllCounter,
}: {
  mode: GridMode;
  groupBy: GridGroupBy;
  match: GridMatch;
  onClearFilters: () => void;
  filteredEmptyState: ReactNode;
  onOpenDetail: (task: Task) => void;
  canEdit: boolean;
  /** Outline only: it has no checkboxes, so Del acts on the focused row. */
  onDeleteRow: (task: Task) => void;
  expandAllCounter: number;
  collapseAllCounter: number;
}) {
  if (mode === 'outline') {
    return (
      <OutlineMode
        match={match}
        onClearFilters={onClearFilters}
        filteredEmptyState={filteredEmptyState}
        expandAllCounter={expandAllCounter}
        collapseAllCounter={collapseAllCounter}
        onDelete={canEdit ? onDeleteRow : undefined}
      />
    );
  }
  if (mode === 'grouped') {
    return (
      <GroupedMode
        groupBy={groupBy}
        match={match}
        onClearFilters={onClearFilters}
        filteredEmptyState={filteredEmptyState}
        onOpenDetail={onOpenDetail}
        canEdit={canEdit}
      />
    );
  }
  return (
    <FlatMode
      match={match}
      onClearFilters={onClearFilters}
      filteredEmptyState={filteredEmptyState}
      onOpenDetail={onOpenDetail}
      canEdit={canEdit}
    />
  );
}

/** Ten pulsing rows while the task list loads; outline mode fakes an indent cascade. */
export function GridLoadingSkeleton({ outline }: { outline: boolean }) {
  return (
    <div className="flex h-full flex-col bg-neutral-surface p-3 gap-1" role="status" aria-label="Loading tasks" aria-busy="true">
      {Array.from({ length: 10 }).map((_, i) => (
        <div
          key={i}
          aria-hidden="true"
          className="h-11 rounded motion-safe:animate-pulse bg-neutral-surface-sunken"
          style={{ marginLeft: outline ? `${(i % 3) * 16}px` : 0 }}
        />
      ))}
    </div>
  );
}

/**
 * The "New task" modal, mounted from both the empty state and the populated grid.
 *
 * One component so the two call sites cannot drift on the `projectId` guard — the
 * modal requires a project and must not mount without one.
 */
export function GridAddTaskModal({
  show,
  projectId,
  parentId,
  isMobile,
  onClose,
}: {
  show: boolean;
  projectId: string | null;
  parentId: string | null;
  isMobile: boolean;
  onClose: () => void;
}) {
  if (!show || !projectId) return null;
  return (
    <TaskFormModal
      projectId={projectId}
      parentId={parentId ?? undefined}
      isMobile={isMobile}
      onClose={onClose}
    />
  );
}
