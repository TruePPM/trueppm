import type { ViewBadgeText } from '@/hooks/useViewBadges';

/**
 * A tab's live-state badge (#1465): visible words for the eye, a fuller phrase in
 * the link's accessible name. `hidden` keeps the phrase where there is no room to
 * draw the chip (the collapsed rail).
 */
export function ViewBadge({
  badge,
  hidden,
  className = '',
}: {
  badge: ViewBadgeText | undefined;
  hidden?: boolean;
  className?: string;
}) {
  if (!badge) return null;
  return (
    <>
      {!hidden && (
        <span
          aria-hidden="true"
          className={`tppm-mono shrink-0 whitespace-nowrap rounded-full border border-neutral-border px-1 text-xs leading-4 text-neutral-text-secondary ${className}`}
        >
          {badge.short}
        </span>
      )}
      <span className="sr-only">, {badge.label}</span>
    </>
  );
}
