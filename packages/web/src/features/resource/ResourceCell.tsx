/**
 * Single day cell in the resource grid. Renders a load % bar (rule 91).
 * 32px wide (rule 97). Weekends at 50% opacity (rule 97).
 *
 * Overallocated cells render as an accessible <button> so the
 * user can activate the ResourceOverallocationDrawer (rule 89) via click or
 * keyboard (Enter/Space).
 */
import { OverallocBadge } from '@/components/Overalloc';
import { useState } from 'react';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { LOAD_BAR_CLASS, isWeekend, loadColorFromHealth } from './resourceUtils';
import { LoadTooltip } from './LoadTooltip';
import type { UtilizationDayEntry } from './resourceUtils';
import type { OverallocationTarget } from './ResourceOverallocationDrawer';
import type { ResourceKind } from '@/api/types';
import { loadAmount } from '@/features/resources/resourceKind';

interface Props {
  iso: string;
  entry: UtilizationDayEntry | undefined;
  hoursPerDay: number;
  maxUnits: number;
  tooltipId: string;
  resourceId: string;
  resourceName: string;
  resourceKind?: ResourceKind;
  onOpenDrawer?: (target: OverallocationTarget) => void;
}

export function ResourceCell({
  iso,
  entry,
  hoursPerDay,
  maxUnits,
  tooltipId,
  resourceId,
  resourceName,
  resourceKind,
  onOpenDrawer,
}: Props) {
  const [showTooltip, setShowTooltip] = useState(false);
  const weekend = isWeekend(iso);
  const hours = entry?.hours ?? 0;
  // load%, band, and the overallocated verdict are server-owned (#989) — the grid
  // renders them rather than re-deriving from raw hours + capacity.
  const pct = entry?.load_pct ?? 0;
  const color = entry ? loadColorFromHealth(entry.load_health, entry.load_pct) : 'on-track';
  // Hours assigned on a day with no capacity: over, with no percentage to draw or read out.
  const noCapacity = (entry?.overallocated ?? false) && pct <= 100;
  const barHeight = noCapacity ? 120 : Math.min(pct, 120); // capped to stay in bounds
  const loadText = noCapacity
    ? `No capacity, ${loadAmount(hours, hoursPerDay, resourceKind)} assigned on ${fmtUtcMedium(iso)}`
    : `${Math.round(pct)}% load on ${fmtUtcMedium(iso)}`;

  const isOverallocated = (entry?.overallocated ?? false) && !!onOpenDrawer && !!entry;

  const barContent = (
    <>
      {hours > 0 && (
        <div
          role="group"
          className={`w-4 rounded-chip ${LOAD_BAR_CLASS[color]} opacity-90`}
          style={{ height: `${(barHeight / 120) * 24}px` }}
          aria-label={isOverallocated ? undefined : loadText}
        />
      )}

      {/* Not color alone (rule 464): the bar's critical fill gets the ▲ too. */}
      {entry?.overallocated && (
        <OverallocBadge
          variant="glyph"
          className="absolute right-0 top-0 text-[0.625rem] leading-none text-semantic-critical"
        />
      )}

      {showTooltip && entry && !isOverallocated && (
        <LoadTooltip
          iso={iso}
          hours={hours}
          taskIds={entry.tasks}
          hoursPerDay={hoursPerDay}
          maxUnits={maxUnits}
          resourceKind={resourceKind}
          dayCapacity={entry.capacity_hours}
          loadPct={entry.load_pct}
          loadBand={color}
          onClose={() => setShowTooltip(false)}
        />
      )}
    </>
  );

  const cellClass = `
    relative flex-none w-8 h-8 border-r border-neutral-border/50
    flex items-end justify-center pb-0.5
    ${weekend ? 'opacity-50' : ''}
  `;

  if (isOverallocated) {
    return (
      <button
        type="button"
        className={`
          ${cellClass}
          cursor-pointer
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary
          focus-visible:ring-inset
        `}
        aria-label={`${loadText} — overallocated. Press Enter to view details.`}
        aria-describedby={tooltipId}
        onClick={() =>
          onOpenDrawer({
            resourceId,
            resourceName,
            resourceKind,
            iso,
            entry,
            hoursPerDay,
            maxUnits,
          })
        }
      >
        {barContent}
      </button>
    );
  }

  // Loaded non-overallocated cells expose hover tooltip via keyboard too (WCAG 2.1.1).
  // tabIndex and onKeyDown make the cell focusable and activatable with Enter/Space.
  const hasLoad = hours > 0;
  return (
    <div
      className={`
        ${cellClass}
        ${hasLoad ? 'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-inset' : ''}
      `}
      tabIndex={hasLoad ? 0 : undefined}
      role={hasLoad ? 'button' : undefined}
      aria-label={hasLoad ? loadText : undefined}
      aria-describedby={hasLoad ? tooltipId : undefined}
      onMouseEnter={() => hasLoad && setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
      onFocus={() => hasLoad && setShowTooltip(true)}
      onBlur={() => setShowTooltip(false)}
      onKeyDown={(e) => {
        if (hasLoad && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          setShowTooltip((v) => !v);
        }
      }}
    >
      {barContent}
    </div>
  );
}
