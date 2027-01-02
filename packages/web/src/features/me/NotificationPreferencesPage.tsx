/**
 * NotificationPreferencesPage — per-user toggle matrix at
 * /me/settings/notifications/ (ADR-0075 §A.7, #311 frontend phase 4).
 *
 * Per-toggle debounced auto-save (300 ms) — four toggles total in 0.2 so a
 * Save button would be cognitive overhead. The matrix is future-proof for
 * Enterprise channels (Slack DM, Teams DM, SMS) registered against ADR-0049's
 * NOTIFICATION_CHANNELS slot; extra columns appear automatically as the
 * server returns new (event_type, channel) rows.
 */

import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { areaForEvent } from '@/lib/capabilities';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MeSettingsSubNav } from '@/features/me/MeSettingsSubNav';
import {
  type NotificationPreferenceRow,
  useApplyNotificationPreset,
  useNotificationPreferences,
  useUpdateNotificationPreference,
} from '@/hooks/useNotificationPreferences';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import {
  DND_ERROR_ANNOUNCEMENT,
  dndAnnouncement,
  useUpdateNotificationSettings,
} from '@/hooks/useUpdateNotificationSettings';
import { Toggle } from '@/features/settings/components/Toggle';
import {
  describeSchedule,
  formatHour,
  useDigestSchedule,
  useUpdateDigestSchedule,
  WEEKDAY_LABELS,
} from '@/hooks/useDigestSchedule';

const EVENT_LABELS: Record<string, { title: string; example: string }> = {
  mention_individual: {
    title: "When you're @-mentioned individually",
    example: '“@sarah can you take this on?”',
  },
  mention_group: {
    title: "When a group you're in is @-mentioned",
    example: '“@scrum-team please review the spec”',
  },
  // Own-task events (#639) — keys match the WebhookEventType values.
  'task.assigned': {
    title: 'When a task is assigned to you',
    example: 'You become the owner of “Foundation pour”',
  },
  'task.due_date_changed': {
    title: 'When the planned date or deadline of your task changes',
    example: '“Foundation pour” moves to Aug 14',
  },
  'sprint.task_rescheduled': {
    title: 'When a task in your sprint is rescheduled',
    example: '“Foundation pour” in Sprint 4 moves from Aug 7 to Aug 14',
  },
  // Blocked signal (#855) — kept on by the Signal-only preset.
  'task.blocked': {
    title: 'When a task you own is blocked',
    example: 'A teammate flags “Foundation pour” as blocked',
  },
  comment_on_my_task: {
    title: 'When someone comments on your task',
    example: 'A teammate leaves a note on a task you own',
  },
  // Signal-privacy ceiling-raise ratification (issue 1275). Email defaults OFF —
  // the in-app inbox is the discovery surface.
  'signal.ceiling_proposal_opened': {
    title: 'When your team opens a signal-visibility proposal',
    example: 'A proposal to widen velocity visibility opens — vote before it expires',
  },
  'signal.ceiling_proposal_resolved': {
    title: 'When a signal-visibility proposal is resolved',
    example: 'A visibility proposal is ratified, rejected, or expires',
  },
  // Project-delete team notification (#1115). In-app default ON; email opt-in OFF.
  'project.deleted': {
    title: 'When a project you belong to is deleted',
    example: '“Gemini” was deleted — restore it from Trash within the retention window',
  },
  // Stale-task daily nudge (ADR-0200). A daily scan reminds you about your own tasks
  // that have sat in one status past the project's threshold (default 7 days).
  'task.stale': {
    title: 'When a task you own goes stale',
    example: '“Foundation pour” has sat in Review for over a week',
  },
  // Sprint-close carryover reassignment (ADR-0232, #1470). In-app default ON;
  // email opt-in OFF. Tells you when your work is carried across the close→plan seam.
  'task.moved_sprint': {
    title: 'When a task you own is carried to another sprint',
    example: '“Foundation pour” carries from Sprint 7 to Sprint 8 at close',
  },
  // Project config change (#2972). Fires only when a change actually moves or
  // hides work — a lane removed, a column or view hidden, the preset switched.
  // The example names a consequence rather than a setting, because that is the
  // whole difference between this row and "board configuration updated".
  'project.config_changed': {
    title: 'When the board or views you work on are reconfigured',
    example: 'The “QA” lane is removed — your 3 items in it move to “Dev”',
  },
  // Scheduled digests (ADR-0663, #2407) — the only clock-driven rows in the
  // matrix, and the only pair defaulting OFF on both channels. Both are worded as
  // a recurring send rather than an event so the distinction is legible here.
  'program.health_digest': {
    title: 'Weekly program health digest',
    example: 'Sunday evening: which programs are at risk, and what is driving each',
  },
  'resource.overallocation_digest': {
    title: 'Weekly resource overallocation digest',
    example: 'Sunday evening: whose assigned work is over 100% next week, bookings not counted',
  },
  // #4814: one of my agents was refused because it is paused or outside its scope.
  'agent.refused': {
    title: 'When one of your agents is refused',
    example: '“Refused: agent Claude (tppm_ab12cd34) is paused”',
  },
  // #4806: someone booked me over my capacity and accepted the overage with a reason.
  'allocation.overage_accepted': {
    title: 'When you are booked over your capacity',
    example: '“You are booked over capacity on Apollo”',
  },
  // ADR-1495 (#4811): timesheet review by a reporting-line manager.
  'timesheet.returned': {
    title: 'When your timesheet week is returned',
    example: '“Sam Lee returned your week of 2026-11-23”',
  },
  'timesheet.resubmitted': {
    title: 'When a returned week is resubmitted',
    example: '“Alex Kim resubmitted the week of 2026-11-23”',
  },
  // ADR-1813 (#5673): the approved hours stay as they were submitted.
  'timesheet.external_changed': {
    title: 'When Jira no longer matches your approved week',
    example: '“Jira no longer matches your approved week of 2026-11-23”',
  },
  // #1668: read off the schedule recalculation, sent to the task's assignees.
  'task.dependency_slipped': {
    title: 'When work your task depends on slips and moves your task',
    example: '“Wiring” moved later because work it depends on slipped',
  },
  'task.became_critical': {
    title: 'When a task you own moves onto the critical path',
    example: '“Foundation pour” is now on the critical path',
  },
  // ADR-1485 D8: sent to whoever can accept a change to a sprint commitment.
  'sprint.scope_change_requested': {
    title: 'When a change to a sprint commitment awaits your decision',
    example: '“3 commitment changes awaiting your decision in Sprint 4”',
  },
  // Sent to whoever added a task to a running sprint. An ordinary, mutable row.
  'sprint.scope_change_decided': {
    title: 'When a task you added to a sprint is accepted or rejected',
    example: '“A task you added to Sprint 4 was rejected by Sam Lee”',
  },
  // #3016: project-wide events. They also need the matching row in that project's
  // own notification settings, which is off until the member turns it on, so each
  // title says so: an "on" switch here alone sends nothing.
  'risk.opened': {
    title: 'When a risk is logged, in projects where you turned this on',
    example: '“New risk: Crane delay”',
  },
  'risk.escalated': {
    title: 'When a risk’s severity rises, in projects where you turned this on',
    example: '“Risk escalated: Crane delay”',
  },
  'sprint.activated': {
    title: 'When a sprint starts, in projects where you turned this on',
    example: '“Sprint started: Sprint 4”',
  },
  'sprint.closed': {
    title: 'When a sprint closes, in projects where you turned this on',
    example: '“Sprint closed: Sprint 4”',
  },
  'task.overdue': {
    title: 'When your task is overdue, in projects where you turned this on',
    example: '“Overdue: Pour foundation”',
  },
  'task.status_changed': {
    title: 'When a card moves, in projects where you turned this on',
    example: '“Card moves in Harbor Tower”',
  },
  'milestone.reached': {
    title: 'When a milestone is reached, in projects where you turned this on',
    example: '“Milestone reached: Permit approved”',
  },
  'budget.exceeded': {
    title: 'When a project you manage goes over budget and you turned this on there',
    example: '“Over budget: Harbor Tower”',
  },
  'sprint.commitment_at_risk': {
    title: 'When committed work is at risk of missing the sprint end',
    example: '“2 committed tasks at risk of missing the end of Sprint 4”',
  },
};

/**
 * In-app rows the server always writes and refuses to mute (a PATCH to
 * ``enabled: false`` is a 400). Mirrors the API's ``UNMUTABLE_IN_APP_EVENTS``
 * (ADR-1485 D8): a change to a sprint commitment must reach the people who can
 * decide it. Rendered as a disabled, labeled "Always on" cell, not a live switch.
 */
const UNMUTABLE_IN_APP_EVENTS = new Set([
  'sprint.scope_change_requested',
  'sprint.commitment_at_risk',
]);

/** Event types sent on the weekly slot — used to gate the schedule card. */
const DIGEST_EVENT_TYPES = ['program.health_digest', 'resource.overallocation_digest'];

const CHANNEL_LABELS: Record<string, string> = {
  in_app: 'In-app',
  email: 'Email',
};

const DEBOUNCE_MS = 300;
const SAVED_TOAST_MS = 3000;

interface ToggleProps {
  pref: NotificationPreferenceRow;
  onChange: (id: number, enabled: boolean) => void;
}

function PreferenceToggle({ pref, onChange }: ToggleProps) {
  const channelLabel = CHANNEL_LABELS[pref.channel] ?? pref.channel;
  const eventLabel = EVENT_LABELS[pref.event_type]?.title ?? pref.event_type;
  if (pref.channel === 'in_app' && UNMUTABLE_IN_APP_EVENTS.has(pref.event_type)) {
    // Not a switch the user can move: the state is said in text, not color alone.
    return (
      <Toggle
        on
        onChange={() => {}}
        disabled
        onLabel="Always on"
        ariaLabel={`${channelLabel} notifications for ${eventLabel}, always on`}
      />
    );
  }
  // 44×44 outer hit zone (rule 5); inner visual 44×24 switch unchanged.
  return (
    <button
      type="button"
      role="switch"
      aria-checked={pref.enabled}
      aria-label={`${channelLabel} notifications for ${eventLabel}`}
      onClick={() => onChange(pref.id, !pref.enabled)}
      className="inline-flex items-center justify-center w-11 h-11
        focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none rounded-full"
    >
      <span
        aria-hidden="true"
        className={`relative inline-flex items-center w-11 h-6 rounded-full transition-colors
          ${pref.enabled ? 'bg-semantic-on-track' : 'bg-neutral-border'}`}
      >
        <span
          className={`absolute w-4 h-4 rounded-full transition-transform ${
            pref.enabled
              ? 'translate-x-6 bg-neutral-text-inverse'
              : 'translate-x-1 bg-neutral-text-secondary'
          }`}
        />
      </span>
    </button>
  );
}

/**
 * Weekly send-time picker for the ADR-0663 digests.
 *
 * Two native selects rather than a custom popover: this is a low-frequency
 * preference with small, fully-enumerable option sets, and the native control
 * gets keyboard, screen-reader, and mobile-wheel behavior for free. The timezone
 * is shown read-only — it follows the account's timezone preference rather than
 * introducing a second, silently-diverging tz control on this page.
 */
function DigestScheduleCard() {
  const { data, isLoading, error } = useDigestSchedule();
  const updateSchedule = useUpdateDigestSchedule();
  const [announcement, setAnnouncement] = useState('');

  if (isLoading || error || !data) {
    // A failed/pending schedule read must not block the matrix above it — the
    // toggles are independently useful, and the slot has a working server default.
    return null;
  }

  function handleChange(patch: { digest_weekday?: number; digest_hour?: number }) {
    if (!data) return;
    const next = { ...data, ...patch };
    setAnnouncement(describeSchedule(next));
    updateSchedule.mutate(patch, {
      onError: () => setAnnouncement("Couldn't update the digest schedule. Try again."),
    });
  }

  return (
    <section
      aria-label="Digest schedule"
      className="rounded-card border border-neutral-border bg-neutral-surface p-4 flex flex-col gap-3"
    >
      <div>
        <h2 className="text-sm font-semibold text-neutral-text-primary">Digest schedule</h2>
        <p className="text-[13px] text-neutral-text-secondary mt-0.5">
          When your weekly digests are sent. Applies to every digest you turn on below.
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label
            htmlFor="digest-weekday"
            className="text-xs font-medium text-neutral-text-secondary"
          >
            Day
          </label>
          <select
            id="digest-weekday"
            value={data.digest_weekday}
            onChange={(e) => handleChange({ digest_weekday: Number(e.target.value) })}
            className="h-11 min-w-[9rem] rounded-control border border-neutral-border
              bg-neutral-surface px-2 text-sm text-neutral-text-primary
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
          >
            {WEEKDAY_LABELS.map((label, index) => (
              <option key={label} value={index}>
                {label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="digest-hour" className="text-xs font-medium text-neutral-text-secondary">
            Time
          </label>
          <select
            id="digest-hour"
            value={data.digest_hour}
            onChange={(e) => handleChange({ digest_hour: Number(e.target.value) })}
            className="h-11 min-w-[7rem] rounded-control border border-neutral-border
              bg-neutral-surface px-2 text-sm text-neutral-text-primary
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
          >
            {Array.from({ length: 24 }, (_, hour) => (
              <option key={hour} value={hour}>
                {formatHour(hour)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* The visible summary and the sr-only announcement carry the same sentence
          (one source: describeSchedule), so the testid is what keeps a locator
          from matching both under Playwright strict mode. */}
      <p data-testid="digest-schedule-summary" className="text-[12px] text-neutral-text-secondary">
        {describeSchedule(data)}
      </p>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </section>
  );
}

export function NotificationPreferencesPage() {
  const { preferences, isLoading, error } = useNotificationPreferences();
  const updatePreference = useUpdateNotificationPreference();
  const applyPreset = useApplyNotificationPreset();
  const { user } = useCurrentUser();
  const updateDnd = useUpdateNotificationSettings();
  const dnd = user?.dnd_enabled ?? false;
  const [dndAnnounce, setDndAnnounce] = useState('');
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const debounceTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  // #855: a contributor (no admin access anywhere) gets the simplified
  // "Signal-only" card with the full matrix collapsed behind a one-tap escape;
  // admins skip the card and see the matrix directly. `showFullMatrix` is the
  // escape latch — once a contributor opens the grid it stays open for the visit.
  // Strict `=== false`: an absent/loading signal must NOT hide the matrix (an
  // admin whose /auth/me hasn't resolved should still see the full grid).
  const isContributor = user?.can_access_admin_settings === false;
  const [showFullMatrix, setShowFullMatrix] = useState(false);
  const matrixVisible = !isContributor || showFullMatrix;
  // The schedule card only earns its space once a digest is actually on.
  const digestEnabled = preferences.some(
    (p) => DIGEST_EVENT_TYPES.includes(p.event_type) && p.enabled,
  );

  const { off } = useCapabilities();

  // Distinct event_type + channel sets, derived from the preferences list
  // so Enterprise additions (slack_dm, teams_dm, sms) appear automatically.
  const { eventTypes, channels, prefByKey } = useMemo(() => {
    const eventSet = new Set<string>();
    const channelSet = new Set<string>();
    const byKey = new Map<string, NotificationPreferenceRow>();
    for (const p of preferences) {
      // A workspace-off area's rows are hidden, not deleted: the saved choice
      // comes back when the area does (ADR-1460).
      const area = areaForEvent(p.event_type);
      if (area && off.has(area)) continue;
      eventSet.add(p.event_type);
      channelSet.add(p.channel);
      byKey.set(`${p.event_type}:${p.channel}`, p);
    }
    // Deterministic order: OSS event types first (mention_individual then
    // mention_group), then anything else alphabetized, then `trailing` pinned to
    // the bottom. The trailing group exists so the ADR-0663 digests sit together
    // at the foot of the matrix — they are recurring sends on a schedule, not
    // reactions to an event, and interleaving them alphabetically among the event
    // rows would bury that distinction.
    const ordered = (set: Set<string>, primary: string[], trailing: string[] = []) => {
      const out = primary.filter((k) => set.has(k));
      // localeCompare, not compareCodeUnits: this order is consumed by a person
      // reading the matrix, and nothing persists or transmits it. The keys are
      // ASCII snake_case today so the two agree — the choice states which rule
      // applies if that ever stops being true.
      const rest = [...set]
        .filter((k) => !primary.includes(k) && !trailing.includes(k))
        .sort((a, b) => a.localeCompare(b));
      return [...out, ...rest, ...trailing.filter((k) => set.has(k))];
    };
    return {
      eventTypes: ordered(
        eventSet,
        [
          'mention_individual',
          'mention_group',
          'task.assigned',
          'task.due_date_changed',
          'task.blocked',
          'comment_on_my_task',
          'signal.ceiling_proposal_opened',
          'signal.ceiling_proposal_resolved',
          'project.deleted',
          'project.config_changed',
        ],
        DIGEST_EVENT_TYPES,
      ),
      channels: ordered(channelSet, ['in_app', 'email']),
      prefByKey: byKey,
    };
  }, [preferences, off]);

  function scheduleUpdate(id: number, enabled: boolean) {
    const existing = debounceTimers.current.get(id);
    if (existing) clearTimeout(existing);
    const handle = setTimeout(() => {
      updatePreference.mutate(
        { id, enabled },
        {
          onSuccess: () => setSavedAt(Date.now()),
        },
      );
      debounceTimers.current.delete(id);
    }, DEBOUNCE_MS);
    debounceTimers.current.set(id, handle);
  }

  // Do Not Disturb is an instant-toggle (rule 217 carve-out): a single optimistic
  // PATCH, no save bar. The switch and the bell's muted glyph flip immediately
  // (the hook writes the ['current-user'] cache); the announcement is optimistic
  // and only overridden on a write failure (the hook also reverts the value).
  function handleToggleDnd(next: boolean) {
    setDndAnnounce(dndAnnouncement(next));
    updateDnd.mutate(next, {
      onError: () => setDndAnnounce(DND_ERROR_ANNOUNCEMENT),
    });
  }

  // Auto-dismiss the "Saved" indicator after 3 s.
  useEffect(() => {
    if (savedAt == null) return;
    const handle = setTimeout(() => setSavedAt(null), SAVED_TOAST_MS);
    return () => clearTimeout(handle);
  }, [savedAt]);

  // Clear any pending timers if the component unmounts mid-debounce.
  useEffect(() => {
    const timers = debounceTimers.current;
    return () => {
      timers.forEach((handle) => clearTimeout(handle));
      timers.clear();
    };
  }, []);

  if (isLoading) {
    return (
      <section
        role="status"
        aria-busy="true"
        aria-label="Loading notification preferences"
        className="p-6"
      >
        <h1 className="sr-only">Notification preferences</h1>
        <div className="h-8 w-64 rounded-card bg-neutral-surface-raised motion-safe:animate-pulse mb-4" />
        <div className="h-40 rounded-card border border-neutral-border bg-neutral-surface-raised motion-safe:animate-pulse" />
      </section>
    );
  }

  if (error) {
    return (
      <div className="p-6">
        <h1 className="mb-2 text-lg font-semibold text-neutral-text-primary">
          Notification preferences
        </h1>
        <p role="alert" className="text-sm text-semantic-critical">
          Couldn&apos;t load preferences.{' '}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="text-brand-primary underline-offset-2 hover:underline"
          >
            Reload
          </button>
        </p>
      </div>
    );
  }

  return (
    <section
      aria-label="Notification preferences"
      className="flex flex-col gap-4 p-6 max-w-3xl mx-auto"
    >
      <header className="flex flex-col gap-2">
        <div>
          <h1 className="text-lg font-semibold text-neutral-text-primary">
            Notification preferences
          </h1>
          <p className="text-sm text-neutral-text-secondary">
            Choose how you&apos;re notified about your work.
          </p>
        </div>
        <MeSettingsSubNav />
      </header>

      {/* Do Not Disturb (#1707) — the coarse master switch, above the per-event
          matrix. Instant-toggle; pauses only the transient channels. */}
      <section data-settings-field="Do Not Disturb"
        aria-label="Do Not Disturb"
        className="rounded-card border border-neutral-border bg-neutral-surface p-4 flex flex-col gap-2"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-neutral-text-primary">Do Not Disturb</h2>
            <p className="text-[13px] text-neutral-text-secondary mt-0.5">
              Pause notification emails and push. Your in-app inbox still receives everything.
            </p>
          </div>
          <Toggle
            on={dnd}
            onChange={handleToggleDnd}
            onLabel="On"
            offLabel="Off"
            ariaLabel="Do Not Disturb"
          />
        </div>
        <p className="text-[12px] text-neutral-text-secondary">
          Blockers and critical schedule alerts always come through.
        </p>
        <p role="status" aria-live="polite" className="sr-only">
          {dndAnnounce}
        </p>
      </section>

      {/* Digest schedule (ADR-0663, #2407). Rendered only once a digest is
          actually enabled: a send-time picker for a digest nobody subscribed to
          is a control with no effect, which is the exact defect #2404 fixed on
          the rollup KPI toggles. */}
      {digestEnabled && <DigestScheduleCard />}

      {/* Signal-only card (#855) — contributors only. The full matrix stays
          collapsed behind the escape until they ask for it. */}
      {isContributor && (
        <section
          aria-label="Signal-only notifications"
          className="rounded-card border border-brand-primary/40 bg-brand-primary/5 p-4 flex flex-col gap-3"
        >
          <div>
            <h2 className="text-sm font-semibold text-neutral-text-primary">Signal-only</h2>
            <p className="text-sm text-neutral-text-secondary mt-0.5">
              Signal-only keeps you to blocked work, deadline changes and @mentions, plus risk and
              sprint notices for any project where you turn them on. Everything else stays quiet.
            </p>
            {/* Visible, not a title tooltip: silence has to read as intent (#1137). Stated
                from the saved cells, because email for blockers is a per-user opt-in. */}
            {prefByKey.get('task.blocked:in_app')?.enabled && (
              <p className="text-[13px] text-neutral-text-secondary mt-1">
                {prefByKey.get('task.blocked:email')?.enabled
                  ? 'Blocker alerts are also emailed to you.'
                  : 'Blocker alerts are in-app only, not emailed, to protect your focus.'}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() =>
                applyPreset.mutate('signal_only', { onSuccess: () => setSavedAt(Date.now()) })
              }
              disabled={applyPreset.isPending}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="h-9 px-3 rounded-control text-sm font-medium bg-brand-primary text-neutral-text-inverse
                hover:bg-brand-primary-dark disabled:opacity-60 disabled:cursor-progress
                focus:outline-none focus:ring-2 focus:ring-brand-primary
                focus:ring-offset-1"
            >
              {applyPreset.isPending ? 'Applying…' : 'Use signal-only'}
            </button>
            <button
              type="button"
              onClick={() => setShowFullMatrix((v) => !v)}
              aria-expanded={showFullMatrix}
              className="h-9 px-2 rounded-control text-sm font-medium text-brand-primary
                hover:underline focus:outline-none focus:ring-2
                focus:ring-brand-primary focus:ring-offset-1"
            >
              {showFullMatrix ? 'Hide notification types' : 'Show all notification types'}
            </button>
          </div>
          {/* The reduced view is focus, not demotion: a lead on a new account can take
              the full defaults back in one step (#1137). */}
          <p className="text-[13px] text-neutral-text-secondary">
            Team lead or admin?{' '}
            <button
              type="button"
              onClick={() =>
                applyPreset.mutate('everything', {
                  onSuccess: () => {
                    setShowFullMatrix(true);
                    setSavedAt(Date.now());
                  },
                })
              }
              disabled={applyPreset.isPending}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="rounded-control font-medium text-brand-primary underline underline-offset-2
                disabled:opacity-60 disabled:cursor-progress focus:outline-none focus:ring-2
                focus:ring-brand-primary focus:ring-offset-1"
            >
              Switch to full settings
            </button>{' '}
            to reset all your notification choices to the recommended defaults.
          </p>
        </section>
      )}

      {/* Desktop matrix (≥ md): one row per event_type, one column per channel. */}
      {matrixVisible && (
        <>
          <div className="hidden md:block border border-neutral-border rounded-card">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-neutral-border">
                  <th
                    scope="col"
                    className="text-left text-xs font-medium uppercase tracking-wide text-neutral-text-secondary px-4 py-2"
                  >
                    Event
                  </th>
                  {channels.map((ch) => (
                    <th
                      key={ch}
                      scope="col"
                      className="text-center text-xs font-medium uppercase tracking-wide text-neutral-text-secondary px-4 py-2 w-32"
                    >
                      {CHANNEL_LABELS[ch] ?? ch}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {eventTypes.map((evt) => {
                  const meta = EVENT_LABELS[evt];
                  return (
                    <tr key={evt} className="border-b border-neutral-border last:border-b-0">
                      <th scope="row" className="text-left px-4 py-3 align-top">
                        <div className="text-sm text-neutral-text-primary font-medium">
                          {meta?.title ?? evt}
                        </div>
                        {meta?.example && (
                          <div className="text-xs text-neutral-text-secondary mt-0.5">
                            {meta.example}
                          </div>
                        )}
                      </th>
                      {channels.map((ch) => {
                        const pref = prefByKey.get(`${evt}:${ch}`);
                        if (!pref) {
                          return (
                            <td
                              key={ch}
                              className="text-center px-4 py-3 text-xs text-neutral-text-disabled"
                            >
                              —
                            </td>
                          );
                        }
                        return (
                          <td key={ch} className="text-center px-4 py-3">
                            <PreferenceToggle pref={pref} onChange={scheduleUpdate} />
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile stack (< md): per-event section with channel sub-rows. */}
          <div className="md:hidden flex flex-col gap-4">
            {eventTypes.map((evt) => {
              const meta = EVENT_LABELS[evt];
              return (
                <section
                  key={evt}
                  aria-labelledby={`pref-event-${evt}`}
                  className="border border-neutral-border rounded-card p-3"
                >
                  <h2
                    id={`pref-event-${evt}`}
                    className="text-sm font-medium text-neutral-text-primary"
                  >
                    {meta?.title ?? evt}
                  </h2>
                  {meta?.example && (
                    <p className="text-xs text-neutral-text-secondary mt-0.5">{meta.example}</p>
                  )}
                  <div className="flex flex-col gap-2 mt-3">
                    {channels.map((ch) => {
                      const pref = prefByKey.get(`${evt}:${ch}`);
                      if (!pref) return null;
                      return (
                        <div key={ch} className="flex items-center justify-between">
                          <span className="text-sm text-neutral-text-primary">
                            {CHANNEL_LABELS[ch] ?? ch}
                          </span>
                          <PreferenceToggle pref={pref} onChange={scheduleUpdate} />
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}

      <p aria-live="polite" className="text-xs text-neutral-text-secondary">
        {applyPreset.isError
          ? 'Couldn’t apply the preset. Try again.'
          : savedAt != null
            ? 'Saved.'
            : updatePreference.isError
              ? 'Couldn’t save preference. Try again.'
              : 'Changes save automatically.'}
      </p>
    </section>
  );
}
