import { describe, it, expect } from 'vitest';
import {
  prepareCpmForwardPass,
  runCpmForwardPass,
  runCpmForwardPassPrepared,
  runCpmResizeForwardPass,
  runCpmResizeForwardPassPrepared,
} from './cpmEngine';
import type { CpmTask, CpmEdge } from './cpmWorker.types';

// Helper: build a task with sensible defaults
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
    lateFinish: opts.lateFinish ?? earlyFinish, // zero float by default
    durationDays:
      opts.durationDays ??
      Math.round(
        (new Date(earlyFinish).getTime() - new Date(earlyStart).getTime()) / (24 * 60 * 60 * 1000),
      ) + 1,
    isMilestone: opts.isMilestone ?? false,
    name: opts.name ?? id,
    // ADR-0132 progress facts (#2813). Absent by default, so every pre-#2813
    // case in this file continues to exercise the progress-free path.
    isComplete: opts.isComplete,
    actualStart: opts.actualStart ?? null,
    actualFinish: opts.actualFinish ?? null,
    remainingDuration: opts.remainingDuration ?? null,
    // SNET (#3535). Absent by default, so every case written before the pass
    // learned to pull tasks earlier keeps exercising the unconstrained path.
    plannedStart: opts.plannedStart ?? null,
  };
}

function edge(sourceId: string, targetId: string, type: CpmEdge['type'] = 'FS', lag = 0): CpmEdge {
  return { sourceId, targetId, type, lag };
}

describe('runCpmForwardPass — external join predecessor (#5193)', () => {
  it('holds a successor behind a fixed predecessor outside the dragged cone', () => {
    // A (3d) -> C and B (5d) -> C; drag A earlier. C must stay behind B.
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-08'),
      { ...task('B', '2025-01-06', '2025-01-10'), fixedInput: true },
      task('C', '2025-01-13', '2025-01-15'),
    ];
    const edges = [edge('A', 'C'), edge('B', 'C')];
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-01');
    expect(results.find((r) => r.taskId === 'C')?.earlyStart).toBe('2025-01-13');
    expect(results.some((r) => r.taskId === 'B')).toBe(false);
  });

  it('without the join predecessor the successor would slide ahead of it', () => {
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-08'),
      task('C', '2025-01-13', '2025-01-15'),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'C')], 'A', '2025-01-01');
    expect(results.find((r) => r.taskId === 'C')?.earlyStart).toBe('2025-01-06');
  });
});

describe('runCpmForwardPass — a drop is a floor, not a placement (#5194)', () => {
  // P (Mon 6 – Fri 10 Jan 2025, 5d) feeds A (3d), which feeds C (2d). P is a
  // fixed input, as `buildSubgraph` now ships the drag root's predecessors. The
  // server writes the drop as `planned_start` and takes ES = max(network, SNET),
  // so dropping A earlier than P allows leaves A where the network puts it.
  const P = { ...task('P', '2025-01-06', '2025-01-10'), fixedInput: true };
  const start = (results: { taskId: string; earlyStart: string }[], id: string) =>
    results.find((r) => r.taskId === id)?.earlyStart;

  it('holds an earlier FS drop at the predecessor floor, and carries nothing downstream', () => {
    const tasks = [P, task('A', '2025-01-13', '2025-01-15'), task('C', '2025-01-16', '2025-01-17')];
    const edges = [edge('P', 'A'), edge('A', 'C')];
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-08');
    expect(start(results, 'A')).toBe('2025-01-13');
    expect(start(results, 'C')).toBe('2025-01-16');
    expect(results.some((r) => r.taskId === 'P')).toBe(false);
  });

  it('counts an FS lag in calendar days, snapped forward, as the floor', () => {
    // Day after Fri 10 + 3 calendar days = Tue 14.
    const tasks = [P, task('A', '2025-01-14', '2025-01-16')];
    const { results } = runCpmForwardPass(tasks, [edge('P', 'A', 'FS', 3)], 'A', '2025-01-06');
    expect(start(results, 'A')).toBe('2025-01-14');
  });

  it('holds an earlier SS drop at the predecessor start plus lag', () => {
    const tasks = [P, task('A', '2025-01-07', '2025-01-09')];
    const { results } = runCpmForwardPass(tasks, [edge('P', 'A', 'SS', 1)], 'A', '2025-01-02');
    expect(start(results, 'A')).toBe('2025-01-07');
  });

  it('holds an earlier FF drop so the finish is not before the predecessor finish', () => {
    // A (3d) may not finish before Fri 10 → starts no earlier than Wed 8.
    const tasks = [P, task('A', '2025-01-08', '2025-01-10')];
    const { results } = runCpmForwardPass(tasks, [edge('P', 'A', 'FF')], 'A', '2025-01-02');
    expect(start(results, 'A')).toBe('2025-01-08');
  });

  it('places a drop later than the network at the drop', () => {
    const tasks = [P, task('A', '2025-01-13', '2025-01-15'), task('C', '2025-01-16', '2025-01-17')];
    const edges = [edge('P', 'A'), edge('A', 'C')];
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-20');
    expect(start(results, 'A')).toBe('2025-01-20');
    expect(start(results, 'C')).toBe('2025-01-23');
  });

  it('does not floor a completed task at its predecessors (ADR-0136)', () => {
    const tasks = [P, task('A', '2025-01-13', '2025-01-15', { isComplete: true })];
    const { results } = runCpmForwardPass(tasks, [edge('P', 'A')], 'A', '2025-01-08');
    expect(start(results, 'A')).toBe('2025-01-08');
  });

  it('holds an earlier milestone drop behind its FS predecessor', () => {
    const tasks = [
      P,
      task('M', '2025-01-10', '2025-01-10', { durationDays: 0, isMilestone: true }),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('P', 'M')], 'M', '2025-01-07');
    const m = results.find((r) => r.taskId === 'M');
    expect(m?.earlyStart).toBe('2025-01-10');
  });
});

describe('runCpmForwardPass — completed-no-actuals data-date cap (#4539, #5045)', () => {
  // A (3d) is complete by percent alone, so a drop moves it (it lands as
  // planned_start). Data date Wed 15 Jan 2025, project start Mon 6 Jan.
  const A = () => task('A', '2025-01-08', '2025-01-10', { isComplete: true });
  const run = (drop: string, statusDate: string | null, projectStart: string | null) => {
    const { results } = runCpmForwardPass([A()], [], 'A', drop, statusDate, null, projectStart);
    return results.find((r) => r.taskId === 'A');
  };

  it('lays a drop past the data date back to finish on it, keeping the full duration', () => {
    // Laid out from Mon 20 the span ends Wed 22 > Wed 15 → finish Wed 15, start Mon 13.
    const a = run('2025-01-20', '2025-01-15', '2025-01-06');
    expect(a?.earlyStart).toBe('2025-01-13');
    expect(a?.earlyFinish).toBe('2025-01-15');
  });

  it('finishes on the working day before a weekend data date', () => {
    // Data date Sat 18 → finish Fri 17, start Wed 15.
    const a = run('2025-01-27', '2025-01-18', '2025-01-06');
    expect(a?.earlyFinish).toBe('2025-01-17');
    expect(a?.earlyStart).toBe('2025-01-15');
  });

  it('leaves a span that finishes by the data date where it was dropped', () => {
    const a = run('2025-01-09', '2025-01-15', '2025-01-06');
    expect(a?.earlyStart).toBe('2025-01-09');
    expect(a?.earlyFinish).toBe('2025-01-13');
  });

  it('caps nothing when the data date is at or before the project start', () => {
    const a = run('2025-01-20', '2025-01-04', '2025-01-06');
    expect(a?.earlyStart).toBe('2025-01-20');
  });

  it('caps at a data date after the project start that snaps to its first working day (#5184)', () => {
    // Start Sat 4 Jan and data date Sun 5 Jan both snap to Mon 6 Jan, but the data
    // date is after the start, so it caps: finish Fri 3 Jan, full 3 days back to Wed 1.
    const a = run('2025-01-20', '2025-01-05', '2025-01-04');
    expect(a?.earlyFinish).toBe('2025-01-03');
    expect(a?.earlyStart).toBe('2025-01-01');
  });

  it('caps nothing when the data date is the project start itself (#4635)', () => {
    expect(run('2025-01-20', '2025-01-06', '2025-01-06')?.earlyStart).toBe('2025-01-20');
  });

  it('previews a drop before the project start at the project start, as the server lays it out', () => {
    const a = run('2024-12-30', '2025-01-15', '2025-01-06');
    expect(a?.earlyStart).toBe('2025-01-06');
    expect(a?.earlyFinish).toBe('2025-01-08');
  });

  it('caps nothing without a project start, which the gate needs', () => {
    expect(run('2025-01-20', '2025-01-15', null)?.earlyStart).toBe('2025-01-20');
  });

  it('never caps an incomplete task (it is floored at the data date instead)', () => {
    const { results } = runCpmForwardPass(
      [task('B', '2025-01-08', '2025-01-10')],
      [],
      'B',
      '2025-01-20',
      '2025-01-15',
      null,
      '2025-01-06',
    );
    expect(results.find((r) => r.taskId === 'B')?.earlyStart).toBe('2025-01-20');
  });

  it('applies the same cap on the prepared (resident drag) path', () => {
    const prepared = prepareCpmForwardPass([A()], []);
    const { results } = runCpmForwardPassPrepared(
      prepared,
      'A',
      '2025-01-20',
      '2025-01-15',
      null,
      '2025-01-06',
    );
    expect(results.find((r) => r.taskId === 'A')?.earlyStart).toBe('2025-01-13');
  });
});

describe('runCpmForwardPass', () => {
  it('moves a single task to the new start with correct finish', () => {
    const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10')]; // 5 days
    const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-13');

    expect(results).toHaveLength(1);
    expect(results[0].earlyStart).toBe('2025-01-13');
    expect(results[0].earlyFinish).toBe('2025-01-17'); // 5 days inclusive
  });

  it('propagates FS dependency to downstream task', () => {
    // A (5d) → FS → B (3d)
    // Drag A to Jan 13 (Mon) → A finishes Jan 17 (Fri) → the day after (Jan
    // 18) is a Saturday, so B's calendar-aware start snaps forward to Jan 20
    // (Mon) → finishes Jan 22 (issue #1493: previously computed as the
    // calendar-blind Jan 18 → Jan 20, ignoring the intervening weekend).
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10'),
      task('B', '2025-01-11', '2025-01-13'), // original: starts after A
    ];
    const edges: CpmEdge[] = [edge('A', 'B', 'FS')];

    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-13');
    const a = results.find((r) => r.taskId === 'A')!;
    const b = results.find((r) => r.taskId === 'B')!;

    expect(a.earlyStart).toBe('2025-01-13');
    expect(a.earlyFinish).toBe('2025-01-17');
    expect(b.earlyStart).toBe('2025-01-20');
    expect(b.earlyFinish).toBe('2025-01-22');
  });

  it('propagates SS dependency correctly', () => {
    // A (5d) → SS → B (3d): B starts when A starts
    // Drag A to Jan 13 → B starts Jan 13 → finishes Jan 15
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10'),
      task('B', '2025-01-06', '2025-01-08'),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B', 'SS')], 'A', '2025-01-13');
    const b = results.find((r) => r.taskId === 'B')!;
    expect(b.earlyStart).toBe('2025-01-13');
    expect(b.earlyFinish).toBe('2025-01-15');
  });

  it('propagates FF dependency correctly', () => {
    // A (5d, finishes Jan 17) → FF → B (3d): B finishes no earlier than A
    // B start = A.finish - B.duration + 1 = Jan 17 - 3 + 1 = Jan 15
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10'),
      task('B', '2025-01-06', '2025-01-08'), // original 3 days
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B', 'FF')], 'A', '2025-01-13');
    const b = results.find((r) => r.taskId === 'B')!;
    // A finishes Jan 17; B should finish Jan 17 (FF), starting Jan 15
    expect(b.earlyFinish).toBe('2025-01-17');
  });

  it('computes deltaDays correctly for slipping task', () => {
    // A originally finishes Jan 10; dragged to finish Jan 17 → delta = +7
    const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10')];
    const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-13');
    expect(results[0].deltaDays).toBe(7);
  });

  it('marks task as critical when new finish exceeds lateFinish', () => {
    // A has lateFinish Jan 15; after drag it finishes Jan 17 → critical
    const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10', { lateFinish: '2025-01-15' })];
    const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-13');
    expect(results[0].isCritical).toBe(true);
  });

  it('does not mark task as critical when finish is within float', () => {
    // A has lateFinish Jan 20; after drag it finishes Jan 17 — still on track
    const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10', { lateFinish: '2025-01-20' })];
    const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-13');
    expect(results[0].isCritical).toBe(false);
  });

  it('identifies worst milestone', () => {
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10'),
      task('M1', '2025-01-11', '2025-01-11', {
        isMilestone: true,
        name: 'Go Live',
        durationDays: 1,
      }),
    ];
    const { worstMilestone } = runCpmForwardPass(tasks, [edge('A', 'M1', 'FS')], 'A', '2025-01-13');
    expect(worstMilestone).not.toBeNull();
    expect(worstMilestone?.name).toBe('Go Live');
    // The day after A's Fri finish is a Saturday, so the milestone's
    // calendar-aware FS start snaps to Mon Jan 20 (issue #1493) — 9 days vs
    // the original Jan 11, not the calendar-blind Jan 18 (7 days).
    expect(worstMilestone?.deltaDays).toBe(9); // Jan 20 vs Jan 11
  });

  it('returns null worstMilestone when no milestones present', () => {
    const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10')];
    const { worstMilestone } = runCpmForwardPass(tasks, [], 'A', '2025-01-13');
    expect(worstMilestone).toBeNull();
  });

  it('handles chains of 3+ tasks', () => {
    // A (2d) → B (2d) → C (2d); drag A by +7
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-07'),
      task('B', '2025-01-08', '2025-01-09'),
      task('C', '2025-01-10', '2025-01-11'),
    ];
    const edges: CpmEdge[] = [edge('A', 'B'), edge('B', 'C')];
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-13');
    const c = results.find((r) => r.taskId === 'C')!;
    // A: Jan 13–14, B: Jan 15–16, C starts Jan 17 (Fri); its own 2-day span
    // skips the weekend before landing on Jan 20 (issue #1493).
    expect(c.earlyStart).toBe('2025-01-17');
    expect(c.earlyFinish).toBe('2025-01-20');
  });

  it('propagates SF dependency correctly', () => {
    // A (5d) → SF → B (3d): B finishes no later than the working day before A
    // starts (MS Project / P6 reading, #4145 — the same one milestones use).
    // Drag A to Jan 14 (Tue) → B finishes Mon Jan 13; walking 3 working days
    // back lands B's earlyStart on Jan 9 (Thu) — skipping the weekend in
    // between (issue #1493).
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10'),
      task('B', '2025-01-06', '2025-01-08'), // 3 days, starts before the constraint
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B', 'SF')], 'A', '2025-01-14');
    const b = results.find((r) => r.taskId === 'B')!;
    expect(b.earlyStart).toBe('2025-01-09');
    expect(b.earlyFinish).toBe('2025-01-13');
  });

  // -------------------------------------------------------------------------
  // Calendar-aware day math (issue #1493)
  // -------------------------------------------------------------------------

  describe('calendar-aware day math (issue #1493)', () => {
    it('skips the weekend when an FS chain crosses one', () => {
      // A (5d, Mon–Fri) → FS → B (3d). Drag A to start Fri 2025-01-10 (still
      // a working day) → A spans Fri, then skips the weekend and continues
      // Mon–Thu (5 working days: Jan10, Jan13, Jan14, Jan15, Jan16) →
      // finishes Thu 2025-01-16. B must start the next working day, Fri
      // 2025-01-17, and span 3 working days (Fri, Mon, Tue) → finishes
      // 2025-01-21. A calendar-blind engine would finish A on 2025-01-14
      // (raw +4 days) and B on 2025-01-17 — this test would still pass by
      // coincidence for B's start, so the A-finish assertion is the one that
      // catches the calendar-blind bug.
      const tasks: CpmTask[] = [
        task('A', '2025-01-06', '2025-01-10'),
        task('B', '2025-01-11', '2025-01-13'),
      ];
      const edges: CpmEdge[] = [edge('A', 'B', 'FS')];
      const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-10');
      const a = results.find((r) => r.taskId === 'A')!;
      const b = results.find((r) => r.taskId === 'B')!;

      expect(a.earlyStart).toBe('2025-01-10');
      expect(a.earlyFinish).toBe('2025-01-16'); // skips Jan11–12 weekend
      expect(b.earlyStart).toBe('2025-01-17');
      expect(b.earlyFinish).toBe('2025-01-21'); // skips Jan18–19 weekend
    });

    it('snaps a drag onto a weekend forward to the next working day', () => {
      const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10')]; // 5d
      // Drag to Saturday 2025-01-11 — must snap to Monday 2025-01-13.
      const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-11');
      expect(results[0].earlyStart).toBe('2025-01-13');
      expect(results[0].earlyFinish).toBe('2025-01-17');
    });

    it('recomputes finish from working-day duration, not a fixed calendar-ms span', () => {
      // A explicitly carries durationDays = 5 even though its original dates
      // (Mon–Fri) span exactly 5 calendar days too — dragging it to a start
      // that crosses a weekend must still honor the 5 *working*-day duration.
      const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10', { durationDays: 5 })];
      const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-08'); // Wed
      // Wed, Thu, Fri, (skip Sat/Sun), Mon, Tue = 5 working days
      expect(results[0].earlyFinish).toBe('2025-01-14');
    });
  });

  // -------------------------------------------------------------------------
  // Lag threading (issue #1493)
  // -------------------------------------------------------------------------

  describe('lag threading (issue #1493)', () => {
    it('applies positive lag on an FS edge', () => {
      // A (2d, Mon–Tue) → FS lag=2 → B (2d). B would start Wed without lag;
      // +2 calendar days lands on Fri (still a working day) → no snap needed.
      const tasks: CpmTask[] = [
        task('A', '2025-01-06', '2025-01-07'),
        task('B', '2025-01-08', '2025-01-09'),
      ];
      const edges: CpmEdge[] = [edge('A', 'B', 'FS', 2)];
      const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-06');
      const b = results.find((r) => r.taskId === 'B')!;
      expect(b.earlyStart).toBe('2025-01-10'); // Fri: Jan8 (no-lag start) + 2d
      expect(b.earlyFinish).toBe('2025-01-13'); // 2 working days: Fri, then Mon (skips weekend)
    });

    it('snaps an FS edge with lag landing on a weekend to the next working day', () => {
      // A (2d, Mon–Tue) → FS lag=3 → B. No-lag start would be Wed Jan8;
      // +3 calendar days = Sat Jan11 → snaps forward to Mon Jan13.
      const tasks: CpmTask[] = [
        task('A', '2025-01-06', '2025-01-07'),
        task('B', '2025-01-08', '2025-01-09'),
      ];
      const edges: CpmEdge[] = [edge('A', 'B', 'FS', 3)];
      const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-06');
      const b = results.find((r) => r.taskId === 'B')!;
      expect(b.earlyStart).toBe('2025-01-13');
    });

    it('applies negative lag (lead) on an SS edge', () => {
      // A (5d) → SS lag=-2 → B: B may start 2 calendar days before A starts.
      const tasks: CpmTask[] = [
        task('A', '2025-01-06', '2025-01-10'),
        task('B', '2025-01-06', '2025-01-08'),
      ];
      const edges: CpmEdge[] = [edge('A', 'B', 'SS', -2)];
      // Drag A to start Jan 13 (Mon) → B's SS-with-lead constraint = Jan 11
      // (Sat) → snaps forward to Jan 13 (Mon) since a lead cannot pull the
      // constraint before the nearest working day.
      const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-13');
      const b = results.find((r) => r.taskId === 'B')!;
      expect(b.earlyStart).toBe('2025-01-13');
    });
  });

  // -------------------------------------------------------------------------
  // Real float / CP-flip fix (issue #1493)
  // -------------------------------------------------------------------------

  describe('CP-flip badge uses real float, not a finish/baseline proxy', () => {
    it('flags critical when the new finish lands exactly on lateFinish (zero float)', () => {
      // Before the fix, `>` (not `>=`) meant a task landing exactly on its
      // late finish — the textbook zero-float definition of "critical" — was
      // never flagged, only an overrun was.
      const tasks: CpmTask[] = [
        task('A', '2025-01-06', '2025-01-10', { lateFinish: '2025-01-17' }),
      ];
      const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-13');
      expect(results[0].earlyFinish).toBe('2025-01-17');
      expect(results[0].isCritical).toBe(true);
    });

    it('does not flag critical when ample real float remains, even though the task slipped', () => {
      // This is the scenario the wrong-proxy bug broke: a task using its own
      // (pre-drag) finish as a lateFinish stand-in would flag ANY slip as
      // critical. With a real, generous lateFinish, a slipping-but-still-safe
      // task must not be flagged.
      const tasks: CpmTask[] = [
        task('A', '2025-01-06', '2025-01-10', { lateFinish: '2025-02-01' }),
      ];
      const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-13');
      expect(results[0].deltaDays).toBeGreaterThan(0); // it did slip
      expect(results[0].isCritical).toBe(false); // but well within float
    });
  });
});

// ---------------------------------------------------------------------------
// ADR-0132 progress semantics (issue #2813)
//
// Every expectation below is hand-computed against the server's forward pass
// (`engine/forward.py::_forward_pass` / `_pinned_placement` / `engine/calendar_math.py::_effective_duration_days`
// / `_compute_scheduled_start`), because the whole point of the fix is that the
// preview and the commit agree. All dates are 2026: Jan 5 is a Monday, so
// Mon–Fri weeks fall on 5/12/19/26 and the fixtures read cleanly.
// ---------------------------------------------------------------------------

describe('runCpmForwardPass — ADR-0132 progress semantics', () => {
  describe('completed work is pinned', () => {
    it('does not move a pinned task, and stops the cascade at it', () => {
      // P → FS → C(complete, actuals recorded) → FS → D
      // `_pinned_placement` takes C out of network logic entirely, so dragging
      // P has no effect on C — and therefore none on D either. Before the fix
      // the ripple ran straight through C and pushed both.
      const tasks: CpmTask[] = [
        task('P', '2026-01-05', '2026-01-09'),
        task('C', '2026-01-12', '2026-01-16', {
          isComplete: true,
          actualStart: '2026-01-12',
          actualFinish: '2026-01-16',
        }),
        task('D', '2026-01-19', '2026-01-21'),
      ];
      const edges: CpmEdge[] = [edge('P', 'C', 'FS'), edge('C', 'D', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'P', '2026-03-02');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      expect(byId('P').earlyStart).toBe('2026-03-02');
      expect(byId('P').earlyFinish).toBe('2026-03-06');

      expect(byId('C').earlyStart).toBe('2026-01-12');
      expect(byId('C').earlyFinish).toBe('2026-01-16');
      expect(byId('C').deltaDays).toBe(0);

      expect(byId('D').earlyStart).toBe('2026-01-19');
      expect(byId('D').deltaDays).toBe(0);
    });

    it('keeps the pinned finish feeding successors that are not yet clear of it', () => {
      // Same pin, but D currently starts BEFORE C's finish allows. The pin
      // removes C from the recompute without removing it from the network:
      // its unchanged finish still pushes D to the next working day after it.
      const tasks: CpmTask[] = [
        task('C', '2026-01-12', '2026-01-16', {
          isComplete: true,
          actualStart: '2026-01-12',
          actualFinish: '2026-01-16',
        }),
        task('D', '2026-01-06', '2026-01-08'),
      ];
      const edges: CpmEdge[] = [edge('C', 'D', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'C', '2026-04-06');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      // The drag target itself is pinned, and this drop is past its recorded
      // finish: painting from it would invert the bar, so the bar stays.
      expect(byId('C').earlyStart).toBe('2026-01-12');
      expect(byId('C').earlyFinish).toBe('2026-01-16');
      // …and its finish still constrains D: Jan 17 is a Saturday → Jan 19.
      expect(byId('D').earlyStart).toBe('2026-01-19');
      expect(byId('D').earlyFinish).toBe('2026-01-21');
    });

    it('does not let a predecessor move a complete-without-actuals task', () => {
      // `_pinned_placement` pins every completed task (#4343): one complete by
      // percent_complete alone sits at the project start or its SNET, and no
      // predecessor moves it. The preview used to push it after A.
      const tasks: CpmTask[] = [
        task('A', '2026-01-05', '2026-01-09'),
        task('B', '2026-01-05', '2026-01-07', { isComplete: true }),
        task('C', '2026-01-08', '2026-01-09'),
      ];
      const edges: CpmEdge[] = [edge('A', 'B', 'FS'), edge('B', 'C', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'A', '2026-03-02');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      expect(byId('A').earlyStart).toBe('2026-03-02');
      expect(byId('B').earlyStart).toBe('2026-01-05');
      expect(byId('B').earlyFinish).toBe('2026-01-07');
      expect(byId('B').deltaDays).toBe(0);
      // …so nothing reaches C through it either.
      expect(byId('C').earlyStart).toBe('2026-01-08');
      expect(byId('C').deltaDays).toBe(0);
    });

    it('keeps a complete-without-actuals milestone an instant its successor reads at the start of its day', () => {
      // P → M(milestone, complete, no actuals) → B. The server pins M at the
      // start of its day and keeps it an instant (#4343), exactly like a live
      // milestone with no links, so B starts on M's day — not the day after, as
      // it would after ordinary work. Dragging P moves neither.
      const m = {
        ...task('M', '2026-01-05', '2026-01-05', {
          isMilestone: true,
          isComplete: true,
          durationDays: 0,
        }),
        milestoneAtDayEnd: false,
      };
      const tasks: CpmTask[] = [
        task('P', '2026-01-05', '2026-01-09'),
        m,
        task('B', '2026-01-05', '2026-01-07'),
      ];
      const edges: CpmEdge[] = [edge('P', 'M', 'FS'), edge('M', 'B', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'P', '2026-03-02');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      expect(byId('M').earlyStart).toBe('2026-01-05');
      expect(byId('M').deltaDays).toBe(0);
      expect(byId('B').earlyStart).toBe('2026-01-05');
      expect(byId('B').earlyFinish).toBe('2026-01-07');
    });

    it('keeps a milestone completed WITH actuals and no work predecessor at the start of its day', () => {
      // #4433. COMPLETE stamps `actual_finish`; a closed milestone with no work
      // predecessor stays an instant at the START of that day server-side
      // (milestoneAtDayEnd false), so B starts on M's day, not the day after.
      // Before, the preview read M as ordinary work and put B a working day
      // later than the server would on commit.
      const m = {
        ...task('M', '2026-01-05', '2026-01-05', {
          isMilestone: true,
          isComplete: true,
          durationDays: 0,
          actualFinish: '2026-01-05',
        }),
        milestoneAtDayEnd: false,
      };
      const tasks: CpmTask[] = [
        task('P', '2026-01-05', '2026-01-09'),
        m,
        task('B', '2026-01-05', '2026-01-07'),
      ];
      const edges: CpmEdge[] = [edge('M', 'B', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'P', '2026-03-02');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      expect(byId('M').earlyStart).toBe('2026-01-05');
      expect(byId('M').deltaDays).toBe(0);
      expect(byId('B').earlyStart).toBe('2026-01-05');
      expect(byId('B').earlyFinish).toBe('2026-01-07');
      expect(byId('B').deltaDays).toBe(0);
    });

    it.each([
      // #4631/#4702: a weekend actual_finish reads as the close of Friday, for FF
      // and lagged FS links alike, so B lands where a Friday finish puts it.
      ['FF', 0, '2026-01-09'],
      ['FF', -1, '2026-01-08'],
      ['FS', 2, '2026-01-12'], // Sat 00:00 + 2 = Mon; the verbatim Sunday gave Tue
    ] as const)(
      'reads a Saturday actual_finish in working time on a %s%s link',
      (type, lag, finish) => {
        const tasks: CpmTask[] = [
          task('A', '2026-01-08', '2026-01-10', {
            isComplete: true,
            durationDays: 2,
            actualFinish: '2026-01-10',
          }),
          task('B', '2026-01-12', '2026-01-12'),
          task('X', '2026-01-05', '2026-01-05'),
        ];
        const { results } = runCpmForwardPass(
          tasks,
          [edge('A', 'B', type, lag)],
          'X',
          '2026-01-06',
        );
        const b = results.find((r) => r.taskId === 'B')!;
        expect(b.earlyFinish).toBe(finish);
      },
    );

    it.each([
      // #4702: a weekend actual_start reads as the opening of Monday 01-12, so a
      // successor lands where a Monday start puts it, at every lag.
      ['SS', 0, '2026-01-13'],
      ['SS', 2, '2026-01-15'],
      ['SF', 0, '2026-01-09'],
      ['SF', 2, '2026-01-13'],
    ] as const)(
      'reads a Saturday actual_start in working time on a %s%s link',
      (type, lag, finish) => {
        const run = (actualStart: string) => {
          const tasks: CpmTask[] = [
            task('A', actualStart, '2026-01-16', { durationDays: 5, actualStart }),
            task('B', '2026-01-12', '2026-01-13'),
            task('X', '2026-01-05', '2026-01-05'),
          ];
          const { results } = runCpmForwardPass(
            tasks,
            [edge('A', 'B', type, lag)],
            'X',
            '2026-01-06',
          );
          return results.find((r) => r.taskId === 'B')!;
        };
        const saturday = run('2026-01-10');
        expect(saturday.earlyFinish).toBe(finish);
        expect(saturday.earlyFinish).toBe(run('2026-01-12').earlyFinish);
      },
    );

    it('keeps a milestone completed WITH actuals after work at the end of its day', () => {
      // #4433, "preserve the live edge": P -> M -> B with M closed on P's finish
      // day. The server keeps M at the END of that day, as it was live
      // (milestoneAtDayEnd true), so B starts the next working day — not on M's
      // own day, which would start B while P was still finishing.
      const m = {
        ...task('M', '2026-01-09', '2026-01-09', {
          isMilestone: true,
          isComplete: true,
          durationDays: 0,
          actualFinish: '2026-01-09',
        }),
        milestoneAtDayEnd: true,
      };
      const tasks: CpmTask[] = [
        task('P', '2026-01-05', '2026-01-09', {
          isComplete: true,
          actualStart: '2026-01-05',
          actualFinish: '2026-01-09',
        }),
        m,
        task('B', '2026-01-12', '2026-01-13'),
        task('X', '2026-01-05', '2026-01-05'),
      ];
      const edges: CpmEdge[] = [edge('P', 'M', 'FS'), edge('M', 'B', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'X', '2026-01-06');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      expect(byId('M').earlyStart).toBe('2026-01-09');
      expect(byId('B').earlyStart).toBe('2026-01-12');
      expect(byId('B').earlyFinish).toBe('2026-01-13');
      expect(byId('B').deltaDays).toBe(0);
    });

    it('reads a closed milestone with split actuals at its actual_finish day, as the server does', () => {
      // #4458. A milestone with actual_start Monday and actual_finish Wednesday
      // is shown on, and linked from, Wednesday server-side: its early_start,
      // scheduled_start and early_finish all name actual_finish. The preview
      // must read the same instant, so its SS and FS successors stay on
      // Wednesday rather than moving to the actual_start day.
      const m = {
        ...task('M', '2026-01-07', '2026-01-07', {
          isMilestone: true,
          isComplete: true,
          durationDays: 0,
          actualStart: '2026-01-05',
          actualFinish: '2026-01-07',
        }),
        milestoneAtDayEnd: false,
      };
      const tasks: CpmTask[] = [
        m,
        task('S', '2026-01-07', '2026-01-07'),
        task('F', '2026-01-07', '2026-01-07'),
        task('X', '2026-01-05', '2026-01-05'),
      ];
      const edges: CpmEdge[] = [edge('M', 'S', 'SS'), edge('M', 'F', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'X', '2026-01-06');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      expect(byId('M').earlyStart).toBe('2026-01-07');
      expect(byId('M').deltaDays).toBe(0);
      expect(byId('S').earlyStart).toBe('2026-01-07');
      expect(byId('S').deltaDays).toBe(0);
      expect(byId('F').earlyStart).toBe('2026-01-07');
      expect(byId('F').deltaDays).toBe(0);
    });

    it('ignores a stale earlyStart on a split-actuals closed milestone', () => {
      // #4458. The row can carry an earlyStart left over from before the
      // milestone was closed (actual_start day); the pin must still read
      // actual_finish, so SS and FS successors stay on Wednesday.
      const m = {
        ...task('M', '2026-01-05', '2026-01-07', {
          isMilestone: true,
          isComplete: true,
          durationDays: 0,
          actualStart: '2026-01-05',
          actualFinish: '2026-01-07',
        }),
        milestoneAtDayEnd: false,
      };
      const tasks: CpmTask[] = [
        m,
        task('S', '2026-01-07', '2026-01-07'),
        task('F', '2026-01-07', '2026-01-07'),
        task('X', '2026-01-05', '2026-01-05'),
      ];
      const edges: CpmEdge[] = [edge('M', 'S', 'SS'), edge('M', 'F', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'X', '2026-01-06');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      expect(byId('S').earlyStart).toBe('2026-01-07');
      expect(byId('S').deltaDays).toBe(0);
      expect(byId('F').earlyStart).toBe('2026-01-07');
      expect(byId('F').deltaDays).toBe(0);
    });

    it('still moves a complete-without-actuals task when it is the drag target', () => {
      // The drop lands as `planned_start`, which the server's pin honors for a
      // task with no actuals — so unlike an actuals-pinned task, it moves, keeps
      // its FULL 3-day duration (ADR-0136), and carries its successor along.
      const tasks: CpmTask[] = [
        task('B', '2026-01-05', '2026-01-07', { isComplete: true }),
        task('C', '2026-01-08', '2026-01-09'),
      ];
      const edges: CpmEdge[] = [edge('B', 'C', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'B', '2026-01-12');
      const byId = (id: string) => results.find((r) => r.taskId === id)!;

      expect(byId('B').earlyStart).toBe('2026-01-12');
      expect(byId('B').earlyFinish).toBe('2026-01-14');
      expect(byId('C').earlyStart).toBe('2026-01-15');
    });

    it('does not floor a dropped complete task at the data date', () => {
      // Completed work is historical: the server never floors it at the data
      // date, so a drop before it stays where it was dropped.
      const tasks: CpmTask[] = [task('B', '2026-01-19', '2026-01-21', { isComplete: true })];

      const { results } = runCpmForwardPass(tasks, [], 'B', '2026-01-12', '2026-02-02');
      expect(results.find((r) => r.taskId === 'B')!.earlyStart).toBe('2026-01-12');
    });
  });

  describe('in-progress work contributes only its remaining duration', () => {
    it('lays the remaining duration ahead of the successors, not the full one', () => {
      // B is a 10-day task at 80%: 2 days left. The server pushes 2 days in
      // front of anything downstream; the pre-fix preview pushed all 10.
      const tasks: CpmTask[] = [
        task('A', '2026-01-05', '2026-01-09'),
        task('B', '2026-01-05', '2026-02-03', {
          durationDays: 10,
          remainingDuration: 2,
          actualStart: '2026-01-05',
        }),
      ];
      const edges: CpmEdge[] = [edge('A', 'B', 'FS')];

      const { results } = runCpmForwardPass(tasks, edges, 'A', '2026-03-02');
      const b = results.find((r) => r.taskId === 'B')!;

      // A finishes Mar 6 (Fri); Mar 7 is a Saturday → B's remaining window
      // opens Mar 9 (Mon) and closes Mar 10 — two working days, not ten
      // (which would have landed on Mar 20).
      expect(b.earlyFinish).toBe('2026-03-10');
      // The SPAN start does not move: work began Jan 5 and still did
      // (`_compute_scheduled_start` → actual_start).
      expect(b.earlyStart).toBe('2026-01-05');
    });

    it('floors the dragged in-progress task at its recorded actual start', () => {
      // Dropping a started task before the day work actually began is not a
      // reschedule the server will honor — `es_constraints` includes
      // actual_start, so the early window cannot precede it.
      const tasks: CpmTask[] = [
        task('B', '2026-01-05', '2026-02-03', {
          durationDays: 10,
          remainingDuration: 2,
          actualStart: '2026-01-05',
        }),
      ];

      const { results } = runCpmForwardPass(tasks, [], 'B', '2025-12-01');

      expect(results[0].earlyStart).toBe('2026-01-05');
      expect(results[0].earlyFinish).toBe('2026-01-06');
    });

    it('moves only the finish side when a started task is dragged later', () => {
      // planned_start moves past actual_start, so the span start follows the
      // drop (`max(planned_start, scheduled_start)`) while the window carries
      // the remaining 2 days.
      const tasks: CpmTask[] = [
        task('B', '2026-01-05', '2026-02-03', {
          durationDays: 10,
          remainingDuration: 2,
          actualStart: '2026-01-05',
        }),
      ];

      const { results } = runCpmForwardPass(tasks, [], 'B', '2026-02-16');

      expect(results[0].earlyStart).toBe('2026-02-16');
      expect(results[0].earlyFinish).toBe('2026-02-17');
    });
  });

  describe('the dragged task is floored at the data date', () => {
    it('resolves a drop in the past to the data date', () => {
      const tasks: CpmTask[] = [task('A', '2026-01-05', '2026-01-09')];

      const { results } = runCpmForwardPass(tasks, [], 'A', '2025-12-01', '2026-01-05');

      expect(results[0].earlyStart).toBe('2026-01-05');
      expect(results[0].earlyFinish).toBe('2026-01-09');
    });

    it('applies no data-date floor when the caller supplies none', () => {
      // The `?? today` resolution is the caller's job (ScheduleView), which
      // keeps this engine a pure function and its fixtures from decaying
      // against the wall clock.
      const tasks: CpmTask[] = [task('A', '2026-01-05', '2026-01-09')];

      const { results } = runCpmForwardPass(tasks, [], 'A', '2025-12-01');

      expect(results[0].earlyStart).toBe('2025-12-01');
      expect(results[0].earlyFinish).toBe('2025-12-05');
    });
  });

  it('previews a complete → in-progress → future chain the way the server computes it', () => {
    // C1 complete with actuals (pinned), C2 a 10-day task with 4 days left,
    // C3 not started. Dragging C2 to Feb 16 must leave C1 alone, lay C2's
    // four remaining days from the drop, and cascade only that much onto C3.
    const tasks: CpmTask[] = [
      task('C1', '2026-01-05', '2026-01-09', {
        isComplete: true,
        actualStart: '2026-01-05',
        actualFinish: '2026-01-09',
      }),
      task('C2', '2026-01-12', '2026-01-30', {
        durationDays: 10,
        remainingDuration: 4,
        actualStart: '2026-01-12',
      }),
      task('C3', '2026-02-02', '2026-02-04'),
    ];
    const edges: CpmEdge[] = [edge('C1', 'C2', 'FS'), edge('C2', 'C3', 'FS')];

    const { results } = runCpmForwardPass(tasks, edges, 'C2', '2026-02-16');
    const byId = (id: string) => results.find((r) => r.taskId === id)!;

    // C1: pinned to its actuals, untouched.
    expect(byId('C1').earlyStart).toBe('2026-01-05');
    expect(byId('C1').earlyFinish).toBe('2026-01-09');
    expect(byId('C1').deltaDays).toBe(0);

    // C2: four remaining working days from Mon Feb 16 → Thu Feb 19. With the
    // full ten it would have run to Feb 27.
    expect(byId('C2').earlyStart).toBe('2026-02-16');
    expect(byId('C2').earlyFinish).toBe('2026-02-19');

    // C3: the day after C2's finish is Fri Feb 20 → three working days to
    // Tue Feb 24 (Feb 21/22 are the weekend).
    expect(byId('C3').earlyStart).toBe('2026-02-20');
    expect(byId('C3').earlyFinish).toBe('2026-02-24');
  });

  it('translates an FF constraint through the remaining duration, not the full one', () => {
    // B is a 10-day task with 3 days left, finish-to-finish with A. Backing the
    // FULL ten days off A's finish would put B's window in February and let it
    // finish BEFORE A — silently breaking the very constraint being applied.
    const tasks: CpmTask[] = [
      task('A', '2026-01-05', '2026-01-09'),
      task('B', '2026-01-05', '2026-01-30', {
        durationDays: 10,
        remainingDuration: 3,
        actualStart: '2026-01-05',
      }),
    ];
    const edges: CpmEdge[] = [edge('A', 'B', 'FF')];

    const { results } = runCpmForwardPass(tasks, edges, 'A', '2026-03-02');
    const byId = (id: string) => results.find((r) => r.taskId === id)!;

    expect(byId('A').earlyFinish).toBe('2026-03-06');
    // B lands exactly on A's finish, which is what FF means.
    expect(byId('B').earlyFinish).toBe('2026-03-06');
    expect(byId('B').earlyStart).toBe('2026-01-05');
  });
});

// ---------------------------------------------------------------------------
// SS/SF out of a started task measure from its recorded start (#4523)
//
// The server engines anchor a start-side link on a started task's
// `actual_start`, not on its remaining-work window. The preview must too, or
// a drag that moves a started task's remaining work paints its SS/SF
// successors later than the server puts them, and they snap back on commit.
// ---------------------------------------------------------------------------

describe('runCpmForwardPass — SS/SF from a started task (#4523)', () => {
  it('leaves an SS successor on the recorded start when an upstream drag pushes the started task', () => {
    // P -FS-> A (started Mon Jan 5, 10d with 6 left) -SS+3-> B. Dragging P out
    // to Jan 12 pushes A's remaining work, but A started on Jan 5, so B stays
    // on Jan 5 + 3 = Thu Jan 8 — not three days after A's pushed window.
    const tasks: CpmTask[] = [
      task('P', '2026-01-05', '2026-01-06'),
      task('A', '2026-01-05', '2026-01-16', {
        durationDays: 10,
        remainingDuration: 6,
        actualStart: '2026-01-05',
      }),
      task('B', '2026-01-08', '2026-01-09'),
    ];
    const edges: CpmEdge[] = [edge('P', 'A', 'FS'), edge('A', 'B', 'SS', 3)];

    const { results } = runCpmForwardPass(tasks, edges, 'P', '2026-01-12');
    const byId = (id: string) => results.find((r) => r.taskId === id)!;

    expect(byId('A').earlyFinish).toBe('2026-01-21');
    expect(byId('B').earlyStart).toBe('2026-01-08');
    expect(byId('B').earlyFinish).toBe('2026-01-09');
  });

  it('measures an SF+2 successor from the day before the recorded start', () => {
    // A started Mon Jan 5: the SF+2 bound is Jan 4 + 2 = Tue Jan 6, whatever
    // the drag does to A's remaining work.
    const tasks: CpmTask[] = [
      task('P', '2026-01-05', '2026-01-06'),
      task('A', '2026-01-05', '2026-01-16', {
        durationDays: 10,
        remainingDuration: 6,
        actualStart: '2026-01-05',
      }),
      task('B', '2026-01-05', '2026-01-06'),
    ];
    const edges: CpmEdge[] = [edge('P', 'A', 'FS'), edge('A', 'B', 'SF', 2)];

    const { results } = runCpmForwardPass(tasks, edges, 'P', '2026-01-12');
    const byId = (id: string) => results.find((r) => r.taskId === id)!;

    expect(byId('B').earlyFinish).toBe('2026-01-06');
  });

  it('measures an SS successor of in-progress work with no recorded start from its early start', () => {
    // A is 10d with 6 left and no actual_start (progress entered as a percentage
    // only). Its bar still starts on the derived span (Thu Jan 8), but the link
    // measures from its remaining window, as the server does (#5182): after the
    // drag A runs Wed Jan 14 → Wed Jan 21 and B lands on Jan 14 + 3 = Sat Jan 17 →
    // Mon Jan 19, not on the span start plus three days (Mon Jan 12).
    const tasks: CpmTask[] = [
      task('P', '2026-01-05', '2026-01-06'),
      task('A', '2026-01-02', '2026-01-15', { durationDays: 10, remainingDuration: 6 }),
      task('B', '2026-01-05', '2026-01-06'),
    ];
    const edges: CpmEdge[] = [edge('P', 'A', 'FS'), edge('A', 'B', 'SS', 3)];

    const { results } = runCpmForwardPass(tasks, edges, 'P', '2026-01-12');
    const byId = (id: string) => results.find((r) => r.taskId === id)!;

    expect(byId('A').earlyFinish).toBe('2026-01-21');
    expect(byId('B').earlyStart).toBe('2026-01-19');
  });

  it('still moves an SS successor of a task that has not started', () => {
    const tasks: CpmTask[] = [
      task('P', '2026-01-05', '2026-01-06'),
      task('A', '2026-01-07', '2026-01-16'),
      task('B', '2026-01-12', '2026-01-13'),
    ];
    const edges: CpmEdge[] = [edge('P', 'A', 'FS'), edge('A', 'B', 'SS', 3)];

    const { results } = runCpmForwardPass(tasks, edges, 'P', '2026-01-12');
    const byId = (id: string) => results.find((r) => r.taskId === id)!;

    // A now starts Wed Jan 14; +3 calendar days is Sat Jan 17 → Mon Jan 19.
    expect(byId('A').earlyStart).toBe('2026-01-14');
    expect(byId('B').earlyStart).toBe('2026-01-19');
  });
});

// ---------------------------------------------------------------------------
// Bidirectional relaxation (issue #3535)
//
// The pass used to write a successor's new window only when it was LATER than
// the incoming one, so every "we finished early, pull it in" drag showed no
// downstream movement at all. Relaxing in both directions is what the server's
// forward pass already does; these cases pin the floors that stop it from
// pulling something back that must not move.
// ---------------------------------------------------------------------------

describe('runCpmForwardPass — relaxation is bidirectional', () => {
  it('pulls a zero-slack successor earlier when its predecessor is dragged earlier', () => {
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      task('B', '2024-01-11', '2024-01-12'),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B')], 'A', '2024-01-01');
    const b = results.find((r) => r.taskId === 'B')!;

    // Pre-#3535: 2024-01-11 / 2024-01-12 / 0 — frozen at the stale slot.
    expect(b.earlyStart).toBe('2024-01-04');
    expect(b.earlyFinish).toBe('2024-01-05');
    expect(b.deltaDays).toBe(-7);
  });

  it('paints a coherent bar on a pull-in — the span start moves with the finish', () => {
    // The span floor used to be the span the task ARRIVED with, which is a
    // correct floor only while dates move forward. On a pull-in it pinned the
    // bar's left edge at the stale position while the finish moved back,
    // producing a bar that ended before it began.
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      task('B', '2024-01-11', '2024-01-12'),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B')], 'A', '2024-01-01');
    const b = results.find((r) => r.taskId === 'B')!;

    expect(new Date(b.earlyStart).getTime()).toBeLessThanOrEqual(new Date(b.earlyFinish).getTime());
  });

  it('will not pull a task back through its own planned_start (SNET)', () => {
    // The floor the old file header called out as the thing that "would matter
    // if this pass ever learned to pull tasks earlier". It has.
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      task('B', '2024-01-11', '2024-01-12', { plannedStart: '2024-01-09' }),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B')], 'A', '2024-01-01');
    const b = results.find((r) => r.taskId === 'B')!;

    // The network alone would allow 2024-01-04; the PM pinned 2024-01-09.
    expect(b.earlyStart).toBe('2024-01-09');
    expect(b.earlyFinish).toBe('2024-01-10');
  });

  it('snaps a planned_start that lands on a weekend to the next working day', () => {
    // Mirrors the server's `_next_working_day(task.planned_start, cal)`.
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      task('B', '2024-01-11', '2024-01-12', { plannedStart: '2024-01-06' }), // Saturday
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B')], 'A', '2024-01-01');
    const b = results.find((r) => r.taskId === 'B')!;

    expect(b.earlyStart).toBe('2024-01-08'); // the following Monday, not Sat/Sun
  });

  it('will not pull a started task back before its recorded actual start', () => {
    // ADR-0132 §2: actuals are truth. This floor was documented as "redundant
    // while this pass only pushes tasks forward" — it is now load-bearing.
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      task('B', '2024-01-11', '2024-01-12', { actualStart: '2024-01-10' }),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B')], 'A', '2024-01-01');
    const b = results.find((r) => r.taskId === 'B')!;

    expect(b.earlyStart).toBe('2024-01-10');
  });

  it('never moves a pinned successor, in either direction', () => {
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      task('B', '2024-01-11', '2024-01-12', {
        isComplete: true,
        actualStart: '2024-01-11',
        actualFinish: '2024-01-12',
      }),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('A', 'B')], 'A', '2024-01-01');
    const b = results.find((r) => r.taskId === 'B')!;

    expect(b.earlyStart).toBe('2024-01-11');
    expect(b.earlyFinish).toBe('2024-01-12');
    expect(b.deltaDays).toBe(0);
  });

  it('leaves a task alone when every predecessor edge left the subgraph', () => {
    // `latestConstraint` returns -Infinity here. The old `>` guard rejected it
    // by accident; with an unconditional write it has to be rejected on
    // purpose, or the task lands at the epoch.
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      task('Orphan', '2024-02-05', '2024-02-06'),
    ];
    const edges: CpmEdge[] = [edge('Missing', 'Orphan')];
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2024-01-01');
    const orphan = results.find((r) => r.taskId === 'Orphan')!;

    expect(orphan.earlyStart).toBe('2024-02-05');
    expect(orphan.earlyFinish).toBe('2024-02-06');
  });

  it('headlines a milestone that moves EARLIER, not only one that slips', () => {
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      // A milestone after work sits on that work's finish day (#4079), so the
      // server hands the preview M on A's finish, not the day after it.
      task('M', '2024-01-10', '2024-01-10', {
        isMilestone: true,
        name: 'Go Live',
        durationDays: 0,
      }),
    ];
    const { worstMilestone } = runCpmForwardPass(tasks, [edge('A', 'M')], 'A', '2024-01-01');

    // Pre-#3535: null — the scan seeded its best at 0 and only accepted a
    // LARGER delta, so -7 lost to "nothing moved".
    expect(worstMilestone).not.toBeNull();
    expect(worstMilestone!.name).toBe('Go Live');
    expect(worstMilestone!.deltaDays).toBe(-7);
  });

  it('still reports no milestone when nothing moved', () => {
    const tasks: CpmTask[] = [
      task('A', '2024-01-08', '2024-01-10'),
      task('M', '2024-02-01', '2024-02-01', {
        isMilestone: true,
        name: 'Go Live',
        durationDays: 0,
      }),
    ];
    // M has no predecessor in the subgraph, so the drag cannot move it.
    const { worstMilestone } = runCpmForwardPass(tasks, [], 'A', '2024-01-01');
    expect(worstMilestone).toBeNull();
  });
});

describe('runCpmForwardPass — a non-working actual never spends a working day (#3963)', () => {
  // The preview engine is the THIRD implementation of the working-day duration
  // walk, beside the Python `engine/` package and the Rust `calendar.rs`. Before
  // #3963 all three began the walk on the raw start date and all three were
  // wrong together; the conformance harness could not see it, because it
  // compares engines to each other.
  //
  // The cost of leaving this one behind is specific to a preview: it would
  // place the bar a working day earlier than the CPM run that follows it, and
  // the bar would snap back on commit — the failure this file's header exists
  // to prevent. The shared fixtures cannot cover it either (every `progress_*`
  // fixture is OUT_OF_SCOPE in `cpmEngine.conformance.test.ts` because the
  // adapter does not thread actuals), so it is asserted directly here.

  it('lays a weekend-started task forward from the following Monday', () => {
    // Sat 2026-02-07 recorded as the actual start of a 3-day task. The drag
    // lands earlier than the actual, so `applyStartFloors` raises the early
    // start back to the Saturday verbatim (ADR-0132 §2) and the duration walk
    // starts from Mon the 9th: Mon + Tue + Wed = Wed the 11th.
    const tasks: CpmTask[] = [
      task('A', '2026-02-07', '2026-02-11', {
        durationDays: 3,
        actualStart: '2026-02-07',
      }),
    ];

    const { results } = runCpmForwardPass(tasks, [], 'A', '2026-02-02');
    const a = results.find((r) => r.taskId === 'A')!;

    expect(a.earlyStart).toBe('2026-02-07');
    expect(a.earlyFinish).toBe('2026-02-11');
  });

  it('gives a weekend start the same finish as the following Monday', () => {
    // The comparison is the assertion: each date looked plausible alone, and
    // it is the Friday leg that proves the weekend legs are not off by one in
    // the other direction.
    const finishFor = (actualStart: string): string => {
      const tasks: CpmTask[] = [
        task('A', actualStart, actualStart, { durationDays: 3, actualStart }),
      ];
      const { results } = runCpmForwardPass(tasks, [], 'A', '2026-02-02');
      return results.find((r) => r.taskId === 'A')!.earlyFinish;
    };

    const fri = finishFor('2026-02-06');
    const sat = finishFor('2026-02-07');
    const sun = finishFor('2026-02-08');
    const mon = finishFor('2026-02-09');

    expect(sat).toBe(mon);
    expect(sun).toBe(mon);
    expect(fri < mon).toBe(true);
  });

  it('pushes an FS successor from the corrected finish', () => {
    // The whole point of the preview agreeing with the server: the successor
    // must land where the CPM run will put it, or the cascade snaps back too.
    const tasks: CpmTask[] = [
      task('A', '2026-02-07', '2026-02-11', {
        durationDays: 3,
        actualStart: '2026-02-07',
      }),
      task('B', '2026-02-12', '2026-02-13', { durationDays: 2 }),
    ];

    const { results } = runCpmForwardPass(tasks, [edge('A', 'B', 'FS')], 'A', '2026-02-02');
    const byId = (id: string) => results.find((r) => r.taskId === id)!;

    expect(byId('A').earlyFinish).toBe('2026-02-11'); // Wed
    expect(byId('B').earlyStart).toBe('2026-02-12'); // Thu
    expect(byId('B').earlyFinish).toBe('2026-02-13'); // Fri
  });

  it('leaves a working-day start byte-identical', () => {
    // The inert half. `nextWorkingDay` is idempotent on a working day, so the
    // change is provably a no-op for every project whose actuals fall on one —
    // which is what keeps this a bugfix rather than a semantics change.
    const tasks: CpmTask[] = [
      task('A', '2026-02-03', '2026-02-05', {
        durationDays: 3,
        actualStart: '2026-02-03',
      }),
    ];

    const { results } = runCpmForwardPass(tasks, [], 'A', '2026-02-02');
    const a = results.find((r) => r.taskId === 'A')!;

    expect(a.earlyStart).toBe('2026-02-03'); // Tue
    expect(a.earlyFinish).toBe('2026-02-05'); // Tue + Wed + Thu
  });
});

describe('runCpmForwardPass — zero-duration milestones are instants (#4079)', () => {
  const milestone = (id: string, day: string): CpmTask =>
    task(id, day, day, { isMilestone: true, durationDays: 0, name: id });

  it("places a milestone on its predecessor's finish day and delays nothing", () => {
    // A (Mon 2026-01-05, 5d) -> M -> B (5d): M on Fri 01-09, B from Mon 01-12,
    // exactly where A -> B alone would put B.
    const tasks: CpmTask[] = [
      task('A', '2026-01-05', '2026-01-09'),
      milestone('M', '2026-01-09'),
      task('B', '2026-01-12', '2026-01-16'),
    ];
    const { results } = runCpmForwardPass(
      tasks,
      [edge('A', 'M'), edge('M', 'B')],
      'A',
      '2026-01-12',
    );
    const byId = new Map(results.map((r) => [r.taskId, r]));
    expect(byId.get('M')!.earlyStart).toBe('2026-01-16');
    expect(byId.get('M')!.earlyFinish).toBe('2026-01-16');
    expect(byId.get('B')!.earlyStart).toBe('2026-01-19');
    expect(byId.get('B')!.earlyFinish).toBe('2026-01-23');
  });

  it('does not move the successor of a project-start milestone', () => {
    // M0 has no predecessor, so it sits at the START of its day: a successor
    // starts that same day, not the next one.
    const tasks: CpmTask[] = [milestone('M0', '2026-01-05'), task('A', '2026-01-05', '2026-01-09')];
    const { results } = runCpmForwardPass(tasks, [edge('M0', 'A')], 'M0', '2026-01-05');
    const a = results.find((r) => r.taskId === 'A')!;
    expect(a.earlyStart).toBe('2026-01-05');
    expect(a.earlyFinish).toBe('2026-01-09');
  });

  it('composes lags through a milestone like a direct link', () => {
    // A -FS(+1)-> M -FS(+1)-> B schedules B where A -FS(+2)-> B would: the
    // milestone is a raw instant and is never rounded to a working day.
    const base = [task('A', '2026-01-05', '2026-01-09'), task('B', '2026-01-13', '2026-01-15')];
    const direct = runCpmForwardPass(base, [edge('A', 'B', 'FS', 2)], 'A', '2026-01-05');
    const viaM = runCpmForwardPass(
      [...base, milestone('M', '2026-01-09')],
      [edge('A', 'M', 'FS', 1), edge('M', 'B', 'FS', 1)],
      'A',
      '2026-01-05',
    );
    const b = (r: typeof direct) => r.results.find((x) => x.taskId === 'B')!;
    expect(b(viaM).earlyStart).toBe(b(direct).earlyStart);
    expect(b(viaM).earlyFinish).toBe(b(direct).earlyFinish);
  });

  it('lands a lagged FF into a milestone where FS lands it (#4272)', () => {
    // A (Mon 01-05..Fri 01-09) -FF+1-> M -FS-> C: Saturday midnight + 1 day is
    // Sunday midnight, the start of Monday, so C starts Monday 01-12 — exactly as
    // with FS+1. Snapping the lagged date as if M had a finish day started C Tuesday.
    const tasks: CpmTask[] = [
      task('A', '2026-01-05', '2026-01-09'),
      milestone('M', '2026-01-12'),
      task('C', '2026-01-12', '2026-01-12'),
    ];
    const run = (type: CpmEdge['type']) =>
      runCpmForwardPass(tasks, [edge('A', 'M', type, 1), edge('M', 'C')], 'A', '2026-01-05');
    const c = (r: ReturnType<typeof run>) => r.results.find((x) => x.taskId === 'C')!;
    expect(c(run('FF')).earlyStart).toBe('2026-01-12');
    expect(c(run('FF'))).toEqual(c(run('FS')));
  });

  it('proposes the raw start instant plus the lag for SF into a milestone (#4272, #4333)', () => {
    // S starts Mon 01-12. A positive SF lag counts from that start instant itself
    // (#4333): +1 day is Tuesday midnight, the end of Monday, so C starts Tuesday.
    // Counting it from the close of Fri 01-09 put M at Sunday midnight and let the
    // weekend absorb the lag.
    const tasks: CpmTask[] = [
      task('S', '2026-01-12', '2026-01-13'),
      milestone('M', '2026-01-12'),
      task('C', '2026-01-12', '2026-01-12'),
    ];
    const { results, worstMilestone } = runCpmForwardPass(
      tasks,
      [edge('S', 'M', 'SF', 1), edge('M', 'C')],
      'S',
      '2026-01-12',
    );
    const m = results.find((r) => r.taskId === 'M')!;
    expect(m.earlyStart).toBe('2026-01-12');
    expect(m.milestoneAtDayEnd).toBe(true);
    if (worstMilestone) expect(worstMilestone.milestoneAtDayEnd).toBe(true);
    expect(results.find((r) => r.taskId === 'C')!.earlyStart).toBe('2026-01-13');
  });

  it('does not let a weekend absorb a positive SF lag from a Monday start (#4333)', () => {
    // A is dragged to Mon 01-12. A positive SF lag counts from the day A's start
    // instant closes (Sun 01-11), so +2 finishes B on Tue 01-13, as MS Project does.
    // Pre-snapping the anchor to Fri 01-09 put the lag on Sunday and snapped it
    // forward to Monday. Zero lag still finishes B the working day before A starts.
    const tasks: CpmTask[] = [
      task('A', '2026-01-05', '2026-01-05'),
      task('B', '2026-01-05', '2026-01-05'),
    ];
    const finishB = (lag: number) =>
      runCpmForwardPass(tasks, [edge('A', 'B', 'SF', lag)], 'A', '2026-01-12').results.find(
        (r) => r.taskId === 'B',
      )!.earlyFinish;
    expect(finishB(0)).toBe('2026-01-09');
    expect(finishB(1)).toBe('2026-01-12');
    expect(finishB(2)).toBe('2026-01-13');
    expect(finishB(3)).toBe('2026-01-14');
  });

  it('counts a positive SF lag out of a start-of-day milestone from its instant (#4333)', () => {
    // M is dropped on Mon 01-12, the project start, which holds it there and
    // links from the instant itself (#5461: an SNET-held milestone links from the
    // close of Friday instead — see the #5461 block). M -SF+2-> T finishes T on
    // Tue 01-13; anchoring on the close of Friday let the weekend absorb the lag.
    const tasks: CpmTask[] = [milestone('M', '2026-01-05'), task('T', '2026-01-05', '2026-01-05')];
    const { results } = runCpmForwardPass(
      tasks,
      [edge('M', 'T', 'SF', 2)],
      'M',
      '2026-01-12',
      undefined,
      undefined,
      '2026-01-12',
    );
    expect(results.find((r) => r.taskId === 'T')!.earlyFinish).toBe('2026-01-13');
  });

  it("anchors an FF out of a start-of-day milestone on that milestone's instant (#4273)", () => {
    // M0 is dropped on Mon 01-05 (the start of that day). M0 -FF-> M1 puts M1 on
    // the same instant, so the +1 lag after it starts T on Tuesday; anchoring the
    // FF link on the close of Friday let the weekend absorb the lag.
    const tasks: CpmTask[] = [
      milestone('M0', '2026-01-05'),
      milestone('M1', '2026-01-05'),
      task('T', '2026-01-06', '2026-01-06'),
    ];
    const { results } = runCpmForwardPass(
      tasks,
      [edge('M0', 'M1', 'FF'), edge('M1', 'T', 'FS', 1)],
      'M0',
      '2026-01-05',
      undefined,
      undefined,
      // Held by the project start, so M0 links from its instant (#5461).
      '2026-01-05',
    );
    expect(results.find((r) => r.taskId === 'T')!.earlyStart).toBe('2026-01-06');
  });

  it('counts an FF lag out of a start-of-day milestone from its instant, monotone in the lag (#4273)', () => {
    // M is dropped on Mon 01-12, the start of that day. A positive FF lag counts
    // from the day M's instant closes (Sunday): +2 finishes W on Tuesday, where
    // counting from the close of Friday let the weekend absorb it (Monday). A
    // lead counts back from the zero-lag finish (Friday): -1 finishes W on
    // Thursday. Counted from Sunday instead it named Saturday and snapped
    // forward to Monday — later than no lead at all.
    const finishFor = (lag: number): string => {
      const { results } = runCpmForwardPass(
        [milestone('M', '2026-01-12'), task('W', '2026-01-12', '2026-01-12')],
        [edge('M', 'W', 'FF', lag)],
        'M',
        '2026-01-12',
        undefined,
        undefined,
        // Held by the project start, so M links from its instant (#5461).
        '2026-01-12',
      );
      return results.find((r) => r.taskId === 'W')!.earlyFinish;
    };
    expect(finishFor(2)).toBe('2026-01-13');
    expect(finishFor(1)).toBe('2026-01-12');
    expect(finishFor(0)).toBe('2026-01-09');
    expect(finishFor(-1)).toBe('2026-01-08');
    expect(finishFor(-2)).toBe('2026-01-07');
  });

  it('treats SS out of a milestone like FS — its start and finish are one point', () => {
    const tasks: CpmTask[] = [
      task('A', '2026-01-05', '2026-01-09'),
      milestone('M', '2026-01-09'),
      task('B', '2026-01-12', '2026-01-13'),
    ];
    const { results } = runCpmForwardPass(
      tasks,
      [edge('A', 'M'), edge('M', 'B', 'SS')],
      'A',
      '2026-01-05',
    );
    expect(results.find((r) => r.taskId === 'B')!.earlyStart).toBe('2026-01-12');
  });

  it('reports which edge of its day each previewed milestone sits on', () => {
    // M follows A: the end of its day. A dropped milestone is held by its new
    // SNET: the start of it. The preview draws each where the commit will.
    const tasks: CpmTask[] = [task('A', '2026-01-05', '2026-01-09'), milestone('M', '2026-01-09')];
    const followed = runCpmForwardPass(tasks, [edge('A', 'M')], 'A', '2026-01-12');
    expect(followed.results.find((r) => r.taskId === 'M')!.milestoneAtDayEnd).toBe(true);
    const dropped = runCpmForwardPass([milestone('M', '2026-01-09')], [], 'M', '2026-01-14');
    const m = dropped.results.find((r) => r.taskId === 'M')!;
    expect(m.earlyStart).toBe('2026-01-14');
    expect(m.milestoneAtDayEnd).toBe(false);
    expect(followed.results.find((r) => r.taskId === 'A')!.milestoneAtDayEnd).toBe(false);
  });

  it('leaves an end-of-day milestone in place when it is dragged onto its own day', () => {
    // `dragDropStartIso` reports an end-of-day milestone released in place as
    // its own start. The preview must not re-place it at the START of that day
    // (a backward jump the commit never makes), and its successor stays put.
    const tasks: CpmTask[] = [
      { ...milestone('M', '2026-01-09'), milestoneAtDayEnd: true },
      task('B', '2026-01-12', '2026-01-12'),
    ];
    const { results } = runCpmForwardPass(tasks, [edge('M', 'B')], 'M', '2026-01-09');
    const m = results.find((r) => r.taskId === 'M')!;
    expect(m.earlyStart).toBe('2026-01-09');
    expect(m.milestoneAtDayEnd).toBe(true);
    expect(results.find((r) => r.taskId === 'B')!.earlyStart).toBe('2026-01-12');
  });

  it('shows a lag landing after a weekend at the next working start, whichever link wins (#4173)', () => {
    // A (Mon-Wed) -SS+6-> M lands on Sunday midnight; B (Mon-Thu) -FS+3-> M on
    // Monday midnight — the same working-time position. The FS link wins on the
    // later midnight, and reading it at the end of the working day before put M
    // on FRIDAY: a longer B moved M a working day earlier. It is Monday's start.
    const tasks: CpmTask[] = [
      task('A', '2026-01-05', '2026-01-07', { durationDays: 3 }),
      task('B', '2026-01-05', '2026-01-08', { durationDays: 4 }),
      milestone('M', '2026-01-12'),
    ];
    const edges = [edge('A', 'M', 'SS', 6), edge('B', 'M', 'FS', 3)];
    const { results } = runCpmForwardPass(tasks, edges, 'B', '2026-01-05');
    const m = results.find((r) => r.taskId === 'M')!;
    expect(m.earlyStart).toBe('2026-01-12');
    expect(m.milestoneAtDayEnd).toBe(false);
    // A lag ending ON a working day keeps the end-of-day reading: FS+1 from a
    // Thursday finish is the end of Friday.
    const onFriday = runCpmForwardPass(
      [tasks[1], milestone('M', '2026-01-09')],
      [edge('B', 'M', 'FS', 1)],
      'B',
      '2026-01-05',
    ).results.find((r) => r.taskId === 'M')!;
    expect(onFriday.earlyStart).toBe('2026-01-09');
    expect(onFriday.milestoneAtDayEnd).toBe(true);
  });

  it("reads a milestone's instant from the server flag, not from its subgraph links", () => {
    // M follows work OUTSIDE the subgraph (end of Fri 01-09, per the server), so
    // its successor B may not start before Mon 01-12. Without the flag the
    // engine would read M as floor-held — the start of Friday — and pull B onto
    // Friday, a date the commit would never produce.
    const tasks: CpmTask[] = [
      task('A', '2026-01-05', '2026-01-05'),
      { ...milestone('M', '2026-01-09'), milestoneAtDayEnd: true },
      task('B', '2026-01-12', '2026-01-12'),
    ];
    const edges = [edge('A', 'B'), edge('M', 'B')];
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2026-01-05');
    expect(results.find((r) => r.taskId === 'B')!.earlyStart).toBe('2026-01-12');
    expect(results.find((r) => r.taskId === 'M')!.milestoneAtDayEnd).toBe(true);
    const unflagged = runCpmForwardPass(
      [tasks[0], milestone('M', '2026-01-09'), tasks[2]],
      edges,
      'A',
      '2026-01-05',
    );
    expect(unflagged.results.find((r) => r.taskId === 'B')!.earlyStart).toBe('2026-01-09');
  });

  it("only inherits a milestone predecessor's reading across a zero-lag link (#4206)", () => {
    // A -SS-> M1 gives M1 a start-of-day reading (SS's fresh-reading fallback).
    // M1 -FS+3-> M2 lands on a working-day midnight, ambiguous between the two
    // readings. At zero lag M2 must inherit M1's own reading (same midnight,
    // #4079); at a nonzero lag the connecting edge proposes a different
    // midnight than M1's own, so M2 must seed fresh instead (mirrors the
    // Python #4205 / Rust #4206 fix).
    const a = task('A', '2026-01-05', '2026-01-07', { durationDays: 3 });
    const m1 = milestone('M1', '2026-01-05');
    const lagged = runCpmForwardPass(
      [a, m1, milestone('M2', '2026-01-05')],
      [edge('A', 'M1', 'SS'), edge('M1', 'M2', 'FS', 3)],
      'A',
      '2026-01-05',
    );
    const m1Result = lagged.results.find((r) => r.taskId === 'M1')!;
    expect(m1Result.milestoneAtDayEnd).toBe(false); // start-of-day
    const m2Lagged = lagged.results.find((r) => r.taskId === 'M2')!;
    expect(m2Lagged.earlyStart).toBe('2026-01-07');
    expect(m2Lagged.milestoneAtDayEnd).toBe(true); // seeded fresh, not inherited

    const zeroLag = runCpmForwardPass(
      [a, m1, milestone('M2', '2026-01-05')],
      [edge('A', 'M1', 'SS'), edge('M1', 'M2', 'FS', 0)],
      'A',
      '2026-01-05',
    );
    const m2ZeroLag = zeroLag.results.find((r) => r.taskId === 'M2')!;
    expect(m2ZeroLag.milestoneAtDayEnd).toBe(false); // inherited M1's own reading
  });
});

// ---------------------------------------------------------------------------
// Resize preview (issue #4237) — a resize holds the task's start fixed and
// changes only its working-day duration, unlike a drag which moves the whole
// bar. Everything downstream of the new finish must cascade the same way it
// does for a reschedule.
// ---------------------------------------------------------------------------
describe('runCpmResizeForwardPass', () => {
  it('changes only the resized task finish, keeping its start fixed', () => {
    const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10')]; // 5 working days
    const { results } = runCpmResizeForwardPass(tasks, [], 'A', 8);

    const a = results.find((r) => r.taskId === 'A')!;
    expect(a.earlyStart).toBe('2025-01-06'); // unchanged — a resize never moves the start
    expect(a.earlyFinish).toBe('2025-01-15'); // 8 working days from Jan 6 (Mon)
  });

  it('cascades a duration INCREASE to a downstream FS dependency', () => {
    // A (5d, Jan 6–10) —FS→ B (3d, originally Jan 11–13).
    // Resizing A to 8 working days pushes its finish to Jan 15 (Wed), so B's
    // FS anchor (the day after) moves to Jan 16 (Thu) and B's own 3-day span
    // walks the following weekend to land on Jan 20 (Mon).
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10'),
      task('B', '2025-01-11', '2025-01-13'),
    ];
    const edges: CpmEdge[] = [edge('A', 'B', 'FS')];

    const { results } = runCpmResizeForwardPass(tasks, edges, 'A', 8);
    const a = results.find((r) => r.taskId === 'A')!;
    const b = results.find((r) => r.taskId === 'B')!;

    expect(a.earlyFinish).toBe('2025-01-15');
    expect(b.earlyStart).toBe('2025-01-16');
    expect(b.earlyFinish).toBe('2025-01-20');
  });

  it('cascades a duration DECREASE (pull-in) the same as a reschedule pull-in does', () => {
    // A (5d) —FS→ B. Shrinking A to 2 working days pulls B's anchor in too,
    // mirroring issue #3535's bidirectional relaxation for a reschedule.
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10'),
      task('B', '2025-01-11', '2025-01-13'),
    ];
    const edges: CpmEdge[] = [edge('A', 'B', 'FS')];

    const { results } = runCpmResizeForwardPass(tasks, edges, 'A', 2);
    const a = results.find((r) => r.taskId === 'A')!;
    const b = results.find((r) => r.taskId === 'B')!;

    expect(a.earlyFinish).toBe('2025-01-07'); // 2 working days from Jan 6
    expect(b.earlyStart).toBe('2025-01-08');
    expect(b.earlyFinish).toBe('2025-01-10');
  });

  it('flags a resized task as critical when its new finish reaches lateFinish', () => {
    const tasks: CpmTask[] = [task('A', '2025-01-06', '2025-01-10', { lateFinish: '2025-01-15' })];
    const { results } = runCpmResizeForwardPass(tasks, [], 'A', 8);
    expect(results.find((r) => r.taskId === 'A')!.isCritical).toBe(true);
  });

  it('does not resize a pinned (completed + actuals) task — actuals are never renegotiated', () => {
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10', {
        isComplete: true,
        actualStart: '2025-01-06',
        actualFinish: '2025-01-10',
      }),
    ];
    const { results } = runCpmResizeForwardPass(tasks, [], 'A', 8);
    expect(results.find((r) => r.taskId === 'A')!.earlyFinish).toBe('2025-01-10');
  });

  it.each([
    { statusDate: '2025-01-20', finish: '2025-01-15' },
    { statusDate: '2025-01-13', finish: '2025-01-13' },
  ])(
    'derives the unrecorded finish of done work from its new duration, by the data date $statusDate',
    ({ statusDate, finish }) => {
      const tasks: CpmTask[] = [
        task('A', '2025-01-06', '2025-01-10', { isComplete: true, actualStart: '2025-01-06' }),
      ];
      const { results } = runCpmResizeForwardPass(
        tasks,
        [],
        'A',
        8,
        undefined,
        statusDate,
        '2025-01-01',
      );
      expect(results[0]).toMatchObject({ earlyStart: '2025-01-06', earlyFinish: finish });
    },
  );

  it('paints done work from a drop inside its recorded span, and keeps its finish', () => {
    const tasks: CpmTask[] = [
      task('A', '2025-01-06', '2025-01-10', {
        isComplete: true,
        actualStart: '2025-01-06',
        actualFinish: '2025-01-10',
      }),
    ];
    const { results } = runCpmForwardPass(tasks, [], 'A', '2025-01-08');
    expect(results[0]).toMatchObject({ earlyStart: '2025-01-08', earlyFinish: '2025-01-10' });
  });

  it.each([0, -3])(
    'floors a resize to duration %d at an empty span: finish never precedes start, and the successor does not run backward (#4317)',
    (newDuration) => {
      // applyResize clamps effectiveDuration with Math.max(0, ...); the UI guard in
      // useDragCpm is the only other floor, so a keyboard-resize entry point that
      // bypasses it must still get a sane preview.
      const tasks: CpmTask[] = [
        task('A', '2025-01-06', '2025-01-10'),
        task('B', '2025-01-11', '2025-01-13'),
      ];
      const { results } = runCpmResizeForwardPass(tasks, [edge('A', 'B', 'FS')], 'A', newDuration);
      const a = results.find((r) => r.taskId === 'A')!;
      const b = results.find((r) => r.taskId === 'B')!;
      expect(a.earlyStart).toBe('2025-01-06');
      expect(a.earlyFinish >= a.earlyStart).toBe(true);
      expect(b.earlyStart >= a.earlyFinish).toBe(true);
      expect(b.earlyFinish >= b.earlyStart).toBe(true);
    },
  );

  it('does not resize a milestone (zero duration) even if a stray message asks it to', () => {
    const tasks: CpmTask[] = [
      task('A', '2025-01-10', '2025-01-10', { isMilestone: true, durationDays: 0 }),
    ];
    const { results } = runCpmResizeForwardPass(tasks, [], 'A', 5);
    expect(results.find((r) => r.taskId === 'A')!.earlyFinish).toBe('2025-01-10');
  });
});

describe('project calendar in the preview (#4170)', () => {
  // The case the issue names: a holiday inside the dragged span. A (5d) → FS →
  // B (3d), dragged to Mon 2025-01-13, with Wed 01-15 off and Mon 01-20 off
  // (an MLK-style long weekend).
  const holidays = {
    working_days: 0b0011111,
    exceptions: [
      { start: '2025-01-15', end: '2025-01-15' },
      { start: '2025-01-20', end: '2025-01-20' },
    ],
  };
  const tasks: CpmTask[] = [
    task('A', '2025-01-06', '2025-01-10'),
    task('B', '2025-01-13', '2025-01-15'),
  ];
  const edges: CpmEdge[] = [edge('A', 'B', 'FS')];

  it('steps the drag cascade through holidays the way the server will', () => {
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-13', null, holidays);
    const byId = new Map(results.map((r) => [r.taskId, r]));
    // A works 13, 14, 16, 17, 21; B starts Wed 01-22 and finishes Fri 01-24.
    expect(byId.get('A')?.earlyFinish).toBe('2025-01-21');
    expect(byId.get('B')?.earlyStart).toBe('2025-01-22');
    expect(byId.get('B')?.earlyFinish).toBe('2025-01-24');
  });

  it('still steps a fixed Mon–Fri week when no calendar is supplied', () => {
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-13');
    expect(results.find((r) => r.taskId === 'B')?.earlyFinish).toBe('2025-01-22');
  });

  it('snaps a drop onto a holiday to the next working day', () => {
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-15', null, holidays);
    expect(results.find((r) => r.taskId === 'A')?.earlyStart).toBe('2025-01-16');
  });

  it('uses a non-Mon–Fri mask for both the drag and the resize gesture', () => {
    // Mon–Sat: A (5d) dragged to Mon 01-13 finishes Fri 01-17; B (3d) follows on
    // Sat 01-18 — not Mon 01-20 — and finishes Tue 01-21.
    const sixDay = { working_days: 0b0111111, exceptions: [] };
    const drag = runCpmForwardPass(tasks, edges, 'A', '2025-01-13', null, sixDay);
    expect(drag.results.find((r) => r.taskId === 'A')?.earlyFinish).toBe('2025-01-17');
    expect(drag.results.find((r) => r.taskId === 'B')?.earlyStart).toBe('2025-01-18');
    expect(drag.results.find((r) => r.taskId === 'B')?.earlyFinish).toBe('2025-01-21');

    // Resizing A (starts Mon 01-06) to 6 days lands on Sat 01-11, not Mon 01-13.
    const resize = runCpmResizeForwardPass(tasks, edges, 'A', 6, sixDay);
    expect(resize.results.find((r) => r.taskId === 'A')?.earlyFinish).toBe('2025-01-11');
  });

  it('does not leak one pass’s calendar into the next', () => {
    runCpmForwardPass(tasks, edges, 'A', '2025-01-13', null, holidays);
    const { results } = runCpmForwardPass(tasks, edges, 'A', '2025-01-13');
    expect(results.find((r) => r.taskId === 'A')?.earlyFinish).toBe('2025-01-17');
  });
});

describe('prepared forward pass (#2857)', () => {
  const t = (id: string, s: string, f: string, extra: Partial<CpmTask> = {}): CpmTask => ({
    id,
    earlyStart: s,
    earlyFinish: f,
    lateFinish: f,
    durationDays: 3,
    isMilestone: false,
    name: id,
    ...extra,
  });
  const tasks = [
    t('A', '2025-01-06', '2025-01-08'),
    t('B', '2025-01-09', '2025-01-13'),
    t('M', '2025-01-14', '2025-01-14', { isMilestone: true, durationDays: 0 }),
  ];
  const edges: CpmEdge[] = [
    { sourceId: 'A', targetId: 'B', type: 'FS', lag: 0 },
    { sourceId: 'B', targetId: 'M', type: 'FS', lag: 0 },
  ];

  it('N prepared runs are identical to N one-shot runs, and do not mutate the template', () => {
    const prepared = prepareCpmForwardPass(tasks, edges, null);
    for (const iso of ['2025-01-13', '2025-01-08', '2025-01-20', '2025-01-06']) {
      expect(runCpmForwardPassPrepared(prepared, 'A', iso, null, null)).toEqual(
        runCpmForwardPass(tasks, edges, 'A', iso, null, null),
      );
    }
  });

  it('prepared resize matches the one-shot resize', () => {
    const prepared = prepareCpmForwardPass(tasks, edges, null);
    for (const d of [1, 6, 2]) {
      expect(runCpmResizeForwardPassPrepared(prepared, 'A', d, null)).toEqual(
        runCpmResizeForwardPass(tasks, edges, 'A', d, null),
      );
    }
  });
});
