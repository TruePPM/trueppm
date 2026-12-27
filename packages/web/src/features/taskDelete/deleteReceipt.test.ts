import { describe, expect, it } from 'vitest';
import { describeDelete, describeUndo, retentionSentence } from './deleteReceipt';
import type { DeleteSprintImpact } from './deleteReceipt';
import { makeReceipt } from './testReceipt';

const link = (id: string) => ({ id, predecessor: 'a', successor: 'b', dep_type: 'FS' });
const impact = (over: Partial<DeleteSprintImpact> = {}): DeleteSprintImpact => ({
  scope_change_id: 's',
  kind: 'removal',
  sprint: 'sp',
  sprint_name: 'Sprint 14',
  task: 't1',
  points: 3,
  points_before: 31,
  points_after: 28,
  ...over,
});

describe('describeDelete', () => {
  it('names one task and the links that went with it', () => {
    expect(
      describeDelete(makeReceipt([{ name: 'Lift' }], { links_removed: [link('1'), link('2')] })),
    ).toEqual({ message: 'Deleted “Lift” and 2 links.', detail: null });
    expect(describeDelete(makeReceipt([{ name: 'Lift' }])).message).toBe('Deleted “Lift”.');
  });

  it('counts a subtree on its root', () => {
    const tree = [
      { name: 'Build' },
      ...Array.from({ length: 6 }, () => ({ name: 'x', cascaded: true })),
    ];
    expect(describeDelete(makeReceipt(tree)).message).toBe('Deleted “Build” and 6 tasks.');
    expect(describeDelete(makeReceipt(tree, { links_removed: [link('1')] })).message).toBe(
      'Deleted “Build”, 6 tasks and 1 link.',
    );
  });

  it('names the sprint a committed card left, and who is told', () => {
    expect(
      describeDelete(makeReceipt([{ name: 'Autocomplete' }], { sprint_impact: [impact()] })),
    ).toEqual({
      message: 'Removed “Autocomplete” from Sprint 14 · 31 → 28 pts.',
      detail: 'Recorded as a scope change. The PO and SM are notified.',
    });
  });

  it('does not claim a scope change for a card that was never accepted', () => {
    const words = describeDelete(
      makeReceipt([{ name: 'Late' }], { sprint_impact: [impact({ kind: 'injection' })] }),
    );
    expect(words).toEqual({ message: 'Deleted “Late”.', detail: null });
  });

  it('reads a batch as one change, with the sprint before and after all of it', () => {
    expect(
      describeDelete(
        makeReceipt([{ name: 'A' }, { name: 'B' }, { name: 'C' }], {
          sprint_impact: [impact(), impact({ points_before: 28, points_after: 20 })],
        }),
      ),
    ).toEqual({
      message: 'Deleted 3 tasks as one change.',
      detail: 'Sprint 14 · 31 → 20 pts. Recorded as a scope change. The PO and SM are notified.',
    });
  });

  it('says an epic’s tasks keep the link', () => {
    expect(
      describeDelete(
        makeReceipt([{ name: 'Checkout', type: 'epic' }], { epic_children: ['a', 'b'] }),
      ),
    ).toEqual({
      message: 'Deleted epic “Checkout”.',
      detail: 'Its 2 tasks keep the link until it is purged.',
    });
  });
});

describe('describeUndo and retentionSentence', () => {
  it('names one task and counts several', () => {
    expect(describeUndo(makeReceipt([{ name: 'Lift' }]))).toBe('Restored “Lift”.');
    expect(describeUndo(makeReceipt([{ name: 'A' }, { name: 'B' }]))).toBe('Restored 2 tasks.');
  });

  it('states the period, and the absence of one', () => {
    expect(retentionSentence(90)).toBe('Kept 90 days, then purged');
    expect(retentionSentence(1)).toBe('Kept 1 day, then purged');
    expect(retentionSentence(null)).toBe('Kept until you restore it');
  });
});
