import { describe, expect, it } from 'vitest';
import { directoryPersonPath } from './peoplePath';

describe('directoryPersonPath', () => {
  it('goes to the Directory tab, or straight to /resources on the v1 opt-out', () => {
    expect(directoryPersonPath('r 1', true)).toBe('/people?view=directory&person=r%201');
    expect(directoryPersonPath('r 1', false)).toBe('/resources?person=r%201');
  });
});
