import { useLayoutEffect, useRef, useState } from 'react';
import { XMarkIcon } from '@/components/Icons';
import { FOCUS_RING } from '@/components/page2/classes';
import { fitChips } from './chipFit';
import type { LabeledFilterEntry, ViewFilters } from './useViewFilters';

const GAP = 8;

const TEXT_BUTTON = `inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-md px-1.5 text-xs font-semibold text-p1-text-1 underline [@media(pointer:coarse)]:h-11 max-md:h-11 ${FOCUS_RING}`;

/** Glyph beside the word, so an overdue or critical chip is not told by color alone. */
const GLYPH: Partial<Record<LabeledFilterEntry['key'], string>> = { due: '◆', critical: '▲' };

function ChipFace({ entry, short }: { entry: LabeledFilterEntry; short: boolean }) {
  const inactive = entry.inactiveReason !== null;
  const glyph = inactive ? '⊘' : GLYPH[entry.key];
  return (
    <>
      <span aria-hidden="true" className="flex min-w-0 items-center gap-1">
        {glyph && (
          <span className={entry.key === 'due' && !inactive ? 'text-p1-risk-text' : undefined}>
            {glyph}
          </span>
        )}
        <span className="max-w-[14rem] truncate">{short ? entry.shortLabel : entry.label}</span>
        {inactive && !short && <span className="text-p1-text-2">· {entry.inactiveReason}</span>}
      </span>
    </>
  );
}

const chipClass = (inactive: boolean) =>
  [
    'inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border pl-2.5 text-xs text-p1-text-1 max-md:h-11',
    inactive
      ? 'border-dashed border-p1-text-3 bg-transparent'
      : 'border-p1-hairline bg-p1-brand-tint',
  ].join(' ');

/**
 * The active filters as removable chips. On a phone the row scrolls sideways with short
 * labels; above that, chips that do not fit collapse into "+N more", which opens the
 * filter panel on its Active section. A dashed chip is a filter this view cannot apply.
 */
export function FilterChips({
  view,
  phone,
  onMore,
}: {
  view: ViewFilters;
  phone: boolean;
  onMore: () => void;
}) {
  const { entries, removeEntry, clearAll, filterButtonRef } = view;
  const zone = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const [fit, setFit] = useState(entries.length);

  useLayoutEffect(() => {
    if (phone) return undefined;
    const measure = () => {
      if (!zone.current || !ruler.current) return;
      const widths = [...ruler.current.children].map((c) => c.getBoundingClientRect().width);
      const clearWidth = widths.pop() ?? 0;
      const moreWidth = widths.pop() ?? 0;
      // The least this zone needs: everything behind "+N more". A toolbar that measures
      // itself reads it, so chips give way before any control does.
      zone.current.dataset.fitMin = String(Math.ceil(moreWidth + GAP + clearWidth));
      const width = zone.current.clientWidth;
      setFit(
        width === 0
          ? entries.length // not laid out yet
          : fitChips(widths, Math.max(1, width - clearWidth - GAP), moreWidth, GAP),
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(zone.current!);
    return () => observer.disconnect();
  }, [entries, phone]);

  const shown = phone ? entries : entries.slice(0, fit);
  const hidden = entries.length - shown.length;

  const remove = (entry: LabeledFilterEntry, index: number) => {
    // Hand focus to the chip that slides into this slot; its button outlives the removal.
    const next = shown[index + 1] ?? shown[index - 1];
    const target = next ? removeButtons.current.get(next.id) : null;
    (target ?? filterButtonRef.current)?.focus();
    removeEntry(entry);
  };

  return (
    <div
      ref={zone}
      data-testid="filter-chips"
      className={
        phone
          ? 'flex min-w-0 flex-1 items-center gap-2 overflow-x-auto [scrollbar-width:none]'
          : // Clips sideways only, so a chip's 44px target can overhang the 28px chip.
            'relative flex min-w-0 flex-1 items-center gap-2 [overflow-x:clip] [overflow-y:visible]'
      }
    >
      <ul aria-label="Active filters" className="m-0 flex list-none items-center gap-2 p-0">
        {shown.map((entry, i) => (
          <li
            key={entry.id}
            data-inactive={entry.inactiveReason !== null ? 'true' : undefined}
            className={chipClass(entry.inactiveReason !== null)}
          >
            <ChipFace entry={entry} short={phone} />
            <span className="sr-only">{entry.accessibleName}</span>
            <button
              ref={(el) => {
                if (el) removeButtons.current.set(entry.id, el);
                else removeButtons.current.delete(entry.id);
              }}
              type="button"
              aria-label={`Remove ${entry.accessibleName} filter`}
              onClick={() => remove(entry, i)}
              // The target grows leftwards over its own label, never onto the next chip.
              className={`relative inline-flex h-7 w-7 items-center justify-center rounded-full text-p1-text-2 before:absolute before:right-0 before:top-1/2 before:h-11 before:w-11 before:-translate-y-1/2 before:content-[''] hover:text-p1-text-1 max-md:h-11 max-md:w-11 ${FOCUS_RING}`}
            >
              <XMarkIcon aria-hidden="true" className="h-3 w-3" />
            </button>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <button type="button" onClick={onMore} className={TEXT_BUTTON}>
          +{hidden} more
        </button>
      )}
      {!phone && (
        <button type="button" onClick={() => clearAll()} className={TEXT_BUTTON}>
          Clear all
        </button>
      )}
      {!phone && (
        // Off-flow copy that holds every chip's natural width.
        <div
          ref={ruler}
          aria-hidden="true"
          className="pointer-events-none invisible absolute left-0 top-0 flex h-0 items-center overflow-hidden"
        >
          {entries.map((entry) => (
            <span key={entry.id} className={chipClass(entry.inactiveReason !== null)}>
              <ChipFace entry={entry} short={false} />
              <span className="w-7" />
            </span>
          ))}
          <span className={TEXT_BUTTON}>+99 more</span>
          <span className={TEXT_BUTTON}>Clear all</span>
        </div>
      )}
    </div>
  );
}
