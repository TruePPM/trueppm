import { useRef, useState, type KeyboardEvent } from 'react';

import { BoxSwatch, ChartFrame } from './ChartFrame';
import { p1 } from './tokens';
import { fmtUtcMedium, fmtUtcRange, fmtUtcShort } from '@/lib/formatUtcDate';
import { bucketHolding } from '@/lib/histogramBuckets';

export interface HistogramBucket {
  /** ISO date of the LAST day the bucket covers (see `McBucket`). */
  weekStart: string;
  count: number;
}

export interface HistogramMarker {
  key: string;
  label: string;
  /** ISO date; the bar whose days include it is marked. */
  date: string;
}

export interface HistogramChartProps {
  title: string;
  /** The server's sentence, verbatim (ADR-1314). */
  definition?: string;
  buckets: ReadonlyArray<HistogramBucket>;
  markers?: ReadonlyArray<HistogramMarker>;
}

const W = 640;
const H = 150;
const PAD_B = 22;

const DAY_MS = 86_400_000;

/**
 * The finish dates a bar stands for. A bar's first day is the day after the previous
 * label. The first bar has no previous label: it is one day wide when it is the only bar
 * (the server sends one bucket only for a one-day spread) or when the next label is the
 * next day (the server's buckets are equal whole-day widths, and a spread that needs
 * wider ones has far more than two), otherwise its start is not in the payload and it
 * reads "Through <date>" rather than a guessed range.
 */
function bucketDates(buckets: ReadonlyArray<HistogramBucket>, i: number): string {
  const end = buckets[i].weekStart;
  const dayAfter = (iso: string) => new Date(Date.parse(iso) + DAY_MS).toISOString().slice(0, 10);
  if (i === 0) {
    const oneDay = buckets.length === 1 || dayAfter(end) === buckets[1].weekStart;
    return oneDay ? fmtUtcMedium(end) : `Through ${fmtUtcMedium(end)}`;
  }
  const start = dayAfter(buckets[i - 1].weekStart);
  return start >= end ? fmtUtcMedium(end) : fmtUtcRange(start, end);
}

/**
 * Histogram of a finish-date distribution, drawn from the server's buckets as given:
 * each covers a day or more and is labeled with its last day (a forecast saved by 0.4 labeled
 * it with a day inside it, so its dates are approximate). A bar holding a percentile marker is filled in the risk tone AND
 * outlined, and the legend and hidden table name which marker it holds, so meaning
 * never rides on color alone.
 *
 * Each full-height column is a button over the plot, so a short or empty bar is as easy
 * to hit as a tall one. Activating it pins that bar's dates in the readout line (again,
 * or Escape, clears). The button's name carries the same sentence, so assistive
 * technology gets it on focus and the readout needs no live region.
 */
export function HistogramChart({ title, definition, buckets, markers = [] }: HistogramChartProps) {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  const slot = buckets.length > 0 ? W / buckets.length : W;
  const barW = Math.max(1, slot - 2);
  const holding = (i: number): HistogramMarker[] =>
    markers.filter((m) => bucketHolding(buckets, m.date) === i);
  const describe = (i: number): string => {
    const { count } = buckets[i];
    const held = holding(i).map((m) => m.label);
    return [
      bucketDates(buckets, i),
      `${count} ${count === 1 ? 'run' : 'runs'}`,
      ...(held.length > 0 ? [`holds ${held.join(', ')}`] : []),
    ].join(', ');
  };

  // Keyed by label, so a rerun that drops the bucket drops the selection with it. The
  // occurrence number is there because a forecast saved by 0.4 can repeat a label.
  const keys = buckets.map(
    (b, i) =>
      `${b.weekStart}#${buckets.slice(0, i).filter((o) => o.weekStart === b.weekStart).length}`,
  );
  const [selected, setSelected] = useState<string | null>(null);
  const selectedIndex = selected === null ? -1 : keys.indexOf(selected);
  // Roving tab stop: one for the whole plot, moved by the arrow keys (rule 167).
  const [focusIndex, setFocusIndex] = useState(0);
  const tabStop = Math.min(focusIndex, buckets.length - 1);
  const columns = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    if (e.key === 'Escape' && selectedIndex !== -1) {
      e.stopPropagation();
      setSelected(null);
      return;
    }
    const next = {
      ArrowLeft: Math.max(0, i - 1),
      ArrowRight: Math.min(buckets.length - 1, i + 1),
      Home: 0,
      End: buckets.length - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    setFocusIndex(next);
    columns.current[next]?.focus();
  };
  let readout: string | undefined;
  if (selectedIndex !== -1) readout = describe(selectedIndex);
  else if (buckets.length > 0) readout = 'Select a bar to see its finish date.';

  const summary =
    buckets.length === 0
      ? 'No finish-date distribution.'
      : `Simulated finish dates, in groups ending ${fmtUtcShort(buckets[0].weekStart)} to ${fmtUtcShort(buckets.at(-1)!.weekStart)}.`;

  return (
    <ChartFrame
      title={title}
      definition={definition}
      summary={summary}
      readout={readout}
      legend={[
        { label: 'Runs', swatch: <BoxSwatch fill={p1('text-3', 0.45)} /> },
        {
          label: 'Bar holding a percentile',
          swatch: <BoxSwatch fill={p1('risk')} stroke={p1('text-1')} />,
        },
      ]}
      table={
        <table className="sr-only">
          <caption>{title}</caption>
          <thead>
            <tr>
              <th scope="col">Through</th>
              <th scope="col">Runs</th>
              <th scope="col">Holds</th>
            </tr>
          </thead>
          <tbody>
            {buckets.map((b, i) => (
              <tr key={keys[i]}>
                <td>{fmtUtcShort(b.weekStart)}</td>
                <td>{b.count}</td>
                <td>
                  {holding(i)
                    .map((m) => m.label)
                    .join(', ')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    >
      {({ titleId, descId }) => (
        <div className="relative">
          <svg
            viewBox={`0 0 ${W} ${H + PAD_B}`}
            role="img"
            aria-labelledby={titleId}
            aria-describedby={descId}
            className="block h-auto w-full"
          >
            {selectedIndex !== -1 && (
              <rect
                data-testid="histogram-selection"
                x={selectedIndex * slot}
                y={0}
                width={slot}
                height={H}
                fill={p1('text-1', 0.1)}
              />
            )}
            {buckets.map((b, i) => {
              const h = (b.count / max) * (H - 18);
              const held = holding(i);
              const x = i * slot + 1;
              return (
                <g key={keys[i]}>
                  <rect
                    x={x}
                    y={H - h}
                    width={barW}
                    height={h}
                    fill={held.length > 0 ? p1('risk') : p1('text-3', 0.45)}
                    stroke={held.length > 0 ? p1('text-1') : undefined}
                    strokeWidth={held.length > 0 ? 1.5 : 0}
                  />
                  {held.length > 0 && (
                    <text
                      x={x + barW / 2}
                      y={Math.max(11, H - h - 4)}
                      textAnchor="middle"
                      fontSize={11}
                      fontWeight={600}
                      fill={p1('text-1')}
                    >
                      {held.map((m) => m.label).join('/')}
                    </text>
                  )}
                </g>
              );
            })}
            <line x1={0} x2={W} y1={H} y2={H} stroke={p1('hairline-strong')} />
            {buckets.length > 0 && (
              <>
                <text x={0} y={H + 15} fontSize={11} fill={p1('text-2')}>
                  {fmtUtcShort(buckets[0].weekStart)}
                </text>
                <text x={W} y={H + 15} fontSize={11} fill={p1('text-2')} textAnchor="end">
                  {fmtUtcShort(buckets.at(-1)!.weekStart)}
                </text>
              </>
            )}
            {selectedIndex !== -1 && (
              <line
                x1={selectedIndex * slot}
                x2={(selectedIndex + 1) * slot}
                y1={H}
                y2={H}
                stroke={p1('text-1')}
                strokeWidth={4}
              />
            )}
          </svg>
          {buckets.length > 0 && (
            <div
              role="group"
              aria-label={`${title}: bars`}
              className="absolute inset-x-0 top-0 flex"
              style={{ height: `${(H / (H + PAD_B)) * 100}%` }}
            >
              {buckets.map((_, i) => (
                <button
                  key={keys[i]}
                  ref={(el) => {
                    columns.current[i] = el;
                  }}
                  type="button"
                  tabIndex={i === tabStop ? 0 : -1}
                  aria-label={describe(i)}
                  aria-pressed={i === selectedIndex}
                  className="h-full min-w-0 flex-1 cursor-pointer rounded-sm focus:outline-none focus:ring-2 focus:ring-inset focus:ring-p1-focus"
                  onClick={() => {
                    setFocusIndex(i);
                    setSelected(i === selectedIndex ? null : keys[i]);
                  }}
                  onKeyDown={(e) => onKeyDown(e, i)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </ChartFrame>
  );
}
