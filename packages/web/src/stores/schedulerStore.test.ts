import { describe, expect, it, beforeEach } from 'vitest';
import { useSchedulerStore } from './schedulerStore';

describe('useSchedulerStore', () => {
  beforeEach(() => {
    // Reset the singleton store between cases (state survives across tests).
    useSchedulerStore.setState({
      isRecalculating: false,
      cpmError: null,
      recalcSeq: 0,
    });
  });

  it('starts idle with no error and no recalc timestamp', () => {
    const { isRecalculating, cpmError, recalcSeq } = useSchedulerStore.getState();
    expect(isRecalculating).toBe(false);
    expect(cpmError).toBeNull();
    expect(recalcSeq).toBe(0);
  });

  it('setRecalculating(true) raises the running flag (cpm_queued)', () => {
    useSchedulerStore.getState().setRecalculating(true);
    expect(useSchedulerStore.getState().isRecalculating).toBe(true);
  });

  it('setCpmError stops the spinner and records the error', () => {
    useSchedulerStore.getState().setRecalculating(true);
    const err = { error: 'cyclic_dependency' as const, cycle: ['a', 'b', 'a'] };
    useSchedulerStore.getState().setCpmError(err);

    const { isRecalculating, cpmError } = useSchedulerStore.getState();
    // A CPM error must clear the spinner, otherwise it hangs forever.
    expect(isRecalculating).toBe(false);
    expect(cpmError).toEqual(err);
  });

  it('setCpmComplete clears the spinner and any prior error, and counts every run', () => {
    useSchedulerStore.getState().setCpmError({ error: 'internal_error', cycle: [] });
    useSchedulerStore.getState().setRecalculating(true);
    useSchedulerStore.getState().setCpmComplete();

    const { isRecalculating, cpmError, recalcSeq } = useSchedulerStore.getState();
    expect(isRecalculating).toBe(false);
    expect(cpmError).toBeNull();
    expect(recalcSeq).toBe(1);
    useSchedulerStore.getState().setCpmComplete();
    expect(useSchedulerStore.getState().recalcSeq).toBe(2);
  });
});
