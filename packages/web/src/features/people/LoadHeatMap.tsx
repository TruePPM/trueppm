import { useRef, useState, type KeyboardEvent } from 'react';
import type { PeopleLoadPerson, PeopleLoadReason, PeopleLoadResponse } from '@/api/types';
import { heatFill, heatInk } from '@/features/charts/heat';
import { OverallocBadge } from '@/components/Overalloc';
import { EmptyState } from '@/components/EmptyState';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { ResourcesIcon } from '@/components/Icons';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { formatRelative } from '@/lib/formatRelative';
import { gridMove } from './gridKeys';
import { BookingMark, LoadMarkNotes, loadMarks, loadMarkWords } from './loadMarks';
import {
  isOverBand,
  loadBand,
  loadBandCell,
  LOAD_BANDS,
  LOAD_BAND_LABEL,
  type LoadBand,
} from './loadBand';
import { PersonLink } from './PersonLink';
import { PersonWeekDrawer } from './PersonWeekDrawer';
import { usePersonLinks } from './usePersonLinks';
import { KindTile } from '@/features/resources/KindTile';
import { tileKind } from '@/features/resources/resourceKind';

export interface LoadHeatMapProps {
  data: PeopleLoadResponse | undefined;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  /** Accessible name of the grid, e.g. "Team load by week". */
  label: string;
}

const projectsWord = (n: number) => `${n} ${n === 1 ? 'project' : 'projects'}`;

/**
 * The sentence for projects whose load the viewer may not read through this lens,
 * or null when none were withheld by the capacity signal (a project withheld for
 * role is not counted: the sentence would be false for it). The cause is the team's `capacity` signal
 * audience (ADR-0104), so the fix is the team sharing it with the viewer's role
 * band, not the viewer asking for a role (rule 231: no upsell).
 */
export function withheldNote(count: number): string | null {
  if (count <= 0) return null;
  return `${projectsWord(count)} withheld: the team on ${count === 1 ? 'it has' : 'each has'} to share its capacity signal with your role band.`;
}

/** What the empty state says for each rule-119 reason. No upsell (rule 231). */
function emptyCopy(
  reason: PeopleLoadReason | null,
  withheld: number,
): { title: string; description: string } {
  switch (reason) {
    case 'no_projects':
      return {
        title: 'No load in this range',
        description:
          'Load shows for projects where you are a Scheduler, Admin or Owner. Ask a project owner for that role to see its people here.',
      };
    case 'all_withheld':
      return {
        title: 'Load is withheld for your projects',
        description:
          withheldNote(withheld) ??
          'The teams on your projects have to share their capacity signal with your role band.',
      };
    default:
      return {
        title: 'No load in this range',
        description: 'Nobody is on the roster of your projects or has work in these weeks.',
      };
  }
}

// A cell's text and accessible name. `none` is a week the server could not compute
// (no capacity), which is a dash and never a 0%.
function cellText(pct: number | null): string {
  return pct == null ? '–' : `${pct}%`;
}

/**
 * Says what every figure in the grid estimates and leaves out (#3882, ADR-1552).
 * The server counts an open task whose assignee holds no resource assignment as
 * full time, and cannot place load for an assignee with no linked resource, so
 * without this the grid reads as complete.
 */
export const LOAD_ESTIMATE_NOTE =
  '≈ marks a week whose load includes a full-time estimate for a task that has an assignee but no resource assignment. A task whose assignee has no linked resource adds no load.';

function cellName(
  person: PeopleLoadPerson,
  week: string,
  pct: number | null,
  band: LoadBand,
  estimated: boolean,
  marks: string,
): string {
  const when = `week of ${fmtUtcShort(week)}`;
  const over = isOverBand(band) ? ', over-allocated' : '';
  const est = estimated ? ', includes a full-time estimate' : '';
  if (pct == null) return `${person.name}, ${when}: no capacity${over}${est}${marks}`;
  return `${person.name}, ${when}: ${pct}% load${over}${est}${marks}`;
}

/**
 * The shared load-by-person-by-week heat map (#4761, #4770). The People
 * destination and the Resource Manager home both render this with the payload of
 * `usePeopleLoad`, so the two cannot show two numbers for one person.
 *
 * Every figure is the server's (`GET /me/people-load/`): this component bins
 * `load_pct` for color and draws it. Over-allocated cells carry the ▲ glyph as
 * well as color (rule 120). The grid follows the WAI-ARIA grid pattern with one
 * tabbable element (roving tabindex); focus moves only inside the key handler, never
 * in an effect (rule 280). A linked name is column -1 of that pattern: ArrowLeft
 * from the first week reaches it, so the links add no tab stops. Rows are 44px tall
 * (rule 5). A click, Enter or Space on a cell opens the projects and tasks behind it
 * (`PersonWeekDrawer`), which returns focus to the cell.
 */
export function LoadHeatMap({ data, isLoading, isError, onRetry, label }: LoadHeatMapProps) {
  if (isError) {
    return (
      <QueryErrorState variant="inline" message="Couldn't load team load." onRetry={onRetry} />
    );
  }
  if (isLoading || !data) {
    return <LoadingSkeleton label="Loading team load…" variant="rows" rows={5} />;
  }
  if (data.people.length === 0) {
    const copy = emptyCopy(data.reason, data.scope.capacity_withheld_project_count);
    return <EmptyState icon={ResourcesIcon} title={copy.title} description={copy.description} />;
  }
  return <HeatGrid data={data} label={label} />;
}

function HeatGrid({ data, label }: { data: PeopleLoadResponse; label: string }) {
  const [active, setActive] = useState<[number, number]>([0, 0]);
  const [opened, setOpened] = useState<{ person: PeopleLoadPerson; week: string } | null>(null);
  const cellRefs = useRef(new Map<string, HTMLElement>());
  const links = usePersonLinks();
  const rows = data.people.length;
  const withheld = withheldNote(data.scope.capacity_withheld_project_count);
  const cols = data.weeks.length;
  // Column -1 is the name, which is focusable only when it is a link.
  const firstCol = links.directory(data.people[0].resource_id) === null ? 0 : -1;
  const [ar, ac] = [
    Math.min(active[0], rows - 1),
    Math.max(firstCol, Math.min(active[1], cols - 1)),
  ];
  const register = (key: string) => (el: HTMLElement | null) => {
    if (el) cellRefs.current.set(key, el);
    else cellRefs.current.delete(key);
  };
  // Every row shares one column template, so the header lines up with the cells.
  const template = {
    gridTemplateColumns: `minmax(9rem, 12rem) repeat(${cols}, minmax(3.5rem, 5rem))`,
  };

  const onKeyDown = (e: KeyboardEvent, r: number, c: number) => {
    const to = gridMove(e.key, e.ctrlKey, [r, c], [rows, cols], firstCol);
    if (!to) return;
    e.preventDefault();
    setActive(to);
    cellRefs.current.get(to.join(':'))?.focus();
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-x-auto">
        <div
          role="grid"
          aria-label={label}
          aria-rowcount={rows + 1}
          aria-colcount={cols + 1}
          className="flex min-w-max flex-col gap-px"
        >
          <div role="row" aria-rowindex={1} className="grid gap-px" style={template}>
            <div
              role="columnheader"
              className="flex h-11 items-end px-2 pb-1 text-xs font-medium text-p1-text-3"
            >
              Resource
            </div>
            {data.weeks.map((w) => (
              <div
                key={w}
                role="columnheader"
                className="flex h-11 items-end justify-center pb-1 text-xs font-medium text-p1-text-3"
              >
                {fmtUtcShort(w)}
              </div>
            ))}
          </div>
          {data.people.map((p, r) => (
            <div
              key={p.resource_id}
              role="row"
              aria-rowindex={r + 2}
              className="grid gap-px"
              style={template}
            >
              <div
                role="rowheader"
                className="relative flex h-11 min-w-0 items-center gap-2 px-2 text-sm text-p1-text-1"
              >
                <span className="relative inline-flex shrink-0">
                  {tileKind(p.resource_kind) ? (
                    <KindTile kind={p.resource_kind} />
                  ) : (
                    <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-p1-surface-2 text-xs font-semibold text-p1-text-2">
                      {p.initials}
                    </span>
                  )}
                  {p.overallocated && <OverallocBadge variant="marker" />}
                </span>
                <span className="min-w-0">
                  <PersonLink
                    to={links.directory(p.resource_id)}
                    // Stretched over the row header, so the target is the full 44px row.
                    className="block truncate after:absolute after:inset-0"
                    ref={register(`${r}:-1`)}
                    tabIndex={r === ar && ac === -1 ? 0 : -1}
                    onFocus={() => setActive([r, -1])}
                    onKeyDown={(e) => onKeyDown(e, r, -1)}
                  >
                    {p.name}
                  </PersonLink>
                  {p.job_role && (
                    <span className="block truncate text-xs text-p1-text-3">{p.job_role}</span>
                  )}
                </span>
              </div>
              {p.cells.map((cell, c) => {
                // Work booked in a week with no capacity has no percent and is still over.
                const band =
                  cell.load_pct == null && cell.overallocated ? 'gt115' : loadBand(cell.load_pct);
                const heat = loadBandCell(band);
                const isActive = r === ar && c === ac;
                const marks = loadMarks(cell);
                return (
                  <div
                    key={cell.week_start}
                    ref={register(`${r}:${c}`)}
                    role="gridcell"
                    aria-haspopup="dialog"
                    aria-label={cellName(
                      p,
                      cell.week_start,
                      cell.load_pct,
                      band,
                      cell.includes_estimate === true,
                      loadMarkWords(marks),
                    )}
                    tabIndex={isActive ? 0 : -1}
                    onFocus={() => setActive([r, c])}
                    onClick={() => setOpened({ person: p, week: cell.week_start })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setOpened({ person: p, week: cell.week_start });
                      } else onKeyDown(e, r, c);
                    }}
                    data-band={band}
                    className="chart-heat relative flex cursor-pointer h-11 items-center justify-center rounded-sm text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-p1-focus focus:ring-inset"
                    style={{ background: heatFill(heat), color: heatInk(heat) }}
                  >
                    {isOverBand(band) && <span aria-hidden="true">▲&nbsp;</span>}
                    {marks.busiestDayOver && <span aria-hidden="true">△&nbsp;</span>}
                    {cell.includes_estimate === true && <span aria-hidden="true">≈</span>}
                    {cellText(cell.load_pct)}
                    {marks.booking && <BookingMark />}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <HeatLegendLine />
      <LoadMarkNotes cells={data.people.flatMap((p) => p.cells)} />
      <p className="text-xs text-p1-text-2">
        Open a week to see the projects, bookings and tasks in it.
      </p>
      <p className="text-xs text-p1-text-2">
        {data.definitions.load_pct}{' '}
        <span className="text-p1-text-3">· as of {formatRelative(new Date(data.as_of))}</span>
      </p>
      <p className="text-xs text-p1-text-2">{LOAD_ESTIMATE_NOTE}</p>
      {withheld && <p className="text-xs text-p1-text-2">{withheld}</p>}
      {opened && (
        <PersonWeekDrawer
          resourceId={opened.person.resource_id}
          name={opened.person.name}
          initials={opened.person.initials}
          resourceKind={opened.person.resource_kind}
          weekStart={opened.week}
          programId={data.scope.program_id}
          withheld={withheld}
          onClose={() => setOpened(null)}
        />
      )}
    </div>
  );
}

/** "<40 · 40–59 · 60–79 · 80–100 · ▲ 101–115 · ▲ >115", each with its swatch. */
export function HeatLegendLine() {
  return (
    <ul
      aria-label="Load legend"
      className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0 text-xs text-p1-text-2"
    >
      {LOAD_BANDS.map((b) => (
        <li key={b} className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="chart-heat inline-block h-3 w-5 rounded-sm border border-p1-hairline"
            style={{ background: heatFill(loadBandCell(b)) }}
          />
          {isOverBand(b) && <span aria-hidden="true">▲</span>}
          {LOAD_BAND_LABEL[b]}%
        </li>
      ))}
    </ul>
  );
}
