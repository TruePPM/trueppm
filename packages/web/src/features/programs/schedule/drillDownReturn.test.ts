import { describe, expect, it } from 'vitest';
import {
  rememberProgramScheduleView,
  takeProgramScheduleView,
  type ProgramScheduleView,
} from './drillDownReturn';

const view = (scrollTop: number): ProgramScheduleView => ({
  scrollLeft: 0,
  scrollTop,
  pxPerDay: 12,
  selectedTaskId: null,
  focusedTaskId: null,
});

describe('drillDownReturn', () => {
  it('gives a view back once, to the history entry that saved it', () => {
    rememberProgramScheduleView('a', view(1));
    rememberProgramScheduleView('a', view(2));
    expect(takeProgramScheduleView('b')).toBeUndefined();
    expect(takeProgramScheduleView('a')).toEqual(view(2));
    expect(takeProgramScheduleView('a')).toBeUndefined();
  });

  it('forgets the oldest entry past its limit', () => {
    for (let i = 0; i < 21; i += 1) rememberProgramScheduleView(`k${i}`, view(i));
    expect(takeProgramScheduleView('k0')).toBeUndefined();
    expect(takeProgramScheduleView('k1')).toEqual(view(1));
    expect(takeProgramScheduleView('k20')).toEqual(view(20));
  });
});
