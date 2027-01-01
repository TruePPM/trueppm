import { compareCodeUnits } from '@/lib/compareStrings';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import type { PublicStatusUpdatePhase, PublicStatusUpdatePhases } from './statusUpdateShareApi';

/** A phase the server could not compare says why instead of printing a slip. */
const REASON_COPY: Record<NonNullable<PublicStatusUpdatePhase['variance_reason']>, string> = {
  no_baseline: 'No commitment set',
  not_in_baseline: 'Not in the commitment',
  no_cpm_finish: 'No computed finish',
};

function slipText(phase: PublicStatusUpdatePhase): string {
  const days = phase.variance_days;
  if (days == null) {
    return phase.variance_reason ? REASON_COPY[phase.variance_reason] : '—';
  }
  if (days === 0) return 'On commitment';
  return days > 0 ? `+${days}d late` : `−${-days}d early`;
}

function range(start: string | null, finish: string | null): string | null {
  if (!start && !finish) return null;
  return `${start ? fmtUtcMedium(start) : 'no start'} – ${finish ? fmtUtcMedium(finish) : 'no finish'}`;
}

const DAY_MS = 86_400_000;

interface Axis {
  first: string;
  last: string;
  from: number;
  length: number;
}

/** One axis for every row, over the earliest and latest date on either span. */
function dateAxis(items: PublicStatusUpdatePhase[]): Axis | null {
  const dates = items
    .flatMap((p) => [p.cpm_start, p.cpm_finish, p.baseline_start, p.baseline_finish])
    .filter((d): d is string => d != null)
    .sort(compareCodeUnits);
  if (dates.length === 0) return null;
  const first = dates[0];
  const last = dates[dates.length - 1];
  // A finish date is the whole of that day, so the axis ends where the last one does.
  return {
    first,
    last,
    from: Date.parse(first),
    length: Date.parse(last) - Date.parse(first) + DAY_MS,
  };
}

/** Where a span sits on the axis; null when it has no date to draw. */
function barStyle(axis: Axis, start: string | null, finish: string | null) {
  const a = start ?? finish;
  const b = finish ?? start;
  if (!a || !b) return null;
  const left = ((Date.parse(a) - axis.from) / axis.length) * 100;
  const width = (Math.max(Date.parse(b) - Date.parse(a) + DAY_MS, 0) / axis.length) * 100;
  // At least 4px, so a one-day phase stays visible, and never past the track's end.
  return { left: `min(${left}%, calc(100% - 4px))`, width: `max(${width}%, 4px)` };
}

function PhaseRow({ phase, axis }: { phase: PublicStatusUpdatePhase; axis: Axis | null }) {
  const plan = range(phase.cpm_start, phase.cpm_finish);
  const commitment = range(phase.baseline_start, phase.baseline_finish);
  const planBar = axis && barStyle(axis, phase.cpm_start, phase.cpm_finish);
  const commitmentBar = axis && barStyle(axis, phase.baseline_start, phase.baseline_finish);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_minmax(0,3fr)_minmax(0,1.5fr)]">
      <span className="break-words text-sm text-p1-text-1 md:order-1">{phase.name}</span>
      <span className="text-right text-xs text-p1-text-2 md:order-4">{slipText(phase)}</span>
      {/* The bars repeat the text beside them, so assistive tech skips them. */}
      <div aria-hidden="true" className="relative col-span-2 h-4 md:order-2 md:col-span-1">
        {commitmentBar && (
          <span
            className="absolute inset-y-0.5 rounded-sm border border-p1-text-2"
            style={commitmentBar}
            data-testid="share-phase-commitment-bar"
          />
        )}
        {planBar && (
          <span
            className="absolute top-1/2 h-1.5 -translate-y-1/2 bg-p1-text-2"
            style={planBar}
            data-testid="share-phase-plan-bar"
          />
        )}
      </div>
      <span className="col-span-2 flex flex-wrap gap-x-2 font-mono text-xs md:order-3 md:col-span-1 md:flex-col">
        <span className="text-p1-text-1">{plan ?? 'No dates'}</span>
        {commitment && <span className="text-p1-text-2">commitment {commitment}</span>}
      </span>
    </li>
  );
}

/**
 * The frozen phases of an opted-in status share (#5610, ADR-1756 U3): each phase's
 * plan span, the commitment behind it, and the slip in working days. Every value is
 * the server's; the only arithmetic here places bars on a shared date axis. Nothing
 * is focusable and nothing is fetched.
 */
export function StatusSharePhases({ phases }: { phases: PublicStatusUpdatePhases }) {
  const { state, items, truncated } = phases;
  const axis = dateAxis(items);
  return (
    <div className="flex flex-col gap-2" data-testid="share-phases">
      <h4 className="text-xs text-p1-text-2">Phases</h4>
      {state === 'not_captured' ? (
        <p className="text-sm text-p1-text-2">
          This update was posted before phases were recorded.
        </p>
      ) : items.length === 0 ? (
        <p className="text-sm text-p1-text-2">
          The plan had no phases when this update was posted.
        </p>
      ) : (
        <>
          <p className="text-xs text-p1-text-2">
            {axis ? 'Solid bar = plan, outline = commitment. ' : ''}Slip is in working days.
          </p>
          <ul className="flex flex-col gap-3">
            {items.map((phase, i) => (
              <PhaseRow key={i} phase={phase} axis={axis} />
            ))}
          </ul>
          {axis && (
            <div className="grid grid-cols-1 gap-x-3 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_minmax(0,3fr)_minmax(0,1.5fr)]">
              <p className="flex justify-between gap-2 font-mono text-xs text-p1-text-2 md:col-start-2">
                <span>{fmtUtcMedium(axis.first)}</span>
                <span>{fmtUtcMedium(axis.last)}</span>
              </p>
            </div>
          )}
          {truncated && (
            <p className="text-xs text-p1-text-2">
              Only the first {items.length} phases were recorded.
            </p>
          )}
        </>
      )}
    </div>
  );
}
