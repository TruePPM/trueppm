import { describe, expect, it } from 'vitest';
import type { TaskLink } from '@/types';
import { GANTT_LAYERS, resolveDensity, selectionChainLinkIds } from './ganttLayers';

const at = (rows: number, pxPerDay: number, showAll = false) =>
  resolveDensity({ rows, pxPerDay, showAll });

describe('GANTT_LAYERS', () => {
  it('names L0 to L13 once each, in paint order, back canvas first', () => {
    expect(GANTT_LAYERS.map((l) => l.id)).toEqual(Array.from({ length: 14 }, (_, i) => `L${i}`));
    const order = ['background', 'bars', 'interaction', 'dom'];
    const surfaces = GANTT_LAYERS.map((l) => order.indexOf(l.surface));
    expect(surfaces).toEqual([...surfaces].sort((a, b) => a - b));
  });
});

describe('resolveDensity', () => {
  it('thins links above 150 rows, not at 150', () => {
    expect(at(150, 40).linksReduced).toBe(false);
    expect(at(151, 40).linksReduced).toBe(true);
  });

  it('thins links below 40 px per day, not at 40', () => {
    expect(at(10, 40).linksReduced).toBe(false);
    expect(at(10, 39.9).linksReduced).toBe(true);
  });

  it('treats the Day tier read back from px per ms as 40', () => {
    expect(at(10, (40 / 86_400_000) * 86_400_000 - 1e-9).linksReduced).toBe(false);
  });

  it('drops labels above 400 rows, not at 400, at any zoom', () => {
    expect(at(400, 3).labelsOff).toBe(false);
    expect(at(401, 40).labelsOff).toBe(true);
  });

  it('draws everything when the reader asked for it', () => {
    expect(at(5000, 1, true)).toEqual({ linksReduced: false, labelsOff: false });
  });
});

describe('selectionChainLinkIds', () => {
  const link = (sourceId: string, targetId: string): TaskLink => ({
    id: `${sourceId}>${targetId}`,
    sourceId,
    targetId,
    type: 'FS',
    lag: 0,
    isCritical: false,
  });
  // a > b > c > SEL > d > e, and a cycle-free side link x > y.
  const links = ['a b', 'b c', 'c SEL', 'SEL d', 'd e', 'x y'].map((p) => {
    const [s, t] = p.split(' ');
    return link(s, t);
  });

  it('reaches two links up and one down', () => {
    expect([...selectionChainLinkIds(links, new Set(['SEL']))].sort()).toEqual([
      'SEL>d',
      'b>c',
      'c>SEL',
    ]);
  });

  it('is empty with nothing selected', () => {
    expect(selectionChainLinkIds(links, new Set()).size).toBe(0);
  });
});
