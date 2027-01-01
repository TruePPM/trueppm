import { useRef, useState, type KeyboardEvent } from 'react';
import { HEAT_SEAT_MARK, HEAT_START_MARK } from '@/components/page2/heatGridMarks';
import { heatFill, heatInk } from '@/features/charts/heat';
import { HeatLegendLine } from '@/features/people/LoadHeatMap';
import { gridMove } from '@/features/people/gridKeys';
import { isOverBand, loadBand, loadBandCell } from '@/features/people/loadBand';
import { BookingMark, loadMarkWords, type LoadMarks } from '@/features/people/loadMarks';
import { formatRelative } from '@/lib/formatRelative';
import { fmtUtcShort } from '@/lib/formatUtcDate';

export interface HeatGrid13Row {
  id: string;
  name: string;
  /** One server `load_pct` per week, null where the server could not compute it. */
  loads: (number | null)[];
  /**
   * The server's over verdict per week. Needed only for work booked in a week with no
   * capacity, which is over and has no percent; without it such a cell reads as a dash.
   */
  over?: boolean[];
  /** Weeks whose load includes a full-time estimate; marked with "≈". */
  estimated?: boolean[];
  /** Per week, the booking and busiest-day marks, drawn as the People heat map draws them. */
  marks?: LoadMarks[];
}

export interface HeatGrid13Props {
  /** Accessible name of the table, e.g. "Team load, next 13 weeks". */
  label: string;
  /** Week start dates (ISO): 13 of them, or the slice of them a phone shows. */
  weeks: string[];
  rows: HeatGrid13Row[];
  /** A seat that does not exist yet, drawn outlined and labeled "modeled". */
  modeledSeat?: HeatGrid13Row;
  /** The week the modeled change starts; its column gets a dashed marker. */
  startWeek?: string;
  /** The server's definition of the figure (`definitions.load_pct`). */
  definition?: string;
  /** The server's `as_of` instant (ISO). */
  asOf?: string;
  /** Off for the first of two stacked grids, so the legend prints once. */
  legend?: boolean;
}

// The header cell has no fill under it, so a plain border is enough there.
const START = 'border-l-2 border-dashed border-p1-text-1';

// Set, not content-sized: see "share a week axis" below. A week fits "▲ ≈140%", and all
// 13 fit beside the parameter column at 1440.
const WEEK_COLUMN = 'w-[3.25rem] min-w-[3.25rem] max-w-[3.25rem]';
const NAME_COLUMN = 'w-28 min-w-28 max-w-28 md:w-44 md:min-w-44 md:max-w-44';

/**
 * Pass 3 person x week grid (#4802). Cell banding, fill, ink and legend are the
 * People heat map's own (`loadBand` / `chart-heat`), so one load can never wear
 * two colors. A read-only grid in the WAI-ARIA pattern: one cell is the tab stop
 * (roving tabindex), and focus moves only in the key handler (rule 280), with the
 * People heat map's keys. Moving focus scrolls the cell into view, so the scroller
 * needs no tab stop of its own (rule 360); the scroll margin keeps that cell clear of
 * the sticky name column. Column widths are fixed, so two
 * grids stacked on one page share a week axis. Nothing here derives a figure.
 */
export function HeatGrid13({
  label,
  weeks,
  rows,
  modeledSeat,
  startWeek,
  definition,
  asOf,
  legend = true,
}: HeatGrid13Props) {
  const [active, setActive] = useState<[number, number]>([0, 0]);
  const cellRefs = useRef(new Map<string, HTMLTableCellElement>());
  if (rows.length === 0 && !modeledSeat) {
    return <p className="text-sm text-p1-text-2">No one to show in these weeks.</p>;
  }

  const all = modeledSeat ? [...rows, modeledSeat] : rows;
  const [ar, ac] = [Math.min(active[0], all.length - 1), Math.min(active[1], weeks.length - 1)];

  const onKeyDown = (e: KeyboardEvent, r: number, c: number) => {
    const to = gridMove(e.key, e.ctrlKey, [r, c], [all.length, weeks.length]);
    if (!to) return;
    e.preventDefault();
    setActive(to);
    cellRefs.current.get(to.join(':'))?.focus();
  };

  const renderRow = (row: HeatGrid13Row, r: number, modeled: boolean) => (
    <tr key={row.id} data-modeled={modeled || undefined}>
      <th
        scope="row"
        className={`sticky left-0 z-[1] h-11 bg-p1-surface-1 px-2 text-left text-sm font-normal text-p1-text-1 ${NAME_COLUMN}`}
      >
        <span className="block truncate" title={row.name}>
          {row.name}
        </span>
        {modeled && <span className="block text-xs text-p1-text-2"> (modeled seat)</span>}
        {modeled && <span aria-hidden="true" data-mark="seat" className={HEAT_SEAT_MARK} />}
      </th>
      {weeks.map((week, i) => {
        const pct = row.loads[i] ?? null;
        const band = pct == null && row.over?.[i] ? 'gt115' : loadBand(pct);
        const heat = loadBandCell(band);
        const estimated = row.estimated?.[i] === true;
        const marks = row.marks?.[i];
        return (
          <td
            key={week}
            role="gridcell"
            ref={(el) => {
              if (el) cellRefs.current.set(`${r}:${i}`, el);
              else cellRefs.current.delete(`${r}:${i}`);
            }}
            tabIndex={r === ar && i === ac ? 0 : -1}
            onFocus={() => setActive([r, i])}
            onKeyDown={(e) => onKeyDown(e, r, i)}
            data-band={band}
            data-start={week === startWeek || undefined}
            className={`chart-heat relative h-11 ${WEEK_COLUMN} scroll-ml-28 px-0 text-center text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-inset focus:ring-p1-focus md:scroll-ml-44`}
            style={{ background: heatFill(heat), color: heatInk(heat) }}
          >
            {isOverBand(band) && <span aria-hidden="true">▲&nbsp;</span>}
            {marks?.busiestDayOver && <span aria-hidden="true">△&nbsp;</span>}
            {estimated && <span aria-hidden="true">≈</span>}
            {pct == null ? (
              <>
                <span aria-hidden="true">–</span>
                <span className="sr-only">no capacity</span>
              </>
            ) : (
              `${pct}%`
            )}
            {isOverBand(band) && <span className="sr-only"> over-allocated</span>}
            {estimated && <span className="sr-only"> includes a full-time estimate</span>}
            {marks && <span className="sr-only">{loadMarkWords(marks)}</span>}
            {marks?.booking && <BookingMark />}
            {modeled && <span aria-hidden="true" data-mark="seat" className={HEAT_SEAT_MARK} />}
            {week === startWeek && (
              <span aria-hidden="true" data-mark="start" className={HEAT_START_MARK} />
            )}
          </td>
        );
      })}
    </tr>
  );

  return (
    <div className="flex flex-col gap-3">
      {/* `relative` keeps the cells' sr-only spans inside this scroller; without it
          they escape and widen the page. */}
      <div className="relative overflow-x-auto">
        <table role="grid" aria-label={label} className="border-separate border-spacing-px">
          <thead>
            <tr>
              <th
                scope="col"
                className={`sticky left-0 z-[1] bg-p1-surface-1 px-2 text-left text-xs ${NAME_COLUMN}`}
              >
                <span className="text-p1-text-3">Person</span>
              </th>
              {weeks.map((week) => (
                <th
                  key={week}
                  scope="col"
                  className={`h-11 ${WEEK_COLUMN} px-0 align-bottom text-xs font-medium text-p1-text-3 ${
                    week === startWeek ? START : ''
                  }`}
                >
                  {fmtUtcShort(week)}
                  {week === startWeek && <span className="block text-p1-text-1">Starts</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => renderRow(row, r, false))}
            {modeledSeat && renderRow(modeledSeat, rows.length, true)}
          </tbody>
        </table>
      </div>
      {legend && <HeatLegendLine />}
      {(definition || asOf) && (
        <p className="text-xs text-p1-text-2">
          {definition}
          {asOf && (
            <span className="text-p1-text-3">
              {definition ? ' · ' : ''}as of {formatRelative(new Date(asOf))}
            </span>
          )}
        </p>
      )}
    </div>
  );
}
