import { StatusChip, type StatusTone } from '@/components/page2/StatusChip';
import type { TimesheetStatus } from '@/api/types';

/**
 * The words and tones of a week's review state. A glyph and a word on every one (rule 120).
 * Returned and Not submitted are neutral outlines, never red: a returned week is a request
 * for another look, not a failure (Pass 3).
 */
export const STATUS_CHIP: Record<TimesheetStatus, { tone: StatusTone; label: string }> = {
  draft: { tone: 'neutral', label: 'Not submitted' },
  submitted: { tone: 'info', label: 'Submitted' },
  approved: { tone: 'ok', label: 'Approved' },
  returned: { tone: 'neutral', label: 'Returned' },
};

/** A review state as a chip; the shared word and tone for the track and the approval queue. */
export function TimesheetStatusChip({
  status,
  'data-testid': testId,
}: {
  status: TimesheetStatus;
  'data-testid'?: string;
}) {
  const { tone, label } = STATUS_CHIP[status];
  return <StatusChip tone={tone} label={label} data-testid={testId} />;
}

type StepState = 'done' | 'current' | 'upcoming';

interface Step {
  key: string;
  label: string;
  state: StepState;
}

function stepsFor(status: TimesheetStatus): Step[] {
  const last = status === 'returned' ? 'Returned' : 'Approved';
  const idx = { draft: 0, submitted: 1, approved: 2, returned: 2 }[status];
  const state = (i: number): StepState => (i < idx ? 'done' : i === idx ? 'current' : 'upcoming');
  return [
    { key: 'draft', label: 'Draft', state: state(0) },
    { key: 'submitted', label: 'Submitted', state: state(1) },
    { key: 'final', label: last, state: state(2) },
  ];
}

const GLYPH: Record<StepState, string> = { done: '✓', current: '●', upcoming: '○' };

/**
 * The three-step track: Draft, Submitted, then Approved or Returned. The current step is
 * the status chip; earlier steps are checked, later ones hollow. A draft week reads
 * "Not submitted" on its current step so the chip words match the queue's.
 */
export function TimesheetStateTrack({ status }: { status: TimesheetStatus }) {
  return (
    <ol
      aria-label="Timesheet state"
      data-testid="timesheet-state-track"
      className="m-0 flex list-none items-center gap-2 p-0 text-xs text-p1-text-2"
    >
      {stepsFor(status).map((s, i) => (
        <li key={s.key} aria-current={s.state === 'current' ? 'step' : undefined} className="flex items-center gap-2">
          {i > 0 && (
            <span aria-hidden="true" className="text-p1-text-3">
              ›
            </span>
          )}
          {s.state === 'current' ? (
            <TimesheetStatusChip status={status} data-testid="timesheet-status-chip" />
          ) : (
            <span className="inline-flex items-center gap-1">
              <span aria-hidden="true">{GLYPH[s.state]}</span>
              {s.label}
              <span className="sr-only">{s.state === 'done' ? ' (done)' : ' (not reached)'}</span>
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}
