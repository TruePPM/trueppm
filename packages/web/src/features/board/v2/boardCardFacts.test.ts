import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import { EMPTY_CARD_CONTEXT, cardFacts, type BoardCardContext } from './boardCardFacts';

const NOW = new Date('2026-04-10T12:00:00Z');
const card = (over: Partial<Task>) =>
  ({
    id: 'a',
    name: 'A',
    status: 'IN_PROGRESS',
    start: '2026-04-06',
    finish: '2026-04-20',
    plannedStart: '2026-04-06',
    progress: 0,
    isCritical: false,
    assignees: [],
    ...over,
  }) as Task;
const read = (over: Partial<Task>, ctx: Partial<BoardCardContext> = {}) =>
  Object.fromEntries(
    cardFacts(card(over), { ...EMPTY_CARD_CONTEXT, ...ctx }, NOW).map((f) => [
      f.key,
      f.watch ? `! ${f.text}` : f.text,
    ]),
  );

describe('cardFacts', () => {
  it('a plain unscheduled card says only its ID', () => {
    expect(read({ plannedStart: null, qualifiedId: 'POL-212' })).toEqual({ id: 'POL-212' });
  });

  it('states points in the project scale, priority and tech debt', () => {
    const over = { storyPoints: 3, priorityRank: 2, taskType: 'tech_debt' as const };
    expect(read(over)).toMatchObject({ points: '3 pts', priority: 'Priority #2' });
    expect(read(over)).toHaveProperty('debt', 'Tech debt');
    expect(read(over, { estimationScale: 'tshirt' })).toHaveProperty('points', 'M');
  });

  it('states the due date, and an overdue one as something to watch', () => {
    expect(read({}).due).toMatch(/^Due /);
    expect(read({ finish: '2026-04-08' }).due).toMatch(/^! Overdue, was due /);
  });

  it('gives no date or float to a card nobody has scheduled', () => {
    const facts = read({ plannedStart: null, totalFloat: 12 });
    expect(facts).not.toHaveProperty('due');
    expect(facts).not.toHaveProperty('float');
  });

  it('states float with its unit, but not what the near-critical chip already says', () => {
    expect(read({ totalFloat: 12 }).float).toBe('12 wd float');
    expect(read({ totalFloat: 5 })).not.toHaveProperty('float');
    expect(read({ totalFloat: 0, isCritical: true })).not.toHaveProperty('float');
    expect(read({ totalFloat: -3, isCritical: true }).float).toBe('! 3 wd behind its deadline');
  });

  it('states movement against the baseline, and nothing when there is none', () => {
    expect(read({ baselineFinishVarianceDays: 3 }).baseline).toBe('! 3 cal d later than baseline');
    expect(read({ baselineFinishVarianceDays: -1 }).baseline).toBe('1 cal d earlier than baseline');
    expect(read({ baselineFinishVarianceDays: 0 })).not.toHaveProperty('baseline');
  });

  it('mentions time in the column only past the limit or when stalled', () => {
    const at = (dwellDays: number, isStalled = false) =>
      read(
        { statusEnteredAt: '2026-04-01T00:00:00Z', dwellDays, isStalled },
        { ageLimitDays: { IN_PROGRESS: 10 } },
      ).aging;
    expect(at(10)).toBeUndefined();
    expect(at(12)).toBe('! 12d in this column, limit 10d');
    expect(at(5, true)).toBe('! 5d in this column, stalled');
  });

  it('counts dependencies and risks in words', () => {
    expect(
      read({ predecessorCount: 1, linkedRisksCount: 2, linkedRisksMaxSeverity: 20 }),
    ).toMatchObject({ deps: '1 dependency', risks: '! 2 risks, high' });
    expect(read({ linkedRisksCount: 1, linkedRisksMaxSeverity: 4 }).risks).toBe('1 risk, low');
  });

  it('shows readiness only when the board says it distinguishes cards', () => {
    expect(read({ readiness: 'ready' })).not.toHaveProperty('readiness');
    expect(read({ readiness: 'ready' }, { showReadiness: true }).readiness).toBe('Ready');
  });

  it('shows SPI only when asked, with the band in words', () => {
    const over = { spi: 0.82, spiBand: 'behind' as const };
    expect(read(over)).not.toHaveProperty('spi');
    expect(read(over, { showSpi: true }).spi).toBe('! SPI 0.82, behind schedule');
  });

  it('a done card keeps what it is and drops what was left to do', () => {
    const facts = read({
      status: 'COMPLETE',
      progress: 100,
      finish: '2026-04-01',
      storyPoints: 5,
      baselineFinishVarianceDays: 4,
      predecessorCount: 2,
    });
    expect(facts).toEqual({ points: '5 pts' });
  });
});
