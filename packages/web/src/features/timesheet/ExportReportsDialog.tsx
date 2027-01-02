/**
 * Pick the weeks for the reviewer's CSV: every direct report, planned beside logged by
 * project (ADR-1810 §8). The server covers whole weeks and refuses more than
 * {@link EXPORT_MAX_WEEKS}, so the range is checked here and said before the request.
 */
import { useId, useState } from 'react';
import { ModalDialog } from '@/components/page2/ModalDialog';
import { FOCUS_RING } from '@/components/page2/classes';
import { toast } from '@/components/Toast';
import { useReportExport } from '@/hooks/useTimesheetReview';
import { extractValidationMessage } from '@/lib/apiError';
import { EXPORT_MAX_WEEKS, weeksCovered } from './reviewModel';
import { addDaysIso, mondayOf } from './weekModel';

function rangeProblem(start: string, end: string): string | null {
  if (!start || !end) return 'Choose both dates.';
  if (start > end) return 'The first date must be on or before the last.';
  const weeks = weeksCovered(start, end);
  return weeks > EXPORT_MAX_WEEKS
    ? `An export covers at most ${EXPORT_MAX_WEEKS} weeks. This range covers ${weeks}.`
    : null;
}

export function ExportReportsDialog({ week, onClose }: { week: string; onClose: () => void }) {
  // The four weeks ending with the one on screen.
  const [start, setStart] = useState(() => addDaysIso(week, -21));
  const [end, setEnd] = useState(() => addDaysIso(week, 6));
  const exporter = useReportExport();
  const fromId = useId();
  const toId = useId();
  const noteId = useId();
  const problem = rangeProblem(start, end);
  const weeks = problem === null ? weeksCovered(start, end) : 0;

  const download = () => {
    if (problem !== null || exporter.isPending) return;
    exporter.mutate(
      {
        path: '/me/reports/export/',
        params: { start, end },
        filename: `timesheets-${mondayOf(start)}-to-${mondayOf(end)}.csv`,
      },
      {
        onSuccess: () => {
          toast.info('CSV downloaded.');
          onClose();
        },
      },
    );
  };

  // not a placeholder (rule 122 scope): disabled only while the range is refused or a request is pending
  const button = `inline-flex min-h-[44px] items-center justify-center rounded-lg px-4 text-sm font-medium max-md:min-h-[52px] disabled:opacity-60 ${FOCUS_RING}`;
  const input = `min-h-[44px] w-full rounded-lg border border-p1-hairline-strong bg-p1-surface-1 px-2 text-sm text-p1-text-1 ${FOCUS_RING}`;
  const dates = [
    { id: fromId, label: 'From', value: start, set: setStart },
    { id: toId, label: 'To', value: end, set: setEnd },
  ];

  return (
    <ModalDialog
      open
      onClose={onClose}
      busy={exporter.isPending}
      title="Export your reports' hours"
      description="Planned, logged here and logged in Jira, one row for each person, week and project. A draft week has no hours."
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            disabled={exporter.isPending}
            className={`${button} border border-p1-hairline-strong text-p1-text-1`}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={download}
            disabled={problem !== null}
            aria-disabled={exporter.isPending || undefined}
            aria-describedby={noteId}
            className={`${button} bg-p1-brand text-p1-on-brand`}
          >
            {exporter.isPending ? 'Exporting…' : 'Download CSV'}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          {dates.map((d) => (
            <div key={d.label}>
              <label htmlFor={d.id} className="mb-1 block text-sm text-p1-text-1">
                {d.label}
              </label>
              <input
                id={d.id}
                type="date"
                required
                value={d.value}
                onChange={(e) => d.set(e.target.value)}
                className={input}
              />
            </div>
          ))}
        </div>
        <p id={noteId} role="status" className="m-0 text-xs text-p1-text-2">
          {problem ?? `${weeks} whole ${weeks === 1 ? 'week' : 'weeks'}, Monday to Sunday.`}
        </p>
        {exporter.isError && (
          <p role="alert" className="m-0 text-sm text-p1-risk-text">
            <span aria-hidden="true">◆ </span>
            {extractValidationMessage(
              exporter.error,
              'The export failed. Check your connection and try again.',
            )}
          </p>
        )}
      </div>
    </ModalDialog>
  );
}
