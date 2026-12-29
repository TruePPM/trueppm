import { compareCodeUnits } from '@/lib/compareStrings';
import { fmtUtcRange, fmtUtcShort } from '@/lib/formatUtcDate';
import type { ApiSprint, Task } from '@/types';
import { formatLagCalendarDays } from '../deps/linkTypes';
import type { LinkDryRun, PlaceableTask, Unscheduled } from './useUnscheduled';

export const PLACEABLE = { glyph: '◇', word: 'Can be placed' } as const;
export const UNLINKED = { glyph: '○', word: 'Not linked' } as const;

export const taskCount = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'}`;

/** "engine run · 09:38". `instant` formats a timestamp in the reader's own zone and style. */
export const engineRunLabel = (computedAt: string | null, instant: (iso: string) => string) =>
  `engine run · ${computedAt ? instant(computedAt) : 'not yet'}`;

/** "FS after 2.2 Elevator vendor install (+1)". */
export function drivenBy(row: PlaceableTask, byId: ReadonlyMap<string, Task>): string {
  const pred = byId.get(row.predecessor_id);
  const lag = row.lag === 0 ? '' : ` ${formatLagCalendarDays(row.lag)}`;
  const more = row.predecessor_count > 1 ? ` (+${row.predecessor_count - 1})` : '';
  const name = pred ? [pred.wbs, pred.name].filter(Boolean).join(' ') : 'a task in another project';
  return `${row.dep_type}${lag} after ${name}${more}`;
}

export const dateSpan = (row: PlaceableTask) =>
  row.start && row.finish ? fmtUtcRange(row.start, row.finish) : '—';

/** What stops the engine from dating the linked tasks, or null when nothing does. */
export function notComputable(data: Unscheduled, byId: ReadonlyMap<string, Task>): string | null {
  if (data._provenance.computable) return null;
  if (!data.cycle) return 'dates not computable. The last recalculation failed.';
  const path = data.cycle.map((id) => byId.get(id)?.wbs || byId.get(id)?.name || '?').join(' → ');
  return `dates not computable. The links ${path} form a cycle.`;
}

/** "2 tasks start Mar 31. Project finish unchanged (Dec 28). Wei L. reaches 110% …" */
export function dryRunResult(answer: LinkDryRun): string | null {
  if (answer.reason !== null || answer.starts.length === 0) return null;
  const days = [...new Set(answer.starts.map((s) => s.start))].sort(compareCodeUnits);
  const n = answer.starts.length;
  const starts =
    days.length === 1
      ? `${taskCount(n)} ${n === 1 ? 'starts' : 'start'} ${fmtUtcShort(days[0])}.`
      : `${taskCount(n)} start between ${fmtUtcShort(days[0])} and ${fmtUtcShort(days[days.length - 1])}.`;
  const parts = [starts];
  const finish = answer.finish_change;
  if (finish?.whatif) {
    const shift = finish.delta_working_days ?? 0;
    parts.push(
      shift === 0
        ? `Project finish unchanged (${fmtUtcShort(finish.whatif)}).`
        : `Project finish moves to ${fmtUtcShort(finish.whatif)}, ${Math.abs(shift)} working ${
            Math.abs(shift) === 1 ? 'day' : 'days'
          } ${shift > 0 ? 'later' : 'earlier'}.`,
    );
  }
  for (const person of answer.over_allocated) {
    const load =
      person.load_pct === null ? 'is booked with no capacity' : `reaches ${person.load_pct}%`;
    parts.push(`${person.resource_name} ${load} in the week of ${fmtUtcShort(person.week)}.`);
  }
  const unnamed = answer.over_allocated_count - answer.over_allocated.length;
  if (unnamed > 0)
    parts.push(`${unnamed} ${unnamed === 1 ? 'person goes' : 'people go'} over 100%.`);
  return parts.join(' ');
}

/** The sentence that keeps the old total honest: what the two counts leave out. */
export function leftOut(
  counts: Unscheduled['counts'],
  sprints: ApiSprint[],
  iteration: { lower: string; lowerPlural: string },
): string | null {
  const parts: string[] = [];
  if (counts.backlog > 0) {
    parts.push(`${counts.backlog} Backlog ${counts.backlog === 1 ? 'item' : 'items'}`);
  }
  if (counts.targeted > 0) {
    const where = sprints.length === 1 ? sprints[0].name : iteration.lowerPlural;
    parts.push(`${counts.targeted} targeted to ${where}`);
  }
  if (parts.length === 0) return null;
  const verb = counts.backlog + counts.targeted === 1 ? "isn't" : "aren't";
  return `+ ${parts.join(' and ')} ${verb} counted. They are unscheduled by design.`;
}
