import { useId, useRef, useState } from 'react';
import type {
  AllocationContribution,
  AllocationResolution,
  AllocationVerdict,
  AllocationWithheld,
} from '@/api/types';
import { Button } from '@/components/Button';
import { OverallocBadge } from '@/components/Overalloc';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { fmtUtcMedium, fmtUtcRange } from '@/lib/formatUtcDate';

/** The server's bound on the stored reason. */
const REASON_MAX = 500;

/** `bulk` is one allocation set on several assignments at once. */
export type AllocationChange = 'booking' | 'assignment' | 'bulk';

const CHANGE_NOUN: Record<AllocationChange, string> = {
  booking: 'booking',
  assignment: 'assignment',
  bulk: 'change',
};

export interface AllocationVerdictPanelProps {
  /** The server's verdict. The panel renders nothing when it fits. */
  verdict: AllocationVerdict;
  personName: string;
  /** What is being judged; only the wording changes. */
  change: AllocationChange;
  /** Save over the ceiling. Called only with a non-empty, trimmed reason. */
  onAccept: (reason: string) => void;
  /** Take the shorter window. Leave out where the caller cannot change dates. */
  onShorten?: (start: string, end: string) => void;
  /** Take the later window. Leave out where the caller cannot change dates. */
  onMove?: (start: string, end: string) => void;
  /** Names the accepting button where accepting does not save by itself. */
  acceptLabel?: string;
  /** A save is in flight: every way out is inert. */
  busy?: boolean;
}

function contributionLabel(line: AllocationContribution, change: AllocationChange): string {
  switch (line.kind) {
    case 'this_change':
      // A booking holds the whole project's draw, so its line can exceed the booked share
      // when the person's tasks here already come to more.
      if (change === 'booking') return 'This project, with this booking';
      return change === 'bulk' ? 'Selected work on this project' : 'This assignment';
    case 'this_project':
      return 'Other work on this project';
    case 'other_project':
      return line.project_name ?? 'Another project';
    case 'time_off':
      return 'Time off';
    default:
      return 'Other work';
  }
}

/** A withheld peak is said in words: a blank or a 0 would read as a good outcome. */
function peakText(pct: number | null, reason: AllocationWithheld | null): string {
  if (pct !== null) return `Peak ${pct}%`;
  return reason === 'withheld' ? 'Peak withheld' : 'Peak not available';
}

interface WayOutProps {
  title: string;
  detail: string;
  /** Said when the server found no such window. */
  none: string;
  resolution: AllocationResolution;
  action: string;
  onTake: (start: string, end: string) => void;
  busy: boolean;
}

function WayOut({ title, detail, none, resolution, action, onTake, busy }: WayOutProps) {
  const { available, start, end } = resolution;
  const usable = available && start !== null && end !== null;
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-p1-hairline py-2">
      <p className="min-w-0 flex-1 basis-48 text-sm text-p1-text-1">
        <span className="font-medium">{title}</span>{' '}
        <span className="text-p1-text-2">
          {usable
            ? `${detail} ${fmtUtcRange(start, end)}. ${peakText(resolution.peak_pct, resolution.peak_reason)}.`
            : none}
        </span>
      </p>
      {usable && (
        <Button
          variant="secondary"
          className={PAGE_BUTTON}
          disabled={busy}
          onClick={() => onTake(start, end)}
        >
          {action}
        </Button>
      )}
    </li>
  );
}

/**
 * Why a booking or assignment breaks someone's ceiling, and the ways out of it.
 *
 * Shown inline, before anything is saved: the first week that breaks, what it comes to
 * against the person's own ceiling, every line that adds up to it, then shorten, move,
 * or accept with a reason. All figures are the server's; one the reader may not see
 * arrives null and is written as "withheld".
 *
 * It holds no request state, so any surface with a verdict can mount it.
 */
export function AllocationVerdictPanel({
  verdict,
  personName,
  change,
  onAccept,
  onShorten,
  onMove,
  acceptLabel = 'Save over the ceiling',
  busy = false,
}: AllocationVerdictPanelProps) {
  const headingId = useId();
  const reasonId = useId();
  const errorId = useId();
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const [reason, setReason] = useState('');
  const [reasonMissing, setReasonMissing] = useState(false);

  const week = verdict.first_breaking_week;
  if (verdict.fits || !week) return null;
  const { resolutions } = verdict;

  function accept() {
    if (busy) return;
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonMissing(true);
      reasonRef.current?.focus();
      return;
    }
    onAccept(trimmed);
  }

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3 rounded-md border border-semantic-critical/40 bg-p1-surface-1 p-3"
    >
      {/* Only the finding is announced; the form below it is not part of the alert. */}
      <div role="alert" className="flex flex-col gap-1">
        <h3 id={headingId} className="text-sm font-semibold text-semantic-critical">
          <OverallocBadge variant="glyph" /> Over the ceiling in the week of{' '}
          {fmtUtcMedium(week.week_start)}
        </h3>
        <p className="text-sm text-p1-text-1">
          {week.load_pct === null
            ? `This ${CHANGE_NOUN[change]} takes ${personName} over a ceiling of ${week.ceiling_pct}%. The total is withheld because it includes work on projects whose load you can't read.`
            : `This ${CHANGE_NOUN[change]} takes ${personName} to ${week.load_pct}% against a ceiling of ${week.ceiling_pct}%.`}
          {week.current_load_pct !== null && ` Without it, that week is at ${week.current_load_pct}%.`}
        </p>
      </div>

      <ul aria-label="What adds up to that week" className="flex flex-col text-sm">
        {week.contributions.map((line, i) => (
          <li
            key={`${line.kind}-${line.project_id ?? i}`}
            className="flex justify-between gap-4 py-0.5 text-p1-text-2"
          >
            <span className="min-w-0 break-words">{contributionLabel(line, change)}</span>{' '}
            <span className="shrink-0 font-mono tabular-nums text-p1-text-1">
              {line.pct === null ? 'Withheld' : `${line.pct}%`}
            </span>
          </li>
        ))}
      </ul>

      {resolutions && (onShorten ?? onMove) && (
        <ul aria-label="Dates that fit" className="flex flex-col">
          {onShorten && (
            <WayOut
              title="Shorten."
              detail="End before that week:"
              none="The first week already breaks, so no earlier end fits."
              resolution={resolutions.shorten}
              action="Use shorter dates"
              onTake={onShorten}
              busy={busy}
            />
          )}
          {onMove && (
            <WayOut
              title="Move."
              detail="Same length, starting later:"
              none="No later start fits in the weeks checked."
              resolution={resolutions.move}
              action="Use later dates"
              onTake={onMove}
              busy={busy}
            />
          )}
        </ul>
      )}

      <div className="flex flex-col gap-2 border-t border-p1-hairline pt-3">
        <label htmlFor={reasonId} className="text-sm font-medium text-p1-text-1">
          Or accept the overage: why is this OK?
        </label>
        <textarea
          id={reasonId}
          ref={reasonRef}
          rows={2}
          maxLength={REASON_MAX}
          required
          value={reason}
          readOnly={busy}
          aria-invalid={reasonMissing || undefined}
          aria-describedby={reasonMissing ? errorId : undefined}
          onChange={(e) => {
            setReason(e.target.value);
            setReasonMissing(false);
          }}
          className={`w-full rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 py-2 text-sm text-p1-text-1 max-md:text-base ${FOCUS_RING}`}
        />
        {reasonMissing && (
          <p id={errorId} role="alert" className="text-sm text-semantic-critical">
            Enter a reason to save over the ceiling.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {/* aria-disabled while saving: a failed save must leave focus on this button. */}
          <Button
            variant="secondary"
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className={`${PAGE_BUTTON} aria-disabled:cursor-default aria-disabled:opacity-50`}
            aria-disabled={busy || undefined}
            onClick={accept}
          >
            {acceptLabel}
          </Button>
          {resolutions && (
            <span className="text-xs text-p1-text-2">
              {peakText(resolutions.accept.peak_pct, resolutions.accept.peak_reason)}. The reason is
              kept with the {CHANGE_NOUN[change]}.
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
