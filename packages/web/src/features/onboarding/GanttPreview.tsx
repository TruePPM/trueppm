import { useMemo } from 'react';
import type { ProjectTemplatePreviewTask } from '@/api/types';
import { fmtUtcMedium, fmtUtcParts, fmtUtcShort } from '@/lib/formatUtcDate';

const DAY_MS = 86_400_000;
/** Rows drawn. A template may carry 2,000; a preview needs the shape, not every row. */
export const MAX_ROWS = 200;
const MAX_TICKS = 4;

/** Whole days since the epoch for an ISO date. Used only to place bars, never to restate a figure. */
function day(iso: string): number {
  return Math.round(Date.parse(iso) / DAY_MS);
}

interface Scale {
  first: number;
  /** Exclusive end, so a one-day bar has width. */
  end: number;
  startLabel: string;
  finishLabel: string;
  ticks: { left: number; label: string }[];
}

function buildScale(tasks: ProjectTemplatePreviewTask[]): Scale | null {
  let first = Infinity;
  let end = -Infinity;
  for (const t of tasks) {
    if (t.early_start === null || t.early_finish === null) continue;
    first = Math.min(first, day(t.early_start));
    end = Math.max(end, day(t.early_finish) + 1);
  }
  if (end <= first) return null;
  const months: Date[] = [];
  const cursor = new Date(first * DAY_MS);
  cursor.setUTCDate(1);
  while (cursor.getTime() < end * DAY_MS) {
    if (cursor.getTime() >= first * DAY_MS) months.push(new Date(cursor));
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  const every = Math.max(1, Math.ceil(months.length / MAX_TICKS));
  return {
    first,
    end,
    startLabel: fmtUtcShort(new Date(first * DAY_MS).toISOString()),
    finishLabel: fmtUtcShort(new Date((end - 1) * DAY_MS).toISOString()),
    ticks: months
      .filter((_, i) => i % every === 0)
      .map((m) => ({
        left: ((m.getTime() / DAY_MS - first) / (end - first)) * 100,
        label: fmtUtcParts(m, { month: 'short' }),
      }))
      // Leave the ends to the start and finish labels.
      .filter((t) => t.left > 25 && t.left < 70),
  };
}

function durationText(t: ProjectTemplatePreviewTask): string {
  const { optimistic_duration: o, most_likely_duration: m, pessimistic_duration: p } = t;
  if (o !== null && m !== null && p !== null) return `${o}/${m}/${p}d`;
  return `${t.duration}d`;
}

function Bar({ task, scale }: { task: ProjectTemplatePreviewTask; scale: Scale }) {
  if (task.early_start === null || task.early_finish === null) return null;
  const span = scale.end - scale.first;
  const pct = (d: number) => ((d - scale.first) / span) * 100;
  // The fill says what the row is; the red frame alone says critical, as on the Schedule.
  const frame = task.is_critical ? 'border-2 border-semantic-critical' : '';
  if (task.kind === 'milestone' || task.kind === 'gate') {
    const at = day(task.early_finish) + (task.milestone_at_day_end ? 1 : 0);
    return (
      <span
        data-critical={task.is_critical === true}
        className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rotate-45 bg-brand-accent ${frame}`}
        style={{ left: `${pct(at)}%` }}
      />
    );
  }
  const left = pct(day(task.early_start));
  const width = pct(day(task.early_finish) + 1) - left;
  return (
    <span
      data-critical={task.is_critical === true}
      className={
        'absolute top-1/2 min-w-[3px] -translate-y-1/2 rounded-sm ' +
        (task.kind === 'phase' ? 'h-2 bg-neutral-text-secondary ' : 'h-4 bg-p1-info ') +
        frame
      }
      style={{ left: `${left}%`, width: `${width}%` }}
    />
  );
}

/** Read-only bars for a template preview: names, durations and server dates, critical path framed in red. */
export function GanttPreview({ tasks }: { tasks: ProjectTemplatePreviewTask[] }) {
  const scale = useMemo(() => buildScale(tasks), [tasks]);
  if (scale === null) return null;
  const rows = tasks.slice(0, MAX_ROWS);
  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-text-secondary">
        <span>
          Durations are working days
          {tasks.some((t) => t.optimistic_duration !== null) &&
            '; three numbers are best / likely / worst case'}
          .
        </span>
        <span className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="h-3 w-5 rounded-sm border-2 border-semantic-critical"
          />
          <span aria-hidden="true" className="text-semantic-critical">
            ▲
          </span>
          Critical path
        </span>
      </div>
      {/* A scroller with nothing focusable inside needs its own tab stop (WCAG 2.1.1). */}
      {/* eslint-disable jsx-a11y/no-noninteractive-tabindex */}
      <div
        role="region"
        aria-label="Schedule preview"
        tabIndex={0}
        className="mt-2 max-h-96 overflow-auto rounded-card border border-neutral-border bg-neutral-surface focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
      >
        <table className="w-full table-fixed text-left text-xs md:min-w-[26rem]">
          <thead className="sticky top-0 z-10 bg-neutral-surface text-neutral-text-secondary">
            <tr className="border-b border-neutral-border">
              <th scope="col" className="w-2/5 px-3 py-2 font-medium">
                Task
              </th>
              <th scope="col" className="hidden w-20 px-2 py-2 font-medium md:table-cell">
                Duration
              </th>
              <th scope="col" className="px-2 py-2 font-medium">
                <span className="sr-only">Dates</span>
                <span aria-hidden="true" className="relative block h-4">
                  <span className="absolute left-0">{scale.startLabel}</span>
                  <span className="absolute right-0">{scale.finishLabel}</span>
                  {scale.ticks.map((t) => (
                    <span key={t.left} className="absolute" style={{ left: `${t.left}%` }}>
                      {t.label}
                    </span>
                  ))}
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const dates =
                t.early_start === null || t.early_finish === null
                  ? 'Not scheduled'
                  : `${fmtUtcShort(t.early_start)} to ${fmtUtcMedium(t.early_finish)}`;
              return (
                <tr key={t.id} className="h-8 border-b border-neutral-border/55 last:border-b-0">
                  <th
                    scope="row"
                    title={t.name}
                    className={`truncate px-3 text-neutral-text-primary ${t.kind === 'phase' ? 'font-semibold' : 'font-normal'}`}
                    style={{ paddingLeft: `${0.75 + Math.min(t.depth, 4) * 0.75}rem` }}
                  >
                    {t.is_critical && (
                      <>
                        <span aria-hidden="true" className="mr-1 text-semantic-critical">
                          ▲
                        </span>
                        <span className="sr-only">Critical: </span>
                      </>
                    )}
                    {t.name}
                  </th>
                  <td className="tppm-mono hidden px-2 text-neutral-text-secondary md:table-cell">
                    {durationText(t)}
                  </td>
                  <td className="px-2" title={dates}>
                    <span className="sr-only">{dates}</span>
                    <span aria-hidden="true" className="relative block h-8">
                      <Bar task={t} scale={scale} />
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {/* eslint-enable jsx-a11y/no-noninteractive-tabindex */}
      {tasks.length > rows.length && (
        <p className="mt-2 text-xs text-neutral-text-secondary">
          Showing the first {rows.length} of {tasks.length} rows. The finish dates cover all of
          them.
        </p>
      )}
    </div>
  );
}
