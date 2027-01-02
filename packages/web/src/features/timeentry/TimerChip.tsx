import { useCallback, useEffect, useRef, useState } from 'react';
import { FOCUS_RING, HIT_44 } from '@/components/page2/classes';
import { useActiveTimer, useElapsedSeconds } from '@/hooks/useActiveTimer';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { LogTimePopover } from './LogTimePopover';
import type { LogTimeTask } from './timeEditStore';

/**
 * The running timer in the top bar (ADR-0185 §C, ADR-1810 §1): its time and task, and
 * Stop, which logs at once. Pressing the chip itself opens the log time form on that task.
 *
 * It shows only while a timer runs, but stays mounted: the live region has to be there
 * before the timer starts for the start to be announced, and after it ends for the stop.
 * That region never carries the clock (rule 220). A timer that has run too long turns
 * amber, never red, which means critical or blocked.
 */
export function TimerChip({
  dense = false,
}: {
  /** Shell v2's 48px bar: shorter, and the task name only from `xl`. */
  dense?: boolean;
} = {}) {
  const { timer, stopTimer, isStopping } = useActiveTimer();
  const elapsed = useElapsedSeconds(timer?.started_at);
  const anchorRef = useRef<HTMLButtonElement>(null);
  // Held here, not read from the timer: the form outlives the chip while it stops it.
  const [openTask, setOpenTask] = useState<LogTimeTask | null>(null);
  const close = useCallback(() => setOpenTask(null), []);

  const [hasRun, setHasRun] = useState(false);
  if (timer && !hasRun) setHasRun(true);

  // Stop removes the chip and so the button that was pressed; keep the keyboard on the page.
  const stoppedHere = useRef(false);
  const isRunning = timer !== null;
  useEffect(() => {
    if (isRunning || !stoppedHere.current) return;
    stoppedHere.current = false;
    if (document.activeElement === document.body) {
      document.getElementById('main-content')?.focus({ preventScroll: true });
    }
  }, [isRunning]);

  const ref = timer?.task_qualified_id || timer?.task_short_id;
  const label = timer ? `${ref} · ${timer.task_name}` : '';
  const announcement = timer
    ? `Timer running on ${label}.${timer.stale ? ' It has run a long time. Still running?' : ''}`
    : hasRun
      ? 'Timer stopped.'
      : '';
  const height = dense ? `h-7 ${HIT_44}` : 'h-11 md:h-7';
  const stopHeight = dense ? `h-6 ${HIT_44}` : 'h-11 md:h-6';

  return (
    <>
      <span
        aria-live="polite"
        aria-atomic="true"
        data-testid="timer-announcement"
        className="sr-only"
      >
        {announcement}
      </span>
      {timer && (
        <div
          role="group"
          aria-label="Running timer"
          className={`flex shrink-0 items-center rounded-full border text-xs ${
            timer.stale
              ? 'border-p1-risk-text bg-p1-risk-tint text-p1-risk-text'
              : 'border-p1-hairline-strong bg-p1-surface-1 text-p1-text-1'
          }`}
        >
          <button
            ref={anchorRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={openTask !== null}
            aria-label={`${timer.stale ? 'Still running? ' : ''}${timer.task_name}: open the running timer`}
            title={label}
            onClick={() =>
              setOpenTask((open) =>
                open
                  ? null
                  : { id: timer.task, name: timer.task_name, ref, projectId: timer.project },
              )
            }
            className={`flex min-w-[44px] items-center gap-1.5 rounded-full pl-2.5 pr-1.5 ${height} ${FOCUS_RING}`}
          >
            {timer.stale ? (
              <span aria-hidden="true">◆</span>
            ) : (
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-p1-ok motion-safe:animate-pulse"
              />
            )}
            {timer.stale && (
              <span aria-hidden="true" className="hidden whitespace-nowrap md:inline">
                Still running?
              </span>
            )}
            <span aria-hidden="true" className="font-mono tabular-nums">
              {formatMinutesAsHm(Math.floor(elapsed / 60))}
            </span>
            <span
              aria-hidden="true"
              className={`hidden max-w-[10rem] truncate ${dense ? 'xl:inline' : 'sm:inline'}`}
            >
              {timer.task_name}
            </span>
          </button>
          <button
            type="button"
            // Not `disabled`, which would drop focus while the request runs (rule 486).
            aria-disabled={isStopping}
            aria-label={`Stop timer and log time on ${label}`}
            onClick={() => {
              if (isStopping) return;
              stoppedHere.current = true;
              void stopTimer();
            }}
            className={`mr-0.5 min-w-[44px] rounded-full bg-p1-surface-3 px-2.5 font-semibold text-p1-text-1 aria-disabled:cursor-progress ${stopHeight} ${FOCUS_RING}`}
          >
            Stop
          </button>
        </div>
      )}
      {openTask && <LogTimePopover task={openTask} anchorRef={anchorRef} onClose={close} />}
    </>
  );
}
