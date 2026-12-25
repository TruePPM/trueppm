/**
 * The drag and resize preview against the server engine, under a generated edit
 * (#5465). `packages/scheduler/tests/preview_edit_corpus.py` generates the projects,
 * applies one edit as the client would commit it, and records where
 * `trueppm_scheduler.schedule()` puts every task; its own test keeps the committed
 * file equal to the engine. This test replays each edit through the real
 * `buildSubgraph` and `cpmEngine` and compares every bar the preview reports.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { buildSubgraph } from '@/features/schedule/buildSubgraph';
import type { LinkType, Task, TaskLink } from '@/types';
import { runCpmForwardPass, runCpmResizeForwardPass } from './cpmEngine';
import type { PreviewCalendar } from './workingCalendar';

/** Painted start, finish, and whether a milestone sits at the end of its day. */
type Bar = [string, string, boolean];

interface Row {
  id: string;
  external?: boolean;
  early_start?: string;
  early_finish?: string;
  is_milestone?: boolean;
  milestone_at_day_end?: boolean;
  duration?: number;
  remaining_duration?: number;
  percent_complete?: number;
  actual_start?: string;
  actual_finish?: string;
  planned_start?: string;
  sprint_start?: string;
  own_calendar?: boolean;
  bar?: Bar;
}

interface EditCase {
  id: string;
  kind: 'drag' | 'resize';
  task: string;
  drop?: string;
  days?: number;
  project_start: string;
  status_date: string;
  calendar: PreviewCalendar;
  tasks: Row[];
  links: [string, string, LinkType, number][];
  after: Record<string, Bar>;
}

const CASES = JSON.parse(
  readFileSync(
    resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../scheduler/tests/fixtures/preview_edits/corpus.json',
    ),
    'utf8',
  ),
) as EditCase[];

function webTask(row: Row): Task {
  const [start, finish, atDayEnd] = row.bar!;
  return {
    id: row.id,
    wbs: row.id,
    name: row.id,
    start,
    finish,
    duration: row.duration!,
    remainingDuration: row.remaining_duration ?? row.duration,
    progress: row.percent_complete ?? 0,
    parentId: null,
    isCritical: false,
    isComplete: (row.percent_complete ?? 0) >= 100,
    isSummary: false,
    isMilestone: row.duration === 0,
    milestoneAtDayEnd: atDayEnd,
    status: 'NOT_STARTED',
    assignees: [],
    notes: '',
    plannedStart: row.planned_start ?? null,
    // What the API serves as `effective_start_floor`.
    effectiveStartFloor: row.planned_start ?? row.sprint_start ?? null,
    actualStart: row.actual_start,
    actualFinish: row.actual_finish,
  };
}

interface Difference {
  row: Row;
  preview: Bar;
  server: Bar;
}

/** Every task the preview places differently from the server. */
function differences(c: EditCase): Difference[] {
  const external = new Map(c.tasks.filter((r) => r.external).map((r) => [r.id, r]));
  const links: TaskLink[] = c.links.map(([sourceId, targetId, type, lag], i) => {
    const from = external.get(sourceId);
    return {
      id: `L${i}`,
      sourceId,
      targetId,
      type,
      lag,
      isCritical: false,
      externalPredecessor: from && {
        start: from.early_start!,
        finish: from.early_finish!,
        isMilestone: from.is_milestone!,
        milestoneAtDayEnd: from.milestone_at_day_end!,
      },
    };
  });
  const { tasks, edges } = buildSubgraph(
    c.task,
    c.tasks.filter((r) => !r.external).map(webTask),
    links.filter((l) => !l.externalPredecessor),
    links.filter((l) => l.externalPredecessor),
  );
  const { results } =
    c.kind === 'drag'
      ? runCpmForwardPass(tasks, edges, c.task, c.drop!, c.status_date, c.calendar, c.project_start)
      : runCpmResizeForwardPass(
          tasks,
          edges,
          c.task,
          c.days!,
          c.calendar,
          c.status_date,
          c.project_start,
        );
  return results.flatMap((r) => {
    const preview: Bar = [r.earlyStart, r.earlyFinish, r.milestoneAtDayEnd ?? false];
    const server = c.after[r.taskId];
    if (preview.join() === server.join()) return [];
    return [{ row: c.tasks.find((t) => t.id === r.taskId)!, preview, server }];
  });
}

/** Days of `duration` a percent complete has used, as the engine counts them. */
function workedDays(row: Row, duration: number): number {
  return Math.floor(((row.percent_complete ?? 0) * duration) / 100);
}

/** Every task reachable along the links from the tasks `from` accepts. */
function downstreamOf(c: EditCase, from: (r: Row) => boolean): Set<string> {
  const reached = new Set<string>();
  const queue = c.tasks.filter(from).map((r) => r.id);
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const [source, target] of c.links) {
      if (source === id && !reached.has(target)) {
        reached.add(target);
        queue.push(target);
      }
    }
  }
  return reached;
}

const spanDays = ([start, finish]: Bar): number => (Date.parse(finish) - Date.parse(start)) / 864e5;

/**
 * Why a preview may differ from the server. Each check ties its reason to the tasks it
 * can reach and, where one follows, to the direction it moves them, so a difference of
 * another shape in a listed case still fails. A check does not verify the size: a new
 * defect that moves the same tasks the same way passes.
 */
const REASONS = {
  // Deliberate: the pull-to-commit prompt covers the project start instead, so the
  // preview can only show a date EARLIER than the server's. It shows when the data
  // date is not after the project start; otherwise the data date is the later floor.
  'project-start floor': (c, d) => c.status_date <= c.project_start && d.preview[1] < d.server[1],
  // Deliberate: one calendar for the whole pass (ADR-0784). Either the task with its own
  // calendar, or a task after one that differs. The own calendar works a subset of every
  // project week and has no days off, so without days off in the project's calendar the
  // preview cannot stretch that task; with them, either way is possible.
  'single calendar': (c, d, all) =>
    d.row.own_calendar
      ? c.calendar.exceptions.length > 0 || spanDays(d.preview) <= spanDays(d.server)
      : downstreamOf(
          c,
          (r) => r.own_calendar === true && all.some((other) => other.row.id === r.id),
        ).has(d.row.id),
  // Deliberate: a client may read only the card of a task in another project, so its
  // calendar and recorded start are unknown and its link is read approximately. The
  // listed case holds a task too long: later than the server, never later than the saved
  // bar, and only behind such a link.
  'another project': (c, d) =>
    downstreamOf(c, (r) => r.external === true).has(d.row.id) &&
    d.preview[1] > d.server[1] &&
    d.preview[0] >= d.server[0] &&
    d.preview[0] <= d.row.bar![0] &&
    d.preview[1] <= d.row.bar![1],
  // Deliberate until TODO(#5278) settles it: a resize keeps the days already worked;
  // the engine takes them as a share of the new duration.
  'worked days': (c) => {
    const row = c.tasks.find((r) => r.id === c.task)!;
    return (
      c.kind === 'resize' &&
      row.percent_complete !== 100 &&
      workedDays(row, c.days!) !== workedDays(row, row.duration!)
    );
  },
} satisfies Record<string, (c: EditCase, d: Difference, all: Difference[]) => boolean>;

type Reason = keyof typeof REASONS;

/** The cases that differ today. Regenerating the corpus can renumber them. */
const KNOWN: Record<string, Reason[]> = {
  'drag-005': ['single calendar'],
  'drag-019': ['another project'],
  'drag-082': ['single calendar'],
  'drag-152': ['single calendar'],
  'drag-168': ['single calendar'],
  'drag-173': ['project-start floor'],
  'resize-012': ['single calendar'],
  'resize-028': ['worked days'],
  'resize-047': ['single calendar'],
  'resize-059': ['worked days'],
  'resize-137': ['single calendar'],
};

const show = (d: Difference): string =>
  `${d.row.id}: preview ${d.preview.join(' ')}, server ${d.server.join(' ')}`;

describe('drag and resize preview against the engine, under a generated edit', () => {
  const found = new Map(
    CASES.map((c) => [c, differences(c)] as const).filter(([, d]) => d.length > 0),
  );

  it('differs from the server only where a listed reason explains it', () => {
    const unexplained = [...found].flatMap(([c, ds]) =>
      ds
        .filter((d) => !(KNOWN[c.id] ?? []).some((reason) => REASONS[reason](c, d, ds)))
        .map((d) => `${c.id} ${show(d)}`),
    );
    expect(unexplained).toEqual([]);
  });

  it('has no bar that ends before it begins, and covers done work whose planned start is past its finish', () => {
    // The committed bar comes from the web's own rule, so the recorded one is only
    // worth comparing with while both apply it.
    const inverted = CASES.flatMap((c) => Object.values(c.after)).filter(([s, f]) => s > f);
    expect(inverted).toEqual([]);
    const pastFinish = CASES.filter((c) => {
      const row = c.tasks.find((r) => r.id === c.task)!;
      const done = row.percent_complete === 100 || row.actual_finish !== undefined;
      return done && (row.planned_start ?? '') > c.after[c.task][1];
    });
    expect(pastFinish.length).toBeGreaterThan(5);
  });

  it('lists no case or reason that no longer applies', () => {
    const stale = Object.entries(KNOWN).flatMap(([id, reasons]) => {
      const entry = [...found].find(([c]) => c.id === id);
      return reasons
        .filter((reason) => !entry?.[1].some((d) => REASONS[reason](entry[0], d, entry[1])))
        .map((reason) => `${id}: ${reason}`);
    });
    expect(stale).toEqual([]);
  });

  describe('a listed reason refuses a difference it cannot cause', () => {
    const at = (id: string) => [...found].find(([c]) => c.id === id)!;
    const row = (c: EditCase, id: string) => c.tasks.find((t) => t.id === id)!;

    it('another project: a bar earlier than the server, past its saved dates, or not behind the link', () => {
      const [c, all] = at('drag-019');
      const [d] = all;
      const explains = (change: Partial<Difference>) =>
        REASONS['another project'](c, { ...d, ...change });
      expect(explains({})).toBe(true);
      expect(explains({ preview: ['2027-03-20', '2027-04-03', false] })).toBe(false);
      expect(explains({ preview: ['2027-03-24', '2027-04-07', false] })).toBe(false);
      expect(explains({ row: row(c, 'T3') })).toBe(false);
    });

    it('single calendar: a longer bar, or a task no differing own-calendar task leads to', () => {
      const [c, all] = at('drag-005');
      const own = all.find((d) => d.row.own_calendar)!;
      const after = all.find((d) => !d.row.own_calendar)!;
      const explains = (d: Difference, among = all) => REASONS['single calendar'](c, d, among);
      expect([explains(own), explains(after)]).toEqual([true, true]);
      expect(explains({ ...own, preview: ['2027-03-31', '2027-04-20', false] })).toBe(false);
      expect(explains({ ...after, row: row(c, 'T1') })).toBe(false);
      expect(explains(after, [after])).toBe(false);
    });
  });
});
