/**
 * A single task span in the resource allocation timeline (issue #85, ADR-0031).
 *
 * Variants:
 *   normal   — bg-brand-primary, full-time (units ≥ 1.0, no conflict)
 *   partial  — brand bg + diagonal stripe overlay (units < 1.0)
 *   over     — semantic-critical bg (resource is overallocated on ≥ 1 day)
 *   complete — muted (task status === COMPLETE)
 *
 * Width and left offset are computed by the parent from the window geometry.
 * Labels are hidden when widthPx < 48; tooltip always present. An `over` span too
 * narrow for a label still draws the bare ▲, so it is never color alone.
 */
import { OverallocBadge } from '@/components/Overalloc';
import { CheckIcon } from '@/components/Icons';
import { useRef } from 'react';
import type { AllocationTask } from './resourceUtils';
import { partialAllocationStripeStyle, taskSpanStart } from './resourceUtils';
import { fmtUtcMedium } from '@/lib/formatUtcDate';

export type SpanVariant = 'normal' | 'partial' | 'over' | 'complete';

interface Props {
  task: AllocationTask;
  variant: SpanVariant;
  /** 0–1 fraction from window start */
  leftFraction: number;
  /** 0–1 fraction of window width */
  widthFraction: number;
  /** Container pixel width (used to decide label visibility) */
  containerWidth: number;
  onEdit: (assignmentId: string) => void;
}

const VARIANT_BG: Record<SpanVariant, string> = {
  normal: 'bg-brand-primary',
  partial: 'bg-brand-primary',
  over: 'bg-semantic-critical',
  complete: 'bg-neutral-border',
};

const VARIANT_TEXT: Record<SpanVariant, string> = {
  normal: 'text-white dark:text-navy-900',
  partial: 'text-white dark:text-navy-900',
  over: 'text-white dark:text-navy-900',
  complete: 'text-neutral-text-secondary',
};

export function AllocationSpan({
  task,
  variant,
  leftFraction,
  widthFraction,
  containerWidth,
  onEdit,
}: Props) {
  const spanRef = useRef<HTMLButtonElement>(null);
  const spanPx = widthFraction * containerWidth;
  const showLabel = spanPx >= 48;
  const glyphOnly = variant === 'over' && !showLabel;
  const unitsDisplay = `${Math.round(Number.parseFloat(task.units) * 100)}%`;
  // ADR-0752 / #2677: the displayed span is scheduled_start..early_finish,
  // not early_start's remaining-work window.
  const spanStart = taskSpanStart(task);

  const tooltipLabel = [
    task.name,
    `${unitsDisplay} allocation`,
    spanStart && task.early_finish
      ? `${fmtUtcMedium(spanStart)} – ${fmtUtcMedium(task.early_finish)}`
      : 'unscheduled',
    variant === 'over' ? 'overallocated' : '',
    variant === 'complete' ? 'complete' : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const ariaLabel = [
    `Edit allocation for ${task.name}`,
    `${unitsDisplay}`,
    spanStart && task.early_finish
      ? `${fmtUtcMedium(spanStart)} to ${fmtUtcMedium(task.early_finish)}`
      : 'unscheduled',
    variant === 'over' ? 'overallocated' : '',
    // The completion cue is otherwise the check mark plus opacity-60 — both
    // visual-only, and the button's aria-label overrides its content, so without
    // this the state never reaches a screen reader (rule 6 / WCAG 1.4.1).
    variant === 'complete' ? 'complete' : '',
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <button
      ref={spanRef}
      type="button"
      aria-label={ariaLabel}
      title={tooltipLabel}
      onClick={() => onEdit(task.assignment_id)}
      className={[
        'absolute top-[7px] h-[26px] rounded flex items-center overflow-hidden',
        // min-w-3 is the 12px floor px-1.5 gives every other span, kept without
        // the padding so the lone glyph has that room on a very short bar.
        glyphOnly ? 'justify-center min-w-3' : 'px-1.5',
        'text-xs font-semibold whitespace-nowrap',
        'transition-[filter] duration-100 hover:brightness-90',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
        VARIANT_BG[variant],
        VARIANT_TEXT[variant],
        variant === 'over' ? 'ring-[1.5px] ring-inset ring-semantic-critical/70' : '',
        variant === 'complete' ? 'opacity-60' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        left: `${leftFraction * 100}%`,
        width: `${widthFraction * 100}%`,
        // Partial allocation: diagonal stripe overlay
        ...(variant === 'partial' ? partialAllocationStripeStyle('span') : {}),
      }}
    >
      {glyphOnly && <OverallocBadge variant="glyph" />}
      {showLabel && (
        <>
          <span className="truncate flex-1 min-w-0">
            {variant === 'over' && <OverallocBadge variant="glyph" className="mr-1" />}
            {task.name}
            {task.status === 'COMPLETE' && (
              <CheckIcon
                className="inline-block h-3 w-3 align-[-0.125em] ml-1"
                aria-hidden="true"
              />
            )}
          </span>
          <span className="ml-1 opacity-80 flex-shrink-0">{unitsDisplay}</span>
        </>
      )}
    </button>
  );
}
