import { RepeatIcon } from '@/components/Icons';
import { Tooltip } from '@/components/Tooltip';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useRecurringRowsStore } from './recurringRowsStore';

/**
 * "×12" on the one outline row that stands for a recurring series: shows or hides the
 * rows the recurrence generated. Renders nothing on any other row.
 */
export function RecurringSeriesToggle({ taskId, name }: { taskId: string; name: string }) {
  const group = useRecurringRowsStore((s) => s.groupByRowId.get(taskId));
  const toggle = useRecurringRowsStore((s) => s.toggle);
  if (!group) return null;
  const noun = group.count === 1 ? 'repeat' : 'repeats';
  const label = `${group.isOpen ? 'Hide' : 'Show'} ${group.count} ${noun} of ${name}`;
  return (
    <Tooltip content={label} describe={false}>
      <button
        type="button"
        aria-expanded={group.isOpen}
        aria-label={label}
        data-testid={`row-repeats-${taskId}`}
        onClick={(e) => {
          e.stopPropagation();
          toggle(group.templateId);
          if (!group.isOpen && group.jumpToId) {
            useScheduleStore.getState().scrollToTask(group.jumpToId);
          }
        }}
        className="tppm-mono inline-flex min-h-6 shrink-0 items-center gap-1 rounded-chip border border-neutral-border px-1.5 text-xs [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 font-normal text-neutral-text-secondary hover:border-brand-primary hover:text-brand-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
      >
        <RepeatIcon aria-hidden="true" className="h-3 w-3 shrink-0" />×{group.count}
      </button>
    </Tooltip>
  );
}
