/**
 * Mobile list item — a card, not a squeezed desktop row (06-mobile). Tapping
 * the card opens the detail drawer; the Pull button is a separate, stop-
 * propagated touch target. The Pull button is bumped to a 36px tap target
 * (the design's 28px is below the 44px guidance; height + padding compensate).
 */

import { formatRelative } from '@/lib/formatRelative';
import { ArrowRightIcon } from '@/components/Icons';
import type { BacklogItem } from '../../types';
import { HighlightedTitle } from '../HighlightedTitle';
import { ItemTypeBadge } from '../ItemTypeBadge';
import { FOCUS_RING } from '../styles';

interface MobileBacklogCardProps {
  item: BacklogItem;
  query: string;
  canEdit: boolean;
  onSelect: () => void;
  onPull: () => void;
}

export function MobileBacklogCard({
  item,
  query,
  canEdit,
  onSelect,
  onPull,
}: MobileBacklogCardProps) {
  const tags = item.tags.slice(0, 2);
  return (
    // Pointer convenience only: the stretched button below is the keyboard and
    // screen-reader control, so Pull is its sibling rather than its child.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      onClick={onSelect}
      className="relative flex w-full cursor-pointer flex-col gap-1.5 rounded-card border border-neutral-border bg-neutral-surface px-3.5 py-3 text-left"
    >
      <button
        type="button"
        aria-label={item.title}
        className={`absolute inset-0 rounded-card ${FOCUS_RING}`}
      />
      <div className="flex items-center gap-2">
        <span className="tppm-mono flex-1 text-xs text-neutral-text-disabled">
          #{item.priorityRank}
        </span>
        <ItemTypeBadge type={item.itemType} />
      </div>

      <div className="line-clamp-2 text-sm font-medium leading-snug text-neutral-text-primary">
        <HighlightedTitle title={item.title} query={query} />
      </div>

      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap gap-1">
          {tags.map((tag) => (
            <span
              key={tag}
              className="rounded-chip bg-neutral-surface-sunken px-1.5 py-0.5 text-xs text-neutral-text-secondary"
            >
              {tag}
            </span>
          ))}
        </div>
        {item.status === 'PROPOSED' && canEdit && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPull();
            }}
            aria-label={`Pull ${item.title} to a project`}
            className={`relative inline-flex h-11 shrink-0 items-center gap-1 rounded-control bg-brand-primary px-3 text-xs font-medium text-neutral-text-inverse ${FOCUS_RING}`}
          >
            Pull
            <ArrowRightIcon aria-hidden="true" className="h-3 w-3" />
          </button>
        )}
        {item.status === 'PULLED' && item.pulledTo && (
          <span className="tppm-mono shrink-0 text-xs text-neutral-text-secondary">
            {item.pulledTo.projectName ? `${item.pulledTo.projectName} · ` : ''}
            {formatRelative(new Date(item.pulledTo.at))}
          </span>
        )}
      </div>
    </div>
  );
}
