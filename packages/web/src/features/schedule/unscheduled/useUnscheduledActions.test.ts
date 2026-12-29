import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ApiSprint } from '@/types';
import { undoUnscheduledAct, useUnscheduledActs } from './unscheduledActs';
import { useUnscheduledActions } from './useUnscheduledActions';

const { accept, bulk } = vi.hoisted(() => ({ accept: vi.fn(), bulk: vi.fn() }));
vi.mock('./useUnscheduled', () => ({
  useUnscheduledWrites: () => ({ accept, bulk, isPending: false }),
}));

it('sends none of the four acts while offline', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const { result } = renderHook(() => useUnscheduledActions('p1'));
  const provenance = {} as Parameters<typeof result.current.acceptDates>[1];
  const sprint = { id: 's1', name: 'S1', state: 'PLANNED' } as ApiSprint;
  const written = await Promise.all([
    result.current.acceptDates(['t1'], provenance),
    result.current.setStart(['t1'], '2027-02-01'),
    result.current.assignSprint(['t1'], sprint),
    result.current.linkAfter(
      { predecessorId: 't0', successorIds: ['t1'], type: 'FS', lag: 0 },
      'Predecessor',
    ),
  ]);
  expect(written).toEqual([false, false, false, false]);
  expect(accept).not.toHaveBeenCalled();
  expect(bulk).not.toHaveBeenCalled();
  online.mockRestore();
});

it('keeps the undo available when pressed offline', async () => {
  bulk.mockReset();
  bulk.mockResolvedValue({ applied: [{ id: 't1' }], rejected: [], dependencies: { rejected: [] } });
  const { result } = renderHook(() => useUnscheduledActions('p1'));
  await act(() => result.current.setStart(['t1'], '2027-02-01'));
  const handle = useUnscheduledActs.getState().acts.at(-1)!.handle;
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  act(() => void undoUnscheduledAct(handle));
  expect(bulk).toHaveBeenCalledTimes(1);
  online.mockRestore();
  await act(() => {
    undoUnscheduledAct(handle);
    return Promise.resolve();
  });
  expect(bulk).toHaveBeenCalledTimes(2);
});
