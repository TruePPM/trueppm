/**
 * Drag and resize preview cases where the preview used to disagree with the
 * server engine (2026-12-21 scheduler audit). Every expected date is what
 * `trueppm_scheduler.schedule()` produces for the same edited project, so each
 * case asserts the preview against the source of truth (ADR-0599), not against
 * the preview's own earlier output.
 *
 * Monday-to-Friday calendar; 2027-03-01 is a Monday.
 */
import { describe, it, expect } from 'vitest';
import { buildSubgraph } from '@/features/schedule/buildSubgraph';
import { deriveBarGeometry } from '@/hooks/useScheduleTasks';
import type { Task, TaskLink } from '@/types';
import {
  prepareCpmForwardPass,
  runCpmForwardPass,
  runCpmForwardPassPrepared,
  runCpmResizeForwardPass,
  runCpmResizeForwardPassPrepared,
} from './cpmEngine';
import type { CpmEdge, CpmTask, PreviewTaskResult } from './cpmWorker.types';

function task(
  id: string,
  earlyStart: string,
  earlyFinish: string,
  opts: Partial<CpmTask> = {},
): CpmTask {
  return {
    id,
    earlyStart,
    earlyFinish,
    lateFinish: opts.lateFinish ?? earlyFinish,
    durationDays: opts.durationDays ?? 1,
    isMilestone: false,
    name: id,
    isComplete: opts.isComplete,
    actualStart: opts.actualStart ?? null,
    actualFinish: null,
    remainingDuration: opts.remainingDuration ?? null,
    plannedStart: opts.plannedStart ?? null,
    fixedInput: opts.fixedInput,
  };
}

function milestone(id: string, day: string, opts: Partial<CpmTask> = {}): CpmTask {
  return {
    ...task(id, day, day, opts),
    durationDays: 0,
    isMilestone: true,
    milestoneAtDayEnd: opts.milestoneAtDayEnd,
  };
}

function edge(sourceId: string, targetId: string, type: CpmEdge['type'] = 'FS', lag = 0): CpmEdge {
  return { sourceId, targetId, type, lag };
}

function bar(results: PreviewTaskResult[], id: string): [string, string] {
  const r = results.find((x) => x.taskId === id);
  if (!r) throw new Error(`no result for ${id}`);
  return [r.earlyStart, r.earlyFinish];
}

describe('#5458: a started task dropped before the data date paints at the drop', () => {
  it('previews an in-progress task at the drop, not at the data date', () => {
    // A: 10 days, 30% complete, actual_start 03-01. Data date 03-10. Drag to 03-08.
    // Server after commit: 03-08 .. 03-18.
    const tasks = [
      task('A', '2027-03-01', '2027-03-18', {
        durationDays: 10,
        remainingDuration: 7,
        actualStart: '2027-03-01',
      }),
    ];
    const { results } = runCpmForwardPass(tasks, [], 'A', '2027-03-08', '2027-03-10');
    expect(bar(results, 'A')).toEqual(['2027-03-08', '2027-03-18']);
  });

  it('previews a capped complete task with no actuals at the drop', () => {
    // 10 days, complete by percentage alone, dropped on 03-08 with the data date
    // 03-10: the finish is capped at the data date, the bar paints from the drop
    // (`max(planned_start, scheduled_start)`).
    const tasks = [task('C', '2027-02-15', '2027-02-26', { durationDays: 10, isComplete: true })];
    const { results } = runCpmForwardPass(
      tasks,
      [],
      'C',
      '2027-03-08',
      '2027-03-10',
      undefined,
      '2027-02-01',
    );
    expect(bar(results, 'C')).toEqual(['2027-03-08', '2027-03-10']);
  });

  it('keeps a capped task on its capped dates when it is dropped after its finish', () => {
    // Server after commit: scheduled_start 02-25, early_finish 03-10. The stored
    // `planned_start` 03-15 is past the finish, so the committed bar does not read it.
    const tasks = [task('C', '2027-02-15', '2027-02-26', { durationDays: 10, isComplete: true })];
    const { results } = runCpmForwardPass(
      tasks,
      [],
      'C',
      '2027-03-15',
      '2027-03-10',
      undefined,
      '2027-02-01',
    );
    const committed = deriveBarGeometry({
      plannedStart: '2027-03-15',
      earlyStart: '2027-02-25',
      earlyFinish: '2027-03-10',
      scheduledStart: '2027-02-25',
      duration: 10,
      isSummary: false,
      isDone: true,
    });
    expect(bar(results, 'C')).toEqual([committed.start, committed.finish]);
    expect(bar(results, 'C')).toEqual(['2027-02-25', '2027-03-10']);
  });
});

describe('#5459: a resize re-solves a target driven by an FF or SF link', () => {
  it('moves an FF-driven task start earlier and nothing downstream', () => {
    // X (10d) -FF-> Y (2d) -FS-> Z (2d). Resize Y to 5 days.
    const tasks = [
      task('X', '2027-03-01', '2027-03-12', { durationDays: 10, fixedInput: true }),
      task('Y', '2027-03-11', '2027-03-12', { durationDays: 2 }),
      task('Z', '2027-03-15', '2027-03-16', { durationDays: 2 }),
    ];
    const { results } = runCpmResizeForwardPass(
      tasks,
      [edge('X', 'Y', 'FF'), edge('Y', 'Z')],
      'Y',
      5,
    );
    expect(bar(results, 'Y')).toEqual(['2027-03-08', '2027-03-12']);
    expect(bar(results, 'Z')).toEqual(['2027-03-15', '2027-03-16']);
    expect(results.find((r) => r.taskId === 'Z')!.deltaDays).toBe(0);
  });

  it('moves an SF-driven task start earlier and nothing downstream', () => {
    // X has a start-no-earlier-than of 03-15; X -SF-> Y (2d) -FS-> Z. Resize Y to 5.
    const tasks = [
      task('X', '2027-03-15', '2027-03-26', {
        durationDays: 10,
        plannedStart: '2027-03-15',
        fixedInput: true,
      }),
      task('Y', '2027-03-11', '2027-03-12', { durationDays: 2 }),
      task('Z', '2027-03-15', '2027-03-16', { durationDays: 2 }),
    ];
    const { results } = runCpmResizeForwardPass(
      tasks,
      [edge('X', 'Y', 'SF'), edge('Y', 'Z')],
      'Y',
      5,
    );
    expect(bar(results, 'Y')).toEqual(['2027-03-08', '2027-03-12']);
    expect(bar(results, 'Z')).toEqual(['2027-03-15', '2027-03-16']);
  });

  it('keeps an FS-driven task start where it is', () => {
    const tasks = [
      task('X', '2027-03-01', '2027-03-05', { durationDays: 5, fixedInput: true }),
      task('Y', '2027-03-08', '2027-03-09', { durationDays: 2 }),
    ];
    const { results } = runCpmResizeForwardPass(tasks, [edge('X', 'Y')], 'Y', 4);
    expect(bar(results, 'Y')).toEqual(['2027-03-08', '2027-03-11']);
  });

  it('keeps a start a hidden floor held above the network', () => {
    // Y sits on 03-15, later than its FF link puts it (03-11): something the
    // preview cannot see holds it there, and still does after the resize.
    const tasks = [
      task('X', '2027-03-01', '2027-03-12', { durationDays: 10, fixedInput: true }),
      task('Y', '2027-03-15', '2027-03-16', { durationDays: 2 }),
    ];
    const { results } = runCpmResizeForwardPass(tasks, [edge('X', 'Y', 'FF')], 'Y', 5);
    expect(bar(results, 'Y')).toEqual(['2027-03-15', '2027-03-19']);
  });
});

describe('#5461: a floor-held milestone links from the close of the previous working day', () => {
  it('counts a +1 day FS lag out of a Monday drop from Saturday', () => {
    const tasks = [
      milestone('M', '2027-03-01'),
      task('B', '2027-03-02', '2027-03-03', { durationDays: 2 }),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('M', 'B', 'FS', 1)], 'M', '2027-03-08');
    expect(bar(results, 'B')).toEqual(['2027-03-08', '2027-03-09']);
  });

  it('counts a -1 day FS lead out of a Monday drop from Saturday', () => {
    const tasks = [
      milestone('M', '2027-03-01'),
      task('B', '2027-03-02', '2027-03-03', { durationDays: 2 }),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('M', 'B', 'FS', -1)], 'M', '2027-03-15');
    expect(bar(results, 'B')).toEqual(['2027-03-12', '2027-03-15']);
  });

  it('does not move a successor when an unrelated predecessor is resized', () => {
    // M has a start-no-earlier-than of 03-08 and is not dragged; M -FS+1-> B;
    // P -FS-> B. Resize P from 1 to 2 days: B stays at 03-08 .. 03-09.
    const tasks = [
      task('P', '2027-03-01', '2027-03-01', { durationDays: 1 }),
      task('B', '2027-03-08', '2027-03-09', { durationDays: 2 }),
      milestone('M', '2027-03-08', {
        plannedStart: '2027-03-08',
        milestoneAtDayEnd: false,
        fixedInput: true,
      }),
    ];
    const { results } = runCpmResizeForwardPass(
      tasks,
      [edge('P', 'B'), edge('M', 'B', 'FS', 1)],
      'P',
      2,
    );
    expect(bar(results, 'B')).toEqual(['2027-03-08', '2027-03-09']);
    expect(results.find((r) => r.taskId === 'B')!.deltaDays).toBe(0);
  });

  // M is held at Mon 03-08 by the data date; its predecessor X (complete,
  // finished 03-03) is outside the subgraph. M -FS+1-> B, Q -SS-> B. Resize Q
  // from 1 to 2 days: the server links M from Sat 03-06 (`milestone_link_on`),
  // so B stays at 03-08 .. 03-09.
  const dataDateHeld = (): CpmTask[] => [
    task('Q', '2027-03-08', '2027-03-08', { durationDays: 1 }),
    task('B', '2027-03-08', '2027-03-09', { durationDays: 2 }),
    milestone('M', '2027-03-08', { milestoneAtDayEnd: false, fixedInput: true }),
  ];
  const dataDateEdges = [edge('Q', 'B', 'SS'), edge('M', 'B', 'FS', 1)];

  it('links a milestone the data date holds from the close of the previous working day', () => {
    const { results } = runCpmResizeForwardPass(
      dataDateHeld(),
      dataDateEdges,
      'Q',
      2,
      undefined,
      '2027-03-08',
      '2027-03-01',
    );
    expect(bar(results, 'B')).toEqual(['2027-03-08', '2027-03-09']);
  });

  it('reads the data date as a link floor on the resident (prepared) path too', () => {
    const prepared = prepareCpmForwardPass(
      dataDateHeld(),
      dataDateEdges,
      undefined,
      '2027-03-08',
      '2027-03-01',
    );
    const { results } = runCpmResizeForwardPassPrepared(prepared, 'Q', 2, undefined, '2027-03-08');
    expect(bar(results, 'B')).toEqual(['2027-03-08', '2027-03-09']);
  });

  it('does not read a data date on or before the project start as a link floor', () => {
    // `_data_date_floor`: a data date at the project start floors nothing, so M
    // is held by the project start and links from its own instant (#4225).
    // Project start and data date 03-08; M (03-08) -FS+1-> B, Q -SS-> B, and Q's
    // start-no-earlier-than of 03-10 holds B at 03-10 .. 03-11, so the stored
    // dates say nothing about M's link. Drag Q to 03-08. Server: B 03-09 .. 03-10.
    const tasks = [
      task('Q', '2027-03-10', '2027-03-10', { durationDays: 1, plannedStart: '2027-03-10' }),
      task('B', '2027-03-10', '2027-03-11', { durationDays: 2 }),
      milestone('M', '2027-03-08', { milestoneAtDayEnd: false, fixedInput: true }),
    ];
    const { results } = runCpmForwardPass(
      tasks,
      dataDateEdges,
      'Q',
      '2027-03-08',
      '2027-03-08',
      undefined,
      '2027-03-08',
    );
    expect(bar(results, 'B')).toEqual(['2027-03-09', '2027-03-10']);
  });

  // Project start Mon 03-08; M has planned_start 03-08 and is not dragged.
  // M -FS+3-> B, P -FS-> B. Resize P from 2 to 1 day: the SNET is the
  // project-start floor (`_floor_above_start`), so M links from its own instant
  // and B stays at 03-11 .. 03-12.
  const startHeld = (): CpmTask[] => [
    task('P', '2027-03-08', '2027-03-09', { durationDays: 2 }),
    task('B', '2027-03-11', '2027-03-12', { durationDays: 2 }),
    milestone('M', '2027-03-08', {
      plannedStart: '2027-03-08',
      milestoneAtDayEnd: false,
      fixedInput: true,
    }),
  ];
  const startEdges = [edge('P', 'B'), edge('M', 'B', 'FS', 3)];

  it('links a milestone whose planned_start is the project start from its own instant', () => {
    const { results } = runCpmResizeForwardPass(
      startHeld(),
      startEdges,
      'P',
      1,
      undefined,
      undefined,
      '2027-03-08',
    );
    expect(bar(results, 'B')).toEqual(['2027-03-11', '2027-03-12']);
    expect(results.find((r) => r.taskId === 'B')!.deltaDays).toBe(0);
  });

  it('links a re-placed milestone held only by the project start from its proposal', () => {
    // The same SNET on a milestone the pass re-places. A (complete, actuals on
    // Fri 03-05, before the project start) -FS-> M: the server shows M at 03-08
    // but links it from A's proposal, Sat 03-06 (`milestone_link_on`), so
    // B = max(03-06 + 3 -> Tue 03-09, P) = 03-09 .. 03-10. Dragging the pinned A
    // moves nothing; the pass still re-places M.
    const tasks = [
      task('A', '2027-03-05', '2027-03-05', {
        durationDays: 1,
        isComplete: true,
        actualStart: '2027-03-05',
      }),
      milestone('M', '2027-03-08', { plannedStart: '2027-03-08', milestoneAtDayEnd: false }),
      task('P', '2027-03-08', '2027-03-08', { durationDays: 1, fixedInput: true }),
      task('B', '2027-03-11', '2027-03-12', { durationDays: 2 }),
    ];
    const { results } = runCpmForwardPass(
      tasks,
      [edge('A', 'M'), edge('M', 'B', 'FS', 3), edge('P', 'B')],
      'A',
      '2027-03-05',
      undefined,
      undefined,
      '2027-03-08',
    );
    expect(bar(results, 'B')).toEqual(['2027-03-09', '2027-03-10']);
  });

  it('keeps an SF-linked milestone held by a planned_start on the project start', () => {
    // An SF-linked task takes no project-start floor and keeps its SNET verbatim
    // (`snet_verbatim`, #4218). S (complete, actual 03-03) -SF-> M (SNET Mon
    // 03-08 = project start) -FS+5-> B: the server links M from Sat 03-06, so B
    // starts Thu 03-11 (not 03-08, from S's own proposal).
    const tasks = [
      task('S', '2027-03-03', '2027-03-03', {
        durationDays: 1,
        isComplete: true,
        actualStart: '2027-03-03',
      }),
      milestone('M', '2027-03-08', { plannedStart: '2027-03-08', milestoneAtDayEnd: false }),
      task('B', '2027-03-11', '2027-03-12', { durationDays: 2 }),
    ];
    const { results } = runCpmForwardPass(
      tasks,
      [edge('S', 'M', 'SF'), edge('M', 'B', 'FS', 5)],
      'S',
      '2027-03-03',
      undefined,
      undefined,
      '2027-03-08',
    );
    expect(bar(results, 'B')).toEqual(['2027-03-11', '2027-03-12']);
  });

  it('links a milestone dropped on the project start from its own instant', () => {
    // The project-start floor only bounds where a milestone is shown (#4225).
    const tasks = [
      milestone('M', '2027-03-01'),
      task('B', '2027-03-02', '2027-03-03', { durationDays: 2 }),
    ];
    const { results } = runCpmForwardPass(
      tasks,
      [edge('M', 'B', 'FS', 1)],
      'M',
      '2027-03-08',
      undefined,
      undefined,
      '2027-03-08',
    );
    expect(bar(results, 'B')).toEqual(['2027-03-09', '2027-03-10']);
  });
});

describe('#5463: floor mismatches between the preview and the server', () => {
  it('floors a successor the resize moves at the data date', () => {
    // C (10d) -FS -5d-> B (3d). Data date 03-10. Resize C to 1 day.
    const tasks = [
      task('C', '2027-03-01', '2027-03-12', { durationDays: 10 }),
      task('B', '2027-03-08', '2027-03-10', { durationDays: 3 }),
    ];
    const { results } = runCpmResizeForwardPass(
      tasks,
      [edge('C', 'B', 'FS', -5)],
      'C',
      1,
      undefined,
      '2027-03-10',
    );
    expect(bar(results, 'B')).toEqual(['2027-03-10', '2027-03-12']);
  });

  it('leaves a task the pass does not move where it is, even before the data date', () => {
    // A stale schedule's catch-up is not the user's gesture: D is not reached.
    const tasks = [
      task('C', '2027-03-01', '2027-03-01', { durationDays: 1 }),
      task('B', '2027-03-02', '2027-03-02', { durationDays: 1 }),
      task('D', '2027-03-03', '2027-03-03', { durationDays: 1, fixedInput: true }),
    ];
    const { results } = runCpmForwardPass(
      tasks,
      [edge('C', 'B'), edge('D', 'B')],
      'C',
      '2027-03-01',
      '2027-03-10',
    );
    // C is floored at the data date (it is the drag target) and pushes B.
    expect(bar(results, 'B')).toEqual(['2027-03-11', '2027-03-11']);
    expect(results.some((r) => r.taskId === 'D')).toBe(false);
  });

  it('paints an in-progress bar from a raw Saturday planned_start', () => {
    // P (2d) -FS-> B (5d, 40% done, actual_start 03-01, planned_start Sat 03-13).
    // Resize P to 3 days: B stays 03-13 .. 03-17, painted from the raw date.
    const tasks = [
      task('P', '2027-03-01', '2027-03-02', { durationDays: 2 }),
      task('B', '2027-03-13', '2027-03-17', {
        durationDays: 5,
        remainingDuration: 3,
        actualStart: '2027-03-01',
        plannedStart: '2027-03-13',
      }),
    ];
    const { results } = runCpmResizeForwardPass(tasks, [edge('P', 'B')], 'P', 3);
    expect(bar(results, 'B')).toEqual(['2027-03-13', '2027-03-17']);
  });
});

describe('#5464: a task with no dates cannot hang the preview', () => {
  it('returns on a calendar whose Monday is not a working day', () => {
    const webTask = (id: string, o: Partial<Task> = {}): Task =>
      ({
        id,
        name: id,
        start: '2027-03-02',
        finish: '2027-03-03',
        duration: 2,
        isMilestone: false,
        isComplete: false,
        parentId: null,
        ...o,
      }) as Task;
    const sg = buildSubgraph(
      'A',
      [webTask('A'), webTask('B', { start: '', finish: '' })],
      [{ id: 'AB', sourceId: 'A', targetId: 'B', type: 'FS', lag: 0 } as never],
    );
    const started = Date.now();
    // working_days 62 = Tuesday to Saturday.
    const { results } = runCpmForwardPass(sg.tasks, sg.edges, 'A', '2027-03-09', '2027-03-01', {
      working_days: 62,
      exceptions: [],
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(bar(results, 'A')).toEqual(['2027-03-09', '2027-03-10']);
    expect(results.some((r) => r.taskId === 'B')).toBe(false);
  });

  it('bounds the walk on a calendar with no working day at all', () => {
    const { results } = runCpmForwardPass(
      [task('A', '2027-03-01', '2027-03-01')],
      [],
      'A',
      '2027-03-08',
      null,
      { working_days: 0, exceptions: [] },
    );
    expect(results).toHaveLength(1);
    expect(Number.isFinite(Date.parse(results[0].earlyStart))).toBe(true);
  });
});

describe('#5459: a resize re-solves the start from its finish links only', () => {
  it('holds a start that follows a milestone linking from a weekend midnight', () => {
    // X (5d, 03-01..05) -FS+1d-> M -FS+1d-> Y (2d). M's instant is Sunday 03-07,
    // shown on Monday 03-08; the server measures Y from the Sunday, so Y starts
    // 03-08. Resize Y to 3 days. Server: 03-08 .. 03-10.
    const tasks = [
      milestone('M', '2027-03-08', { milestoneAtDayEnd: false, fixedInput: true }),
      task('Y', '2027-03-08', '2027-03-09', { durationDays: 2 }),
    ];
    const edges = [edge('M', 'Y', 'FS', 1)];
    const { results } = runCpmResizeForwardPass(tasks, edges, 'Y', 3, null, null, '2027-03-01');
    expect(bar(results, 'Y')).toEqual(['2027-03-08', '2027-03-10']);
    const prepared = prepareCpmForwardPass(tasks, edges, null, null, '2027-03-01');
    expect(bar(runCpmResizeForwardPassPrepared(prepared, 'Y', 3).results, 'Y')).toEqual([
      '2027-03-08',
      '2027-03-10',
    ]);
  });

  it('holds the stored start when the preview reads a start-side link as later', () => {
    // The stored start already answers every FS and SS link and every floor, and
    // none of them depends on the duration. A predecessor the preview reads as
    // finishing after Y starts (dates one refetch behind, a link it measures less
    // exactly than the server) must not move the start of a resize.
    const tasks = [
      task('X', '2027-03-01', '2027-03-09', { durationDays: 7, fixedInput: true }),
      task('Y', '2027-03-08', '2027-03-09', { durationDays: 2 }),
    ];
    const { results } = runCpmResizeForwardPass(tasks, [edge('X', 'Y')], 'Y', 3);
    expect(bar(results, 'Y')).toEqual(['2027-03-08', '2027-03-10']);
  });

  it('floors an FF-driven task at the project start when it grows', () => {
    // P (3d, 03-01..03) -FF+2d-> T (5d, 03-01..05); the project starts 03-01.
    // Resize T to 6 days: the start cannot go before the project start, so the
    // finish slips. Server: 03-01 .. 03-08.
    const tasks = [
      task('P', '2027-03-01', '2027-03-03', { durationDays: 3, fixedInput: true }),
      task('T', '2027-03-01', '2027-03-05', { durationDays: 5 }),
    ];
    const edges = [edge('P', 'T', 'FF', 2)];
    const { results } = runCpmResizeForwardPass(tasks, edges, 'T', 6, null, null, '2027-03-01');
    expect(bar(results, 'T')).toEqual(['2027-03-01', '2027-03-08']);
    expect(results.find((r) => r.taskId === 'T')!.deltaDays).toBe(3);
  });
});

describe('#5463: a data date on or before the project start floors nothing', () => {
  // The project starts 03-08 and the data date is 03-03. P (2d, start-no-earlier-
  // than 03-15) -SF-> T (5d, 03-08..12). Drag P to 03-08. Server: T 03-01 .. 03-05
  // (an SF-linked task may start before the project start).
  const tasks = [
    task('P', '2027-03-15', '2027-03-16', { durationDays: 2, plannedStart: '2027-03-15' }),
    task('T', '2027-03-08', '2027-03-12', { durationDays: 5 }),
  ];
  const edges = [edge('P', 'T', 'SF')];

  it('does not floor a successor the drag moves at that data date', () => {
    const { results } = runCpmForwardPass(
      tasks,
      edges,
      'P',
      '2027-03-08',
      '2027-03-03',
      null,
      '2027-03-08',
    );
    expect(bar(results, 'P')).toEqual(['2027-03-08', '2027-03-09']);
    expect(bar(results, 'T')).toEqual(['2027-03-01', '2027-03-05']);
  });

  it('does not on the resident (prepared) path either', () => {
    const prepared = prepareCpmForwardPass(tasks, edges, null, '2027-03-03', '2027-03-08');
    const { results } = runCpmForwardPassPrepared(
      prepared,
      'P',
      '2027-03-08',
      '2027-03-03',
      null,
      '2027-03-08',
    );
    expect(bar(results, 'T')).toEqual(['2027-03-01', '2027-03-05']);
  });

  it('does not hold the drop of an SF-linked task at that data date', () => {
    // P (3d, 03-01..03) -SF-> T (2d, 02-25..26); project start and data date are
    // both 03-01. Drag T to 02-22: its SF link still places it. Server: 02-25 .. 02-26.
    const sfTasks = [
      task('P', '2027-03-01', '2027-03-03', { durationDays: 3, fixedInput: true }),
      task('T', '2027-02-25', '2027-02-26', { durationDays: 2 }),
    ];
    const { results } = runCpmForwardPass(
      sfTasks,
      [edge('P', 'T', 'SF')],
      'T',
      '2027-02-22',
      '2027-03-01',
      null,
      '2027-03-01',
    );
    expect(bar(results, 'T')).toEqual(['2027-02-25', '2027-02-26']);
  });
});

describe('#5461: a fixed milestone links from the midnight the stored schedule shows', () => {
  it('reads a weekend midnight off a successor the shown midnight cannot explain', () => {
    // X (5d, 03-01..05) -FS+1d-> M -FS+1d-> W (2d), and Z (1d, 03-01) -FS-> W.
    // M's instant is Sunday 03-07, shown Monday 03-08, and W sits on 03-08: only
    // the Sunday explains that. Drag Z to 03-02. Server: W stays 03-08 .. 03-09.
    const tasks = [
      milestone('M', '2027-03-08', { milestoneAtDayEnd: false, fixedInput: true }),
      task('Z', '2027-03-01', '2027-03-01'),
      task('W', '2027-03-08', '2027-03-09', { durationDays: 2 }),
    ];
    const edges = [edge('M', 'W', 'FS', 1), edge('Z', 'W')];
    const { results } = runCpmForwardPass(
      tasks,
      edges,
      'Z',
      '2027-03-02',
      null,
      null,
      '2027-03-01',
    );
    expect(bar(results, 'W')).toEqual(['2027-03-08', '2027-03-09']);
    expect(results.find((r) => r.taskId === 'W')!.deltaDays).toBe(0);
  });

  it('reads the shown midnight of a floor-held milestone a predecessor also holds there', () => {
    // T0 (1d) and the milestone T1 both carry a start-no-earlier-than of Sunday
    // 03-14, and T0 -SS-> T1: T1 sits on Monday 03-15 by its floor AND by its
    // predecessor, so it links from that Monday, not from the Saturday a milestone
    // held by its floor alone links from. T1 -FS+2d-> T5 (shown at the end of
    // 03-16), A (3d, 03-12..16) -SS-1d-> T5. Drag A to 03-04. Server: T5 stays.
    const tasks = [
      milestone('T1', '2027-03-15', {
        milestoneAtDayEnd: false,
        plannedStart: '2027-03-14',
        fixedInput: true,
      }),
      task('A', '2027-03-12', '2027-03-16', { durationDays: 3, plannedStart: '2027-03-12' }),
      milestone('T5', '2027-03-16', { milestoneAtDayEnd: true }),
    ];
    const edges = [edge('T1', 'T5', 'FS', 2), edge('A', 'T5', 'SS', -1)];
    const { results, worstMilestone } = runCpmForwardPass(
      tasks,
      edges,
      'A',
      '2027-03-04',
      null,
      null,
      '2027-03-01',
    );
    expect(bar(results, 'A')).toEqual(['2027-03-04', '2027-03-08']);
    expect(bar(results, 'T5')).toEqual(['2027-03-16', '2027-03-16']);
    expect(worstMilestone).toBeNull();
  });
});

/** A web task, so the case runs through the real `buildSubgraph` as a gesture does. */
function webTask(
  id: string,
  start: string,
  finish: string,
  duration: number,
  o: Partial<Task> = {},
) {
  return {
    id,
    wbs: id,
    name: id,
    start,
    finish,
    duration,
    progress: 0,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'NOT_STARTED',
    assignees: [],
    notes: '',
    ...o,
  } as Task;
}

function webLink(sourceId: string, targetId: string, o: Partial<TaskLink> = {}): TaskLink {
  return {
    id: `${sourceId}-${targetId}`,
    sourceId,
    targetId,
    type: 'FS',
    lag: 0,
    isCritical: false,
    ...o,
  };
}

const PROJECT_START = '2027-03-01';

function resize(
  tasks: Task[],
  links: TaskLink[],
  external: TaskLink[],
  id: string,
  days: number,
): PreviewTaskResult[] {
  const g = buildSubgraph(id, tasks, links, external);
  return runCpmResizeForwardPass(g.tasks, g.edges, id, days, null, null, PROJECT_START).results;
}

function drag(
  tasks: Task[],
  links: TaskLink[],
  external: TaskLink[],
  id: string,
  drop: string,
): PreviewTaskResult[] {
  const g = buildSubgraph(id, tasks, links, external);
  return runCpmForwardPass(g.tasks, g.edges, id, drop, null, null, PROJECT_START).results;
}

describe('#5460: a sprint task with no planned start is held at its sprint start', () => {
  // A (10d) -FS-> B (3d); B's sprint starts 03-08 and B has no planned_start.
  const a = webTask('A', '2027-03-01', '2027-03-12', 10);
  const b = webTask('B', '2027-03-15', '2027-03-17', 3, {
    plannedStart: null,
    effectiveStartFloor: '2027-03-08',
  });

  it('stops a pulled-in successor at the sprint start', () => {
    // Resize A from 10 to 3 days. Server: A 03-01 .. 03-03, B 03-08 .. 03-10.
    const results = resize([a, b], [webLink('A', 'B')], [], 'A', 3);
    expect(bar(results, 'A')).toEqual(['2027-03-01', '2027-03-03']);
    expect(bar(results, 'B')).toEqual(['2027-03-08', '2027-03-10']);
  });

  it('does not hold the dragged task itself: the drop becomes its planned start', () => {
    // Server: an explicit planned_start replaces the sprint floor. B alone, dropped 03-03.
    const results = drag([b], [], [], 'B', '2027-03-03');
    expect(bar(results, 'B')).toEqual(['2027-03-03', '2027-03-05']);
  });

  it('uses a planned start newer than the floor the last read carried', () => {
    const redated = { ...b, plannedStart: '2027-03-10' };
    const results = resize([a, redated], [webLink('A', 'B')], [], 'A', 3);
    expect(bar(results, 'B')).toEqual(['2027-03-10', '2027-03-12']);
  });

  it('floors the early start of started work without moving its painted start', () => {
    // B is 1 of 3 days in with no recorded start, so 2 days remain, from 03-15.
    // Server: remaining work 03-08 .. 03-09; the span backs 3 days off to 03-05.
    const started = {
      ...b,
      start: '2027-03-12',
      finish: '2027-03-16',
      progress: 33.4,
      remainingDuration: 2,
    };
    const results = resize([a, started], [webLink('A', 'B')], [], 'A', 3);
    expect(bar(results, 'B')).toEqual(['2027-03-05', '2027-03-09']);
  });
});

describe('#5462: a predecessor in another project holds its successor', () => {
  // A (10d) -FS-> B (3d). EXT (10d, another project, 03-01 .. 03-12) -> B.
  const a = webTask('A', '2027-03-01', '2027-03-12', 10);
  const b = webTask('B', '2027-03-15', '2027-03-17', 3);
  const local = [webLink('A', 'B')];
  const ext = { start: '2027-03-01', finish: '2027-03-12', isMilestone: false };
  function incoming(o: Partial<TaskLink> = {}, card: Partial<typeof ext> = {}): TaskLink {
    return webLink('EXT', 'B', {
      externalPredecessor: { ...ext, milestoneAtDayEnd: false, ...card },
      ...o,
    });
  }

  it('keeps B behind EXT when A is shortened', () => {
    // Resize A from 10 to 2 days. Server: B stays 03-15 .. 03-17.
    const results = resize([a, b], local, [incoming()], 'A', 2);
    expect(bar(results, 'A')).toEqual(['2027-03-01', '2027-03-02']);
    expect(bar(results, 'B')).toEqual(['2027-03-15', '2027-03-17']);
    // The anchor is an input, never a previewed bar.
    expect(results.map((r) => r.taskId).sort()).toEqual(['A', 'B']);
  });

  it('holds the dragged task itself behind EXT', () => {
    const results = drag([b], [], [incoming()], 'B', '2027-03-03');
    expect(bar(results, 'B')).toEqual(['2027-03-15', '2027-03-17']);
  });

  it('lets B pull in as far as EXT allows', () => {
    // EXT ends 03-05, so B may come back to 03-08 and no further.
    const results = resize([a, b], local, [incoming({}, { finish: '2027-03-05' })], 'A', 2);
    expect(bar(results, 'B')).toEqual(['2027-03-08', '2027-03-10']);
  });

  it('never pushes B later than the server stored it', () => {
    // EXT's dates are newer than B's (its project recalculated first). Growing A by
    // nothing must not announce a slip the edit did not cause.
    const late = incoming({}, { finish: '2027-03-19' });
    expect(bar(resize([a, b], local, [late], 'A', 9), 'B')).toEqual(['2027-03-15', '2027-03-17']);
    const ff = incoming({ type: 'FF' }, { finish: '2027-03-24' });
    expect(bar(resize([a, b], local, [ff], 'A', 9), 'B')).toEqual(['2027-03-15', '2027-03-17']);
  });

  it('holds a milestone behind a milestone in another project', () => {
    // EXT is a gate shown at the end of 03-10; M follows it and A.
    const m = webTask('M', '2027-03-12', '2027-03-12', 0, {
      isMilestone: true,
      milestoneAtDayEnd: true,
    });
    const gate = webLink('EXT', 'M', {
      externalPredecessor: {
        start: '2027-03-10',
        finish: '2027-03-10',
        isMilestone: true,
        milestoneAtDayEnd: true,
      },
    });
    const results = resize([a, m], [webLink('A', 'M')], [gate], 'A', 2);
    expect(bar(results, 'M')).toEqual(['2027-03-10', '2027-03-10']);
  });

  it('expands a link into a phase onto its leaves', () => {
    const phase = webTask('P', '2027-03-15', '2027-03-17', 3, { isSummary: true });
    const leaf = { ...b, parentId: 'P' };
    const toPhase = { ...incoming(), id: 'EXT-P', targetId: 'P' };
    const results = resize([a, phase, leaf], local, [toPhase], 'A', 2);
    expect(bar(results, 'B')).toEqual(['2027-03-15', '2027-03-17']);
  });
});
