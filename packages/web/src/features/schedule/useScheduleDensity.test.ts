import { describe, expect, it, vi } from 'vitest';
import type { Task, TaskLink } from '@/types';
import { buildScaleDataFromPxPerDay } from './engine';
import { renderHook } from '@testing-library/react';
import type { GanttEngine } from './engine';
import {
  densityAnnouncement,
  densityDisclosure,
  densityPhrase,
  useScheduleDensity,
} from './useScheduleDensity';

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

describe('densityAnnouncement', () => {
  it('keeps its words while only the count moves, and is empty when nothing is left out', () => {
    const one = densityAnnouncement({ hiddenLinks: 1, labelsOff: false });
    expect(one).toMatch(/only critical links/);
    expect(densityAnnouncement({ hiddenLinks: 90, labelsOff: false })).toBe(one);
    expect(densityAnnouncement({ hiddenLinks: 90, labelsOff: true })).toBe(
      `${one} Bar labels are off.`,
    );
    expect(densityAnnouncement(null)).toBe('');
  });
});

describe('useScheduleDensity', () => {
  it("counts the outline's selection as well as the chart's, and hands it to the engine", () => {
    const setOutlineSelection = vi.fn();
    const engine = {
      selectedTaskIds: new Set<string>(),
      on: () => () => {},
      setOutlineSelection,
    } as unknown as GanttEngine;
    const scaleData = scales(12);
    const { result, rerender } = renderHook(
      (rowId: string | null) =>
        useScheduleDensity({
          enabled: true,
          engine,
          tasks: TASKS,
          links: LINKS,
          scales: scaleData,
          showAll: false,
          chart: base.chart,
          outline: { rowId, selectedIds: null },
        }),
      { initialProps: null as string | null },
    );
    expect(result.current?.hiddenLinks).toBe(2);
    rerender('d');
    expect(result.current).toBeNull();
    expect(setOutlineSelection).toHaveBeenLastCalledWith(new Set(['d']));
  });
});
