import { describe, expect, it } from 'vitest';
import type { BoardColumnDef } from '@/hooks/useBoardConfig';
import type { Task, TaskStatus } from '@/types';
import { boardLanes, laneHeads } from './boardLanes';

const col = (status: TaskStatus, label: string, lanes: BoardColumnDef['lanes'] = []) =>
  ({
    status,
    label,
    visible: true,
    wipLimit: null,
    color: null,
    ageThresholdDays: null,
    lanes,
  }) as BoardColumnDef;
const lane = (key: string, label: string, wipLimit: number | null = null) => ({
  key,
  label,
  wipLimit,
});
const PLAIN = [col('NOT_STARTED', 'To Do'), col('REVIEW', 'Review'), col('COMPLETE', 'Done')];
const LANED = [
  col('NOT_STARTED', 'To Do'),
  col('REVIEW', 'Review', [lane('peer', 'Peer'), lane('qa', 'QA', 1)]),
  col('COMPLETE', 'Done', [lane('live', 'Live'), lane('docs', 'Docs')]),
];
const task = (id: string, status: TaskStatus, boardLane?: string) =>
  ({ id, status, boardLane }) as Task;

describe('boardLanes', () => {
  it('leaves an unsplit board exactly as it was: keys are statuses and no lane is written', () => {
    const b = boardLanes(PLAIN, false);
    expect(b.tracks.map((t) => t.key)).toEqual(['NOT_STARTED', 'REVIEW', 'COMPLETE']);
    expect(b.laned).toBe(false);
    expect(b.minWidth).toBeUndefined();
    expect(b.laneValue('REVIEW')).toBeUndefined();
    expect(laneHeads(b, [task('a', 'REVIEW', 'qa')])).toEqual([]);
  });

  it('gives each lane a track at the column floor, and scrolls below that', () => {
    const b = boardLanes(LANED, false);
    expect(b.tracks.map((t) => t.key)).toEqual([
      'NOT_STARTED',
      'REVIEW#peer',
      'REVIEW#qa',
      'COMPLETE#live',
      'COMPLETE#docs',
    ]);
    expect(b.template.match(/minmax\(152px, 1fr\)/g)).toHaveLength(5);
    expect(b.minWidth).toBe(5 * 152 + 4 * 8);
    expect([b.span('NOT_STARTED'), b.span('REVIEW')]).toEqual([1, 2]);
    expect(b.labelOf('REVIEW#qa')).toBe('Review · QA');
  });

  it('puts an unset or deleted lane in the first one, in the grid and in the counts', () => {
    const b = boardLanes(LANED, false);
    const cards = [
      task('a', 'REVIEW', ''),
      task('b', 'REVIEW', 'gone'),
      task('c', 'REVIEW', 'qa'),
      task('d', 'REVIEW', 'qa'),
    ];
    expect(cards.map(b.trackOf)).toEqual(['REVIEW#peer', 'REVIEW#peer', 'REVIEW#qa', 'REVIEW#qa']);
    expect(laneHeads(b, cards).map((h) => [h.label, h.count, h.wip])).toEqual([
      ['Peer', 2, 'none'],
      ['QA', 2, 'over'],
      ['Live', 0, 'none'],
      ['Docs', 0, 'none'],
    ]);
  });

  it('folds the lanes of a folded Done into one stub', () => {
    const b = boardLanes(LANED, true);
    expect(b.tracks.map((t) => t.key)).toEqual([
      'NOT_STARTED',
      'REVIEW#peer',
      'REVIEW#qa',
      'COMPLETE',
    ]);
    expect(b.trackOf(task('a', 'COMPLETE', 'docs'))).toBe('COMPLETE');
    expect(b.minWidth).toBe(3 * 152 + 60 + 3 * 8);
  });

  it('writes the lane, clears it for an unsplit column, and says nothing for the backlog', () => {
    const b = boardLanes(LANED, false);
    expect(b.laneValue('REVIEW#qa')).toBe('qa');
    expect(b.laneValue('NOT_STARTED')).toBe('');
    expect(b.laneValue('BACKLOG')).toBeUndefined();
  });
});
