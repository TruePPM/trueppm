/**
 * "Log time · saves offline" — the offline My Work call to action (ADR-1523 §6,
 * design "PWA Install & Offline", Offline shell · cached My day).
 *
 * Shown only while the browser reports no network. It states what still works
 * offline (logging time, checking off and changing a task's status), then opens a
 * sheet to log time against one of the cached tasks. The entry goes to the
 * persistent outbox through the shared `useCreateTimeEntry`, so it survives a
 * reload and is sent with its Idempotency-Key on reconnect.
 *
 * The CTA is `sticky` at the foot of the page rather than `fixed`, so it sits
 * above the phone bottom nav without knowing its height. Native `<select>` for the
 * task: the list is the cached one (no search offline), and the platform picker is
 * the most usable control on a phone.
 */
import { whenOnline } from '@/lib/offlineUndo';
import { useId, useState, type FormEvent } from 'react';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { toast } from '@/components/Toast';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import type { MyWorkTask } from '@/hooks/useMyWork';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { isOutboxPlaceholderId } from '@/lib/pwa/outbox';
import { useCreateTimeEntry } from '@/hooks/useCreateTimeEntry';
import { TIME_PRESETS, todayIso, useDeleteTimeEntry } from '@/hooks/useTimeEntry';

export function OfflineLogTimeCta({ tasks }: { tasks: MyWorkTask[] }) {
  const online = useOnlineStatus();
  const [open, setOpen] = useState(false);
  if (online || tasks.length === 0) return null;
  return (
    <div className="sticky bottom-3 z-20 mx-4 mt-4 md:mx-6" data-testid="offline-log-time-cta">
      <div className="rounded-card border border-neutral-border bg-neutral-surface-raised p-3 shadow-pop">
        <p className="text-sm text-neutral-text-primary">
          <span className="font-semibold">You can still work.</span> Log time and check off tasks
          offline. Everything syncs automatically when you&rsquo;re back online.
        </p>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={open}
          className="mt-2 h-11 w-full rounded-control bg-brand-primary px-4 text-sm font-semibold
            text-neutral-text-inverse hover:bg-brand-primary-dark focus:outline-none
            focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
        >
          Log time · saves offline
        </button>
      </div>
      {open && <OfflineLogTimeSheet tasks={tasks} onClose={() => setOpen(false)} />}
    </div>
  );
}

function OfflineLogTimeSheet({ tasks, onClose }: { tasks: MyWorkTask[]; onClose: () => void }) {
  const titleId = useId();
  const taskFieldId = useId();
  const create = useCreateTimeEntry({ toasts: false });
  const del = useDeleteTimeEntry();
  const [taskId, setTaskId] = useState(tasks[0]?.id ?? '');
  const [minutes, setMinutes] = useState(0);
  const task = tasks.find((t) => t.id === taskId);
  const canLog = !!task && minutes > 0 && !create.isPending;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!task || !canLog) return;
    const hm = formatMinutesAsHm(minutes);
    const entryDate = todayIso();
    create.mutate(
      {
        taskId: task.id,
        taskShortId: task.qualified_id ?? task.short_id_display ?? task.short_id,
        taskName: task.name,
        projectId: task.project_id,
        projectName: task.project_name,
        minutes,
        entryDate,
        note: '',
      },
      {
        onSuccess: (created) => {
          const queued = isOutboxPlaceholderId(created.id);
          const offer = (onClick: () => void) =>
            toast.action(
              queued
                ? `Saved ${hm} on this device for ${task.name}. It syncs when you’re back online.`
                : `Logged ${hm} to ${task.name}`,
              {
                label: 'Undo',
                ariaLabel: `Undo logging ${hm} to ${task.name}`,
                onClick,
              },
              { variant: 'success' },
            );
          offer(
            whenOnline(
              () => del.mutate({ entryId: created.id, entryDate }),
              offer,
              isOutboxPlaceholderId(created.id),
            ),
          );
          onClose();
        },
        onError: () => toast.error("Couldn't save this time entry on the device."),
      },
    );
  }

  return (
    <BottomSheet isOpen onClose={onClose} titleId={titleId} mobileOnly={false}>
      <form onSubmit={submit} className="flex flex-col gap-3 p-4">
        <h2 id={titleId} className="text-base font-semibold text-neutral-text-primary">
          Log time
        </h2>
        <p className="text-xs text-neutral-text-secondary">
          Saved on this device and sent when you&rsquo;re back online, for up to 7 days.
        </p>
        <label htmlFor={taskFieldId} className="text-xs font-medium text-neutral-text-secondary">
          Task
        </label>
        <select
          id={taskFieldId}
          value={taskId}
          onChange={(e) => setTaskId(e.target.value)}
          className="h-11 rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm
            text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
        >
          {tasks.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <fieldset>
          <legend className="text-xs font-medium text-neutral-text-secondary">Duration</legend>
          <div className="mt-1 flex flex-wrap gap-2">
            {TIME_PRESETS.map((p) => (
              <button
                key={p.minutes}
                type="button"
                aria-pressed={minutes === p.minutes}
                onClick={() => setMinutes(p.minutes)}
                className={[
                  'tppm-mono h-11 min-w-11 rounded-control border px-3 text-sm',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary',
                  minutes === p.minutes
                    ? 'border-brand-primary bg-brand-primary/10 text-brand-primary'
                    : 'border-neutral-border text-neutral-text-primary',
                ].join(' ')}
              >
                {p.label}
              </button>
            ))}
          </div>
        </fieldset>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-11 rounded-control px-4 text-sm text-neutral-text-secondary
              focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canLog}
            // not a placeholder (rule 122 scope): disabled while the request is pending, or until the required input is provided
            className="h-11 rounded-control bg-brand-primary px-4 text-sm font-semibold
              text-neutral-text-inverse disabled:opacity-50 focus:outline-none
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-2"
          >
            {minutes > 0 ? `Save ${formatMinutesAsHm(minutes)}` : 'Save'}
          </button>
        </div>
      </form>
    </BottomSheet>
  );
}
