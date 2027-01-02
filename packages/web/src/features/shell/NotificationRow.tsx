/**
 * NotificationRow — single notification entry shown in both the slide-out
 * panel and the /me/notifications full-screen route (#311 phase 3).
 *
 * Click → navigate to source task; mark read on the way. Per-row [Mark read]
 * and [Archive] buttons keep the bulk actions discoverable. Inline [Snooze]
 * (presets) and [Mute notifications like this] surface the noise controls where
 * the noise is felt (ADR-0216, issue 1558) so a contributor never has to leave the
 * panel for the settings page to turn a noisy type down.
 */

import { whenOnline } from '@/lib/offlineUndo';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { reachablePath } from '@/lib/capabilities';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from '@/components/Toast/toast';
import { taskDeepLinkPath } from '@/features/shell/lensOrder';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import {
  type NotificationRow as NotificationRowType,
  type NotificationSnoozePreset,
  useMuteNotificationType,
  useSnoozeNotification,
  useUpdateNotification,
} from '@/hooks/useNotifications';
import { formatRelative } from '@/lib/formatRelative';

interface Props {
  notification: NotificationRowType;
  /** Called after the row navigates so the parent can close the slide-out panel. */
  onNavigate?: () => void;
}

const SNOOZE_PRESETS: { preset: NotificationSnoozePreset; label: string; toast: string }[] = [
  { preset: '1h', label: '1 hour', toast: 'Snoozed for 1 hour' },
  { preset: '3h', label: '3 hours', toast: 'Snoozed for 3 hours' },
  { preset: 'tomorrow', label: 'Tomorrow', toast: 'Snoozed until tomorrow' },
];

// not a placeholder (rule 122 scope): disabled while the request is pending
const actionBtn =
  'text-xs text-neutral-text-secondary hover:text-neutral-text-primary ' +
  'rounded-control px-2 h-7 ' +
  'focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none ' +
  'disabled:opacity-50';

/** In-app notices a commitment change must never be able to hide (ADR-1485 D8). */
const UNMUTABLE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'sprint.scope_change_requested',
  'sprint.commitment_at_risk',
]);

export function NotificationRow({ notification, onNavigate }: Props) {
  const { isPathOff } = useCapabilities();
  const navigate = useNavigate();
  const { user } = useCurrentUser();
  const lens = user?.role_context ?? 'unified';
  const update = useUpdateNotification();
  const snooze = useSnoozeNotification();
  const mute = useMuteNotificationType();
  const [snoozeMenuOpen, setSnoozeMenuOpen] = useState(false);

  // An event-sourced row (#639/#497/#861) carries its own title/preview and has
  // no mention; a mention row renders from the mentioner + comment snippet.
  const isEvent = !!notification.event_type;
  // The server writes these in-app rows whatever the preference says (ADR-1485 D8)
  // and refuses to store a mute for them, so the shortcut is not offered.
  const isMutable = !UNMUTABLE_EVENT_TYPES.has(notification.event_type);
  const mentioner = notification.mention?.mentioner?.display_name ?? 'Someone';
  const isGroup = !!notification.mention?.mentioned_group_key;
  const groupKey = notification.mention?.mentioned_group_key;
  const mentionText = isGroup ? `mentioned @${groupKey}` : 'mentioned you';
  const title = isEvent ? notification.subject : `${mentioner} ${mentionText}`;
  const ts = formatRelative(new Date(notification.created_at));
  const preview = isEvent ? notification.body : notification.snippet || '(comment unavailable)';
  const ariaLabel = isEvent
    ? `${notification.subject}, ${ts}${notification.is_read ? '' : ', unread'}`
    : `Mention by ${mentioner}, ${ts}${notification.is_read ? '' : ', unread'}`;
  const isSnoozed = !!notification.snoozed_until;
  const busy = update.isPending || snooze.isPending || mute.isPending;

  function handleNavigate() {
    if (!notification.is_read) {
      update.mutate({ id: notification.id, is_read: true });
    }
    if (isEvent && notification.event_type === 'agent.refused') {
      // A refused or paused agent call (#4814) is about the person's own agent, not
      // a project: open the Agents page, where Pause / Edit scope / Revoke live, with
      // that agent selected (#5110). A row from before the id was carried opens the
      // page with nothing chosen.
      void navigate(
        notification.agent_id
          ? `/agents?agent=${encodeURIComponent(notification.agent_id)}`
          : '/agents',
      );
    } else if (
      isEvent &&
      (notification.event_type === 'timesheet.returned' ||
        notification.event_type === 'timesheet.external_changed')
    ) {
      // Your week was returned (ADR-1495): the reason is the body, and the fix is in your
      // own timesheet, not in a project. The same page shows a week Jira no longer matches.
      // Both subjects name the week (`review.py`), and the page opens on it.
      const week = /week of (\d{4}-\d{2}-\d{2})/.exec(notification.subject ?? '')?.[1];
      void navigate(week ? `/me/timesheet?week=${week}` : '/me/timesheet');
    } else if (isEvent && notification.event_type === 'timesheet.resubmitted') {
      // A returned week came back to you as the manager: the approval queue.
      void navigate('/people?view=timesheets');
    } else if (!notification.project) {
      // No project to link to: either an ADR-0663 account-scoped digest row, or
      // (since #3510) a row whose subject/body/project were redacted because
      // the recipient is no longer a current member of the source project.
      // Every other branch below builds a `/projects/${notification.project}/...`
      // path, which would resolve to the literal string "null" — send the
      // recipient to the app root instead, same as the project.deleted case.
      void navigate('/');
    } else if (isEvent && notification.event_type === 'project.deleted') {
      // The project this row is about was just soft-deleted (issue 1115), so its
      // board/schedule routes 404 (the project queryset filters is_deleted=False).
      // Send the member to the app root instead — their remaining projects and the
      // Trash/restore surface live there — rather than a dead in-project link.
      void navigate('/');
    } else if (isEvent && notification.event_type.startsWith('signal.ceiling_proposal')) {
      // Ceiling-raise proposals (issue 1275) live in a settings section, not a task —
      // deep-link to it so the vote is one click from the inbox (the discovery
      // gap ADR-0104 Amendment B closes). Settings sections are anchors (web-rule 195).
      void navigate(`/projects/${notification.project}/settings#signal-privacy`);
    } else if (isEvent && notification.event_type === 'budget.exceeded') {
      // About the project's cost, which the overview shows (#3016).
      void navigate(`/projects/${notification.project}/overview`);
    } else if (isEvent && notification.event_type.startsWith('risk.')) {
      // About the risk register, not a task (#3016).
      void navigate(`/projects/${notification.project}/risk`);
    } else if (
      isEvent &&
      (notification.event_type === 'sprint.activated' ||
        notification.event_type === 'sprint.closed')
    ) {
      void navigate(reachablePath(`/projects/${notification.project}/sprints`, isPathOff));
    } else if (notification.task_id) {
      // Open the drawer on the lens's own landing view, not a hardcoded Schedule: a
      // Scrum Master clicking a story on their board should stay on the board rather
      // than being teleported onto the CPM Gantt (#2441).
      void navigate(
        reachablePath(
          taskDeepLinkPath(notification.project, notification.task_id, lens),
          isPathOff,
        ),
      );
    } else {
      void navigate(reachablePath(`/projects/${notification.project}/board`, isPathOff));
    }
    onNavigate?.();
  }

  function handleMarkRead() {
    update.mutate({ id: notification.id, is_read: !notification.is_read });
  }

  function handleArchive() {
    update.mutate({ id: notification.id, is_archived: true });
  }

  function handleSnooze(preset: NotificationSnoozePreset, confirmation: string) {
    setSnoozeMenuOpen(false);
    snooze.mutate(
      { id: notification.id, preset },
      { onSuccess: () => toast.success(confirmation) },
    );
  }

  function handleUnsnooze() {
    snooze.mutate(
      { id: notification.id, until: null },
      { onSuccess: () => toast.info('Snooze cleared') },
    );
  }

  function handleMute() {
    const eventType = notification.event_type;
    mute.mutate(
      { eventType, mute: true },
      {
        onSuccess: () => {
          // In-app only (ADR-0216 §2) — email is untouched, hence "in your inbox".
          const offer = (onClick: () => void) =>
            toast.action('Muted in your inbox', { label: 'Undo', ariaLabel: 'Undo mute', onClick });
          offer(whenOnline(() => mute.mutate({ eventType, mute: false }), offer));
        },
      },
    );
  }

  return (
    <article
      aria-label={ariaLabel}
      className="flex flex-col gap-1 p-3 rounded-card border border-neutral-border bg-neutral-surface-raised"
    >
      <button
        type="button"
        onClick={handleNavigate}
        className="flex flex-col gap-1 text-left
          focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none rounded-control"
      >
        <div className="flex items-baseline gap-2 flex-wrap">
          {!notification.is_read && (
            <span
              role="img"
              aria-label="Unread"
              className="inline-block w-2 h-2 rounded-full bg-brand-primary flex-shrink-0"
            />
          )}
          <span className="text-sm font-medium text-neutral-text-primary">{title}</span>
          <span className="text-xs text-neutral-text-secondary tppm-mono ml-auto">{ts}</span>
        </div>
        <p className="text-xs text-neutral-text-secondary line-clamp-2" title={preview}>
          {preview}
        </p>
      </button>
      <div className="flex items-center gap-1 mt-1 flex-wrap">
        <button type="button" onClick={handleMarkRead} disabled={busy} className={actionBtn}>
          {notification.is_read ? 'Mark unread' : 'Mark read'}
        </button>
        {!notification.is_archived && (
          <button type="button" onClick={handleArchive} disabled={busy} className={actionBtn}>
            Archive
          </button>
        )}
        {isSnoozed ? (
          <button type="button" onClick={handleUnsnooze} disabled={busy} className={actionBtn}>
            Un-snooze
          </button>
        ) : (
          <div className="relative">
            <button
              type="button"
              onClick={() => setSnoozeMenuOpen((open) => !open)}
              disabled={busy}
              aria-haspopup="menu"
              aria-expanded={snoozeMenuOpen}
              className={actionBtn}
            >
              Snooze
            </button>
            {snoozeMenuOpen && (
              <div
                role="menu" // dropdown-scroll-ok: fixed SNOOZE_PRESETS, never grows
                aria-label="Snooze options"
                className="absolute left-0 top-full mt-1 z-10 flex flex-col
                  min-w-[8rem] rounded-card border border-neutral-border bg-neutral-surface p-1"
              >
                {SNOOZE_PRESETS.map((p) => (
                  <button
                    key={p.preset}
                    type="button"
                    role="menuitem"
                    onClick={() => handleSnooze(p.preset, p.toast)}
                    disabled={busy}
                    // not a placeholder (rule 122 scope): disabled while the request is pending
                    className="text-xs text-left text-neutral-text-secondary hover:text-neutral-text-primary
                      hover:bg-neutral-surface-raised rounded-control px-2 h-7
                      focus:ring-2 focus:ring-brand-primary focus:ring-inset focus:outline-none
                      disabled:opacity-50"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {/* Mute a *type* — mention rows omit it (you mute a type; a mention is a
            person addressing you). ADR-0216 §2. */}
        {isEvent && isMutable && (
          <button type="button" onClick={handleMute} disabled={busy} className={actionBtn}>
            Mute notifications like this
          </button>
        )}
      </div>
    </article>
  );
}
