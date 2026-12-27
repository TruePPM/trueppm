import { CheckIcon, XMarkIcon } from '@/components/Icons';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useFieldWriteStore } from '@/stores/fieldWriteStore';
import { formatAckTime, useSlow } from './FieldWriteStatus';

/**
 * One task's save state for the header of its drawer or page: "✕ 1 not saved",
 * "◌ Saving…", then "✓ Saved 09:41". Empty until the first edit. A readout, not a
 * control: each refused field carries its own Retry and Revert.
 *
 * Not a live region. The field announces a refusal and the shell's status slot announces
 * the overall state, so a third voice here would repeat them.
 */
export function TaskSaveReadout({ taskId }: { taskId: string }) {
  const online = useOnlineStatus();
  const failed = useFieldWriteStore(
    (s) =>
      Object.values(s.writes).filter((w) => w.taskId === taskId && w.status === 'failed').length,
  );
  const pending = useFieldWriteStore((s) =>
    Object.values(s.writes).some((w) => w.taskId === taskId && w.status === 'pending'),
  );
  const savedAt = useFieldWriteStore((s) => s.savedAt[taskId]);
  const slow = useSlow(pending && online);
  const base = 'inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs';
  if (failed > 0) {
    return (
      <span
        data-testid="task-save-readout"
        className={`${base} font-semibold text-semantic-critical`}
      >
        <XMarkIcon aria-hidden="true" className="h-3 w-3" /> {failed} not saved
      </span>
    );
  }
  if (slow) {
    return (
      <span data-testid="task-save-readout" className={`${base} text-neutral-text-secondary`}>
        ◌ Saving…
      </span>
    );
  }
  if (savedAt === undefined || (pending && !online)) return null;
  return (
    <span data-testid="task-save-readout" className={`${base} text-neutral-text-secondary`}>
      <CheckIcon aria-hidden="true" className="h-3 w-3" /> Saved {formatAckTime(savedAt)}
    </span>
  );
}
