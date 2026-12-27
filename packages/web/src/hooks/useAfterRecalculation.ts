import { useEffect, useRef } from 'react';
import { useSchedulerStore } from '@/stores/schedulerStore';

/** Quiet period after the last completed recalculation before the callback runs. */
export const RECALCULATION_DEBOUNCE_MS = 3000;

/**
 * Run `callback` once the project's schedule has been recalculated.
 *
 * For a panel holding a value only the engine can compute. It keys on the scheduler
 * store's `recalcSeq`, so it fires whether or not the project finish moved. The
 * debounce is not only for bursts of edits: the server announces one run on two
 * events. The latest `callback` is called, so it can read current state, and it never
 * runs for a recalculation that finished before mount.
 *
 * @param callback - Called once per burst of recalculations, normally to refetch.
 */
export function useAfterRecalculation(callback: () => void): void {
  const recalcSeq = useSchedulerStore((s) => s.recalcSeq);
  const seenSeq = useRef(recalcSeq);
  const callbackRef = useRef(callback);
  useEffect(() => {
    callbackRef.current = callback;
  });
  useEffect(() => {
    if (seenSeq.current === recalcSeq) return;
    const timer = window.setTimeout(() => {
      seenSeq.current = recalcSeq;
      callbackRef.current();
    }, RECALCULATION_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [recalcSeq]);
}
