/**
 * One backlog row. Click (or Enter/Space) selects the item into the right
 * pane; the Pull button is a nested, stop-propagated target. PULLED rows show
 * the destination project (when known) and a relative "pulled" timestamp.
 * Selection is a constant-width left border so selecting never shifts the grid.
 *
 * Drag-to-reorder is native HTML5 DnD, enabled only for PROPOSED rows when the
 * viewer can edit; the grip replaces the rank number on hover.
 */

import type { DragEvent, KeyboardEvent } from 'react';
import { formatRelative } from '@/lib/formatRelative';
import { ArrowRightIcon, DragHandleIcon } from '@/components/Icons';
import type { BacklogItem } from '../types';
import { HighlightedTitle } from './HighlightedTitle';
import { ItemTypeBadge } from './ItemTypeBadge';
import { StatusChip } from './StatusChip';
import { FOCUS_RING, LIST_GRID, LIST_GRID_SELECTABLE } from './styles';

interface BacklogListRowProps {
  item: BacklogItem;
  selected: boolean;
  dim: boolean;
  query: string;
  canEdit: boolean;
  /** In-flight pull — dashed pulse border. */
  pending: boolean;
  draggable: boolean;
  isDropTarget: boolean;
  onSelect: () => void;
  onPull: () => void;
  onDragStart?: () => void;
  onDragEnter?: () => void;
  onDrop?: () => void;
  onDragEnd?: () => void;
  /** Keyboard reorder (Alt+ArrowUp/Down) — provided only for draggable rows. */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  /** Batch-pull checkbox state; the column renders for every viewer who can edit. */
  checked?: boolean;
  onToggleChecked?: () => void;
}

const MAX_INLINE_TAGS = 2;

export function BacklogListRow({
  item,
  selected,
  dim,
  query,
  canEdit,
  pending,
  draggable,
  isDropTarget,
  onSelect,
  onPull,
  onDragStart,
  onDragEnter,
  onDrop,
  onDragEnd,
  onMoveUp,
  onMoveDown,
  checked = false,
  onToggleChecked,
}: BacklogListRowProps) {
  const visibleTags = item.tags.slice(0, MAX_INLINE_TAGS);
  const overflowTags = item.tags.length - visibleTags.length;

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    // Keys from a control nested inside belong to that control.
    if (e.target !== e.currentTarget) return;
    // Alt+ArrowUp/Down is the keyboard-operable reorder alternative to native DnD
    // (WCAG 2.1.1). Alt keeps it clear of the row's own Enter/Space select and of
    // page/scroll arrow behavior.
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      if (e.key === 'ArrowUp') onMoveUp?.();
      else onMoveDown?.();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect();
    }
  }

  return (
    <div
      role="button"
      tabIndex={0}
      aria-current={selected ? 'true' : undefined}
      aria-label={item.title}
      aria-keyshortcuts={draggable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      // The checkbox label ticks the row for a batch pull; it must not select it.
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest('label')) onSelect();
      }}
      onKeyDown={handleKeyDown}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnter={onDragEnter}
      onDragOver={(e: DragEvent) => draggable && e.preventDefault()}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={`group grid ${canEdit ? LIST_GRID_SELECTABLE : LIST_GRID} h-11 cursor-pointer items-center gap-2 border-b border-l-2
        border-neutral-border/60 px-3.5 text-[13px] ${FOCUS_RING}
        ${selected ? 'border-l-brand-primary bg-brand-primary-light' : 'border-l-transparent hover:bg-chrome-row-hover'}
        ${dim ? 'opacity-45' : ''}
        ${pending ? 'motion-safe:animate-pulse outline-dashed outline-1 outline-brand-primary' : ''}
        ${isDropTarget ? 'border-t-2 border-t-brand-primary' : ''}`}
    >
      {/* Batch-pull checkbox. Its click and Space/Enter must not reach the row,
          which would select the row and swallow the toggle. */}
      {canEdit && (
        <span className="flex justify-center">
          {item.status === 'PROPOSED' && onToggleChecked && (
            <label className="flex h-10 w-6 cursor-pointer items-center justify-center">
              <input
                type="checkbox"
                checked={checked}
                onChange={onToggleChecked}
                onKeyDown={(e) => {
                  if (e.key === ' ' || e.key === 'Enter') e.stopPropagation();
                }}
                aria-label={`Select ${item.title}`}
                className={`h-4 w-4 accent-brand-primary ${FOCUS_RING}`}
              />
            </label>
          )}
        </span>
      )}

      {/* Rank / drag grip */}
      <span className="relative flex justify-center">
        <span
          className={`tppm-mono text-xs tabular-nums text-neutral-text-disabled ${draggable ? 'group-hover:opacity-0' : ''}`}
        >
          {/* Null is a real state (#2668) — an em dash, never a blank cell under
              the "#" column header. */}
          {item.priorityRank ?? '—'}
        </span>
        {draggable && (
          <DragHandleIcon
            aria-hidden="true"
            className="absolute h-3.5 w-3.5 cursor-grab text-neutral-text-secondary opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
          />
        )}
      </span>

      {/* Type */}
      <span>
        <ItemTypeBadge type={item.itemType} />
      </span>

      {/* Title + inline tags */}
      <span className="flex min-w-0 items-center gap-1.5">
        <span className={`truncate text-neutral-text-primary ${selected ? 'font-semibold' : ''}`}>
          <HighlightedTitle title={item.title} query={query} />
        </span>
        {visibleTags.map((tag) => (
          <span
            key={tag}
            className="hidden shrink-0 rounded-chip bg-neutral-surface-sunken px-1.5 py-px text-xs text-neutral-text-secondary lg:inline"
          >
            {tag}
          </span>
        ))}
        {overflowTags > 0 && (
          <span className="hidden shrink-0 text-xs text-neutral-text-disabled lg:inline">
            +{overflowTags}
          </span>
        )}
      </span>

      {/* Status (or destination project for PULLED) */}
      <span className="min-w-0">
        {item.status === 'PULLED' && item.pulledTo?.projectName ? (
          <span
            className="flex min-w-0 items-center gap-1.5"
            title={`Pulled to ${item.pulledTo.projectName}`}
          >
            <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-brand-primary" />
            <span className="truncate text-xs text-neutral-text-secondary">
              {item.pulledTo.projectName}
            </span>
          </span>
        ) : (
          <StatusChip status={item.status} />
        )}
      </span>

      {/* Action */}
      <span className="flex justify-end">
        {item.status === 'PROPOSED' && canEdit && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPull();
            }}
            aria-label={`Pull ${item.title} to a project`}
            className={`inline-flex h-6 items-center gap-1 rounded-control border border-neutral-border bg-neutral-surface
              px-2 text-xs font-medium text-neutral-text-primary hover:border-brand-primary ${FOCUS_RING}`}
          >
            Pull
            <ArrowRightIcon aria-hidden="true" className="h-3 w-3" />
          </button>
        )}
        {item.status === 'PULLED' && item.pulledTo && (
          <span className="tppm-mono text-xs text-neutral-text-secondary">
            {formatRelative(new Date(item.pulledTo.at))}
          </span>
        )}
      </span>
    </div>
  );
}
