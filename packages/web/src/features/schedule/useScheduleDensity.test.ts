import { describe, expect, it } from 'vitest';
import type { Task, TaskLink } from '@/types';
import { buildScaleDataFromPxPerDay } from './engine';
import { densityDisclosure, densityPhrase } from './useScheduleDensity';

const task = (id: string, over: Partial<Task> = {}): Task =>
  ({
    id,
    start: '2026-04-06',
    finish: '2026-04-10',
    plannedStart: '2026-04-06',
    isCritical: false,
    isSummary: false,
    ...over,
  }) as Task;
const link = (sourceId: string, targetId: string): TaskLink => ({
  id: `${sourceId}>${targetId}`,
  sourceId,
  targetId,
  type: 'FS',
  lag: 0,
  isCritical: false,
});

const TASKS = [
  task('a', { isCritical: true }),
  task('b', { isCritical: true }),
  task('c'),
  task('d'),
  task('undated', { start: '', finish: '' }),
];
const LINKS = [
  link('a', 'b'), // critical: always drawn
  link('b', 'c'),
  link('c', 'd'),
  link('c', 'undated'), // no bar to attach to: not a density matter
  link('c', 'folded'), // the far end is not listed
];
const scales = (px: number) => buildScaleDataFromPxPerDay(px, '2026-04-01', '2026-04-30');
const base = {
  tasks: TASKS,
  links: LINKS,
  selected: new Set<string>(),
  showAll: false,
  chart: { taskNamePlacement: 'hidden' as const, showProgressPills: true },
};

describe('densityDisclosure', () => {
  it('counts only the links density leaves out', () => {
    expect(densityDisclosure({ ...base, scales: scales(12) })).toEqual({
      hiddenLinks: 2,
      labelsOff: false,
    });
  });

  it("does not count the selected item's chain", () => {
    expect(densityDisclosure({ ...base, scales: scales(12), selected: new Set(['d']) })).toBeNull();
  });

  it('says nothing at Day zoom, with the override on, or before the chart has a scale', () => {
    expect(densityDisclosure({ ...base, scales: scales(40) })).toBeNull();
    expect(densityDisclosure({ ...base, scales: scales(12), showAll: true })).toBeNull();
    expect(densityDisclosure({ ...base, scales: null })).toBeNull();
  });

  it('reports dropped labels only when the reader has labels on', () => {
    const many = Array.from({ length: 401 }, (_, i) => task(`t${i}`));
    const input = { ...base, tasks: many, links: [], scales: scales(40) };
    expect(densityDisclosure(input)).toEqual({ hiddenLinks: 0, labelsOff: true });
    expect(
      densityDisclosure({
        ...input,
        chart: { taskNamePlacement: 'hidden', showProgressPills: false },
      }),
    ).toBeNull();
  });
});

describe('densityPhrase', () => {
  it('names what is missing', () => {
    expect(densityPhrase(null)).toBe('');
    expect(densityPhrase({ hiddenLinks: 1, labelsOff: false })).toBe('1 link not drawn');
    expect(densityPhrase({ hiddenLinks: 4812, labelsOff: true })).toBe(
      '4,812 links not drawn · Bar labels off',
    );
  });
});
