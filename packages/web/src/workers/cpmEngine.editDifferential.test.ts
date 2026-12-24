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

/**
 * Why a preview may differ from the server. `explains` ties the reason to what it
 * can cause, so a new defect in a listed case still fails when it looks different.
 */
const REASONS = {
  // Deliberate: the pull-to-commit prompt covers the project start instead, so the
  // preview can only show a date EARLIER than the server's. It shows when the data
  // date is not after the project start; otherwise the data date is the later floor.
  'project-start floor': (c, d) => c.status_date <= c.project_start && d.preview[1] < d.server[1],
  // Deliberate: one calendar for the whole pass (ADR-0784).
  'single calendar': (c) => c.tasks.some((r) => r.own_calendar),
  // Deliberate: a client may read only the card of a task in another project, so its
  // calendar and recorded start are unknown and its link is read approximately.
  'another project': (c) => c.tasks.some((r) => r.external),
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
  // Server defect, TODO(#5500): done work stored to start after it finished. The
  // preview does not draw the inverted bar.
  'inverted span': (c, d) =>
    d.row.id === c.task && d.server[0] > d.server[1] && d.preview[1] === d.server[1],
} satisfies Record<string, (c: EditCase, d: Difference) => boolean>;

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
  'resize-020': ['inverted span'],
  'resize-027': ['inverted span'],
  'resize-028': ['worked days'],
  'resize-047': ['single calendar'],
  'resize-050': ['inverted span'],
  'resize-059': ['worked days'],
  'resize-067': ['inverted span'],
  'resize-086': ['inverted span'],
  'resize-134': ['inverted span'],
  'resize-137': ['single calendar'],
  'resize-155': ['inverted span'],
  'resize-194': ['inverted span'],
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
        .filter((d) => !(KNOWN[c.id] ?? []).some((reason) => REASONS[reason](c, d)))
        .map((d) => `${c.id} ${show(d)}`),
    );
    expect(unexplained).toEqual([]);
  });

  it('lists no case or reason that no longer applies', () => {
    const stale = Object.entries(KNOWN).flatMap(([id, reasons]) => {
      const entry = [...found].find(([c]) => c.id === id);
      return reasons
        .filter((reason) => !entry?.[1].some((d) => REASONS[reason](entry[0], d)))
        .map((reason) => `${id}: ${reason}`);
    });
    expect(stale).toEqual([]);
  });
});
