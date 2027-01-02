import { LogTimePopover } from './LogTimePopover';
import { useTimeEditStore } from './timeEditStore';

/**
 * Shows the form the shell holds: the entry opened from a toast's Edit, or a new one asked
 * for from Cmd+K or the account menu. Mounted once per shell.
 */
export function TimeEditHost() {
  const target = useTimeEditStore((s) => s.target);
  const adding = useTimeEditStore((s) => s.adding);
  const close = useTimeEditStore((s) => s.close);
  if (target) {
    return (
      <LogTimePopover
        key={target.entry.id}
        task={target.task}
        entry={target.entry}
        onClose={close}
      />
    );
  }
  return adding ? <LogTimePopover initialTask={adding.initialTask} onClose={close} /> : null;
}
