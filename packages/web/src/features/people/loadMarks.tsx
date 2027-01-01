import type { PeopleLoadCell } from '@/api/types';

/**
 * The two marks a load cell carries besides ▲ and ≈, shared by the People heat map and
 * the what-if grids so one week cannot be marked two ways. Both read server flags.
 */
export interface LoadMarks {
  /** A booking adds load no task covers: all of the week's load, or part of it. */
  booking: 'all' | 'part' | null;
  /** Not over 100% for the week, but over capacity on its busiest day. */
  busiestDayOver: boolean;
}

export function loadMarks(cell: PeopleLoadCell): LoadMarks {
  return {
    booking: cell.includes_booking !== true ? null : cell.booking_only === true ? 'all' : 'part',
    // ▲ already says an over-allocated week is over, so △ would add nothing to it.
    busiestDayOver: cell.busiest_day_over === true && !cell.overallocated,
  };
}

/** What the marks add to a cell's accessible name, or an empty string. */
export function loadMarkWords({ booking, busiestDayOver }: LoadMarks): string {
  const busiest = busiestDayOver ? ', over capacity on its busiest day' : '';
  if (booking === null) return busiest;
  return `${busiest}, ${booking === 'all' ? 'all from a booking' : 'part from a booking'}`;
}

/** The dotted line of a booking, in the cell's own ink. The cell must be `relative`. */
export function BookingMark() {
  return (
    <span
      aria-hidden="true"
      data-mark="booking"
      className="pointer-events-none absolute inset-x-1.5 bottom-1 border-b-2 border-dotted border-current"
    />
  );
}

export const BOOKING_NOTE =
  'A dotted line marks a week where a booking from a project’s Team tab adds load that no task covers yet.';
export const BUSIEST_DAY_NOTE =
  '△ marks a week that is not over 100% as a whole but is over capacity on its busiest day. The booking check judges a week by that day.';

/** One sentence per mark that is on screen; nothing when none is. */
export function LoadMarkNotes({ cells }: { cells: PeopleLoadCell[] }) {
  const marks = cells.map(loadMarks);
  return (
    <>
      {marks.some((m) => m.booking !== null) && (
        <p className="m-0 text-xs text-p1-text-2">{BOOKING_NOTE}</p>
      )}
      {marks.some((m) => m.busiestDayOver) && (
        <p className="m-0 text-xs text-p1-text-2">{BUSIEST_DAY_NOTE}</p>
      )}
    </>
  );
}
