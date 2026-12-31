import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { describe, expect, it } from 'vitest';

/**
 * Every toast Undo says what happens offline (#5618): a mutation fired offline is
 * paused and sent later, unseen. A file offering one goes through `whenOnline`, or is
 * listed here with why it needs no connection or how it refuses.
 */
const OWN_ANSWER: Record<string, string> = {
  'components/filters/shared/useViewFilters.ts': 'restores filters in the browser',
  'features/schedule/ChangesetSheet.tsx': 'cancels a request that has not been sent',
  'features/schedule/unscheduled/useUnscheduledActions.ts': 'refusedOffline (#5600)',
};

const SRC = join(process.cwd(), 'src');

describe('toast Undo while offline (#5618)', () => {
  it('has no Undo that neither refuses nor is listed', { timeout: 30_000 }, () => {
    const offering = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .map((f) => ({ f, source: readFileSync(join(SRC, f), 'utf8') }))
      .filter(({ source }) => /label: 'Undo'/.test(source));
    expect(offering.length).toBeGreaterThan(10);
    const unguarded = offering
      .filter(({ f, source }) => !(f in OWN_ANSWER) && !/whenOnline\(/.test(source))
      .map(({ f }) => f);
    expect(unguarded).toEqual([]);
  });
});
