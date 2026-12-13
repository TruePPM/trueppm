import { describe, expect, it } from 'vitest';
import { ACT_WARNING_BASELINE } from './actWarningBaseline';

describe('act() warning baseline (#3443)', () => {
  it('only ratchets down', () => {
    const total = Object.values(ACT_WARNING_BASELINE).reduce((sum, n) => sum + n, 0);
    // Lower these two numbers as warnings are fixed; never raise them.
    expect(total).toBeLessThanOrEqual(652);
    expect(Object.keys(ACT_WARNING_BASELINE).length).toBeLessThanOrEqual(47);
  });
});
