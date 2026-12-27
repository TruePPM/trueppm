import { describe, expect, it } from 'vitest';
import { nextUndated } from './undatedNav';
import type { PlaceableTask } from '../unscheduled/useUnscheduled';

const row = (id: string): PlaceableTask => ({
  id,
  predecessor_id: 'p',
  dep_type: 'FS',
  lag: 0,
  predecessor_count: 1,
  start: '2027-01-06',
  finish: '2027-01-07',
});
const data = { placeable: [row('a'), row('b')], unlinked_ids: ['x', 'y'] };

describe('nextUndated (F7)', () => {
  it('walks Can be placed first, then Not linked, and names the half', () => {
    const seen: string[] = [];
    let at: string | null = null;
    for (let i = 0; i < 5; i += 1) {
      const stop = nextUndated(data, at, 'forward');
      seen.push(`${stop?.id}: ${stop?.status}`);
      at = stop?.id ?? null;
    }
    expect(seen).toEqual([
      'a: Can be placed, 1 of 2',
      'b: Can be placed, 2 of 2',
      'x: Not linked, 1 of 2',
      'y: Not linked, 2 of 2',
      'a: Can be placed, 1 of 2',
    ]);
  });

  it('walks backward, wrapping from the first to the last', () => {
    expect(nextUndated(data, 'x', 'backward')?.id).toBe('b');
    expect(nextUndated(data, 'a', 'backward')?.id).toBe('y');
    expect(nextUndated(data, null, 'backward')?.id).toBe('y');
  });

  it('starts at the first stop from a row neither half counts', () => {
    expect(nextUndated(data, 'dated', 'forward')?.id).toBe('a');
  });

  it('has nowhere to go with nothing to count, or before the answer', () => {
    expect(nextUndated({ placeable: [], unlinked_ids: [] }, null, 'forward')).toBeNull();
    expect(nextUndated(undefined, null, 'forward')).toBeNull();
  });
});
