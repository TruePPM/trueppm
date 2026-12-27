import { describe, it, expect } from 'vitest';
import type { DeliveryMode, Task } from '@/types';
import type { RowMode } from './deliveryModePresentation';
import {
  blankModeSentence,
  computeRowModes,
  deliveryModeLabel,
  gutterBackground,
  isModeVisible,
  modePresentation,
  modesPresent,
  rowModeSpeech,
} from './deliveryModePresentation';

function task(
  id: string,
  parentId: string | null,
  deliveryMode?: DeliveryMode,
  isMilestone = false,
): Task {
  return {
    id,
    wbs: id,
    name: id,
    parentId,
    isSummary: false,
    isMilestone,
    deliveryMode,
    duration: 1,
    progress: 0,
    assignees: [],
    status: 'NOT_STARTED',
  } as unknown as Task;
}

// #3308 — the row kind resolves from `delivery_mode` alone, so it must never
// emit a `governance_class` word. A `waterfall` + `flow` task rendered a chip
// reading GATED and announced "Gated" to a screen reader — a governance claim
// asserting the opposite of the row's actual governance value. This suite is
// the lock: it asserts on the tokens the user actually sees and hears, so a
// future rename that reintroduces the collapse fails here rather than shipping.
describe('delivery-axis vocabulary (never a governance word)', () => {
  it('never emits "gated" for a waterfall row — kind, chip label, description or speech', () => {
    const mode = computeRowModes([task('a', null, 'waterfall')]).get('a');
    expect(mode).toEqual({ kind: 'waterfall', parts: ['waterfall'] });

    const { label, description } = modePresentation(mode!);
    expect(label).toBe('Waterfall');
    expect(description).toMatch(/^Waterfall — /);
    for (const token of [label, description, rowModeSpeech(mode!)]) {
      expect(token.toLowerCase()).not.toContain('gated');
    }
  });

  it('never emits "gated" from a MIXED subtree that contains a waterfall branch', () => {
    const mixed: RowMode = { kind: 'mixed', parts: ['waterfall', 'scrum'] };
    const { label, description } = modePresentation(mixed);
    for (const token of [label, description, rowModeSpeech(mixed)]) {
      expect(token.toLowerCase()).not.toContain('gated');
    }
    expect(description).toContain('waterfall and scrum');
  });
});

describe('computeRowModes', () => {
  it('resolves a leaf from its own delivery mode', () => {
    const modes = computeRowModes([task('a', null, 'scrum')]);
    expect(modes.get('a')).toEqual({ kind: 'scrum', parts: ['scrum'] });
  });

  it('treats waterfall and an absent mode identically as the waterfall baseline', () => {
    const modes = computeRowModes([task('a', null, 'waterfall'), task('b', null)]);
    expect(modes.get('a')?.kind).toBe('waterfall');
    expect(modes.get('b')?.kind).toBe('waterfall');
  });

  it('rolls a uniform subtree up to the single mode its children share', () => {
    const modes = computeRowModes([
      task('p', null, 'waterfall'),
      task('c1', 'p', 'scrum'),
      task('c2', 'p', 'scrum'),
    ]);
    // The parent's OWN field says waterfall; the chip describes the subtree.
    expect(modes.get('p')).toEqual({ kind: 'scrum', parts: ['scrum'] });
  });

  it('reads MIXED when descendants disagree, listing the modes actually present', () => {
    const modes = computeRowModes([
      task('p', null, 'waterfall'),
      task('c1', 'p', 'waterfall'),
      task('c2', 'p', 'scrum'),
    ]);
    expect(modes.get('p')).toEqual({ kind: 'mixed', parts: ['waterfall', 'scrum'] });
  });

  it('distinguishes a scrum+kanban mix from a waterfall+scrum one', () => {
    const modes = computeRowModes([
      task('p', null),
      task('c1', 'p', 'scrum'),
      task('c2', 'p', 'kanban'),
    ]);
    expect(modes.get('p')).toEqual({ kind: 'mixed', parts: ['scrum', 'kanban'] });
  });

  it('does not let a milestone inside a uniform phase make it MIXED', () => {
    // The invariant that makes the signal usable: `is_milestone` is a gate, not
    // a delivery mode, so it contributes nothing to its ancestors' rollup.
    const modes = computeRowModes([
      task('p', null),
      task('c1', 'p', 'scrum'),
      task('gate', 'p', 'milestone', true),
    ]);
    expect(modes.get('p')).toEqual({ kind: 'scrum', parts: ['scrum'] });
  });

  it('falls back to a phase’s own mode when every descendant is a gate', () => {
    const modes = computeRowModes([
      task('p', null, 'kanban'),
      task('g1', 'p', 'milestone', true),
      task('g2', 'p', 'milestone', true),
    ]);
    expect(modes.get('p')).toEqual({ kind: 'kanban', parts: ['kanban'] });
  });

  it('rolls a mix up through more than one level', () => {
    const modes = computeRowModes([
      task('root', null),
      task('p1', 'root'),
      task('p2', 'root'),
      task('a', 'p1', 'scrum'),
      task('b', 'p2', 'waterfall'),
    ]);
    expect(modes.get('p1')?.kind).toBe('scrum');
    expect(modes.get('p2')?.kind).toBe('waterfall');
    expect(modes.get('root')).toEqual({ kind: 'mixed', parts: ['waterfall', 'scrum'] });
  });

  it('resolves a task whose parent is outside the loaded list', () => {
    // A filtered or paginated list can hand us an orphan; it must still get a
    // mode rather than dropping out of the map entirely.
    const modes = computeRowModes([task('orphan', 'not-loaded', 'kanban')]);
    expect(modes.get('orphan')?.kind).toBe('kanban');
  });

  it('walks a deep chain without recursing', () => {
    const rows: Task[] = [task('n0', null, 'scrum')];
    for (let i = 1; i < 5000; i++) rows.push(task(`n${i}`, `n${i - 1}`, 'scrum'));
    expect(computeRowModes(rows).get('n0')?.kind).toBe('scrum');
  });
});

describe('isModeVisible', () => {
  it("draws nothing for the project's default mode, whichever mode that is", () => {
    const rows = [task('w', null, 'waterfall'), task('s', null, 'scrum')];
    const hybrid = computeRowModes(rows, 'waterfall');
    expect(isModeVisible(hybrid.get('w'))).toBe(false);
    expect(isModeVisible(hybrid.get('s'))).toBe(true);
    const agile = computeRowModes(rows, 'scrum');
    expect(isModeVisible(agile.get('w'))).toBe(true);
    expect(isModeVisible(agile.get('s'))).toBe(false);
    expect(isModeVisible(undefined)).toBe(false);
  });

  it('names every mode while the default is not known yet, rather than guess at a blank', () => {
    expect(isModeVisible(computeRowModes([task('w', null, 'waterfall')]).get('w'))).toBe(true);
  });

  it('draws for every other mode', () => {
    expect(isModeVisible({ kind: 'scrum', parts: ['scrum'] })).toBe(true);
    expect(isModeVisible({ kind: 'kanban', parts: ['kanban'] })).toBe(true);
    expect(isModeVisible({ kind: 'mixed', parts: ['waterfall', 'scrum'] })).toBe(true);
  });
});

describe('modePresentation', () => {
  it('labels a single mode with its own token', () => {
    expect(modePresentation({ kind: 'scrum', parts: ['scrum'] }).label).toBe('Scrum');
  });

  it('names both halves of a mixed subtree in the description', () => {
    const p = modePresentation({ kind: 'mixed', parts: ['waterfall', 'scrum'] });
    expect(p.label).toBe('Mixed');
    expect(p.description).toContain('waterfall');
    expect(p.description).toContain('scrum');
    expect(p.colors).toHaveLength(2);
  });

  it('describes what a mode governs rather than repeating the token', () => {
    // The chip's accessible name is this sentence: "SCRUM" alone tells a screen
    // reader user which word is on screen and nothing about what it does.
    expect(modePresentation({ kind: 'kanban', parts: ['kanban'] }).description).toContain(
      'throughput',
    );
  });
});

describe('gutterBackground', () => {
  it('uses a flat color for a single mode', () => {
    expect(gutterBackground(['var(--agile)'])).toBe('var(--agile)');
  });

  it('splits evenly across the modes present', () => {
    expect(gutterBackground(['a', 'b'])).toBe('linear-gradient(180deg, a 0% 50%, b 50% 100%)');
  });
});

// #3040: the canvas is aria-hidden, so this phrase is the ONLY channel by which
// a bar's mode reaches a screen reader.
describe('rowModeSpeech', () => {
  it('names the default mode too, since speech has no blank to explain', () => {
    expect(rowModeSpeech({ kind: 'waterfall', parts: ['waterfall'], isDefault: true })).toBe(
      'Waterfall delivery',
    );
  });

  it('names a single mode', () => {
    expect(rowModeSpeech({ kind: 'scrum', parts: ['scrum'] })).toBe('Scrum delivery');
    expect(rowModeSpeech({ kind: 'kanban', parts: ['kanban'] })).toBe('Kanban delivery');
  });

  it('names every constituent of a mixed subtree, not just that it is mixed', () => {
    expect(rowModeSpeech({ kind: 'mixed', parts: ['waterfall', 'scrum'] })).toBe(
      'Mixed delivery — this branch contains waterfall and scrum work',
    );
    expect(rowModeSpeech({ kind: 'mixed', parts: ['waterfall', 'scrum', 'kanban'] })).toBe(
      'Mixed delivery — this branch contains waterfall and scrum and kanban work',
    );
  });
});

describe('values that are not a mode of work', () => {
  it('shows an unknown value as Unknown with the raw value, never blank', () => {
    const mode = computeRowModes([task('a', null, 'swarm' as DeliveryMode)], 'waterfall').get('a')!;
    expect(isModeVisible(mode)).toBe(true);
    const { glyph, label, description } = modePresentation(mode);
    expect(`${glyph} ${label}`).toBe('? Unknown');
    expect(description).toContain('swarm');
    expect(rowModeSpeech(mode)).toBe('Unknown delivery mode swarm');
    expect(deliveryModeLabel('swarm')).toBe('Unknown');
  });

  it('chips a milestone without letting it become a mode its phase rolls up', () => {
    const modes = computeRowModes(
      [task('p', null, 'waterfall'), task('g', 'p', 'milestone', true)],
      'waterfall',
    );
    expect(modePresentation(modes.get('g')!).label).toBe('Milestone');
    expect(isModeVisible(modes.get('p'))).toBe(false);
  });
});

describe('the key to a blank', () => {
  it('lists each non-default mode once, in a fixed order', () => {
    const modes = computeRowModes(
      [
        task('g', null, 'milestone', true),
        task('k', null, 'kanban'),
        task('s1', null, 'scrum'),
        task('s2', null, 'scrum'),
        task('w', null, 'waterfall'),
      ],
      'scrum',
    );
    expect(modesPresent(modes).map((m) => m.kind)).toEqual(['waterfall', 'kanban', 'milestone']);
  });

  it('names the default mode', () => {
    expect(blankModeSentence('scrum')).toBe(
      "A blank Mode cell means Scrum, this project's default.",
    );
  });
});
