import { LogTimePopover } from './LogTimePopover';
import { useTimeEditStore } from './timeEditStore';

/** Shows the form for the entry opened from a toast's Edit. Mounted once per shell. */
export function TimeEditHost() {
  const target = useTimeEditStore((s) => s.target);
  const close = useTimeEditStore((s) => s.close);
  if (!target) return null;
  return (
    <LogTimePopover key={target.entry.id} task={target.task} entry={target.entry} onClose={close} />
  );
}
