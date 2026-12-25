import { describe, expect, it } from 'vitest';
import {
  basicsReady,
  isUsableStart,
  newFirstProjectDraft,
  stepBefore,
  stepForWay,
} from './firstProject';

describe('first-project steps', () => {
  it('starts at the chooser with the template way picked and nothing typed', () => {
    const draft = newFirstProjectDraft();
    expect(draft).toMatchObject({ step: 'choose', way: 'template', template: null, name: '' });
    expect(isUsableStart(draft.start)).toBe(true);
  });

  it('opens one step per way, and a dialog instead of a step for import', () => {
    expect(stepForWay('template')).toBe('template');
    expect(stepForWay('sample')).toBe('sample');
    expect(stepForWay('blank')).toBe('blank');
    expect(stepForWay('import')).toBeNull();
  });

  it('walks back one step at a time, then out of the stage', () => {
    expect(stepBefore('preview')).toBe('template');
    expect(stepBefore('template')).toBe('choose');
    expect(stepBefore('sample')).toBe('choose');
    expect(stepBefore('blank')).toBe('choose');
    expect(stepBefore('choose')).toBeNull();
  });

  it('rejects the half-typed years a date input reports', () => {
    expect(isUsableStart('0002-01-04')).toBe(false);
    expect(isUsableStart('0202-01-04')).toBe(false);
    expect(isUsableStart('')).toBe(false);
    expect(isUsableStart('2027-01-04')).toBe(true);
  });

  it('needs a name and a date', () => {
    expect(basicsReady({ name: '  ', start: '2027-01-04' })).toBe(false);
    expect(basicsReady({ name: 'Clinic', start: '' })).toBe(false);
    expect(basicsReady({ name: 'Clinic', start: '2027-01-04' })).toBe(true);
  });
});
