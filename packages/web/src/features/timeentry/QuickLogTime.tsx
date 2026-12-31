/**
 * Global "Log time" quick-log popover for the TopBar right cluster (issue 1416,
 * ADR-0185 §C, Pattern C).
 *
 * The app-wide entry point for logging effort from *anywhere* — not only a My
 * Work task row (#1234) or a running timer (#1415). A contributor opens the
 * popover, picks a task, taps a duration preset (or types one), and logs — the
 * "under 30 seconds" path. Reuses the shared `useCreateTimeEntry` mutation, so
 * the success + Undo toast is identical across every capture surface.
 *
 * The picker's primary source is the caller's **assigned** work (`useMyWork`),
 * the fast common case. But a contributor often helps on a task they aren't
 * assigned to, and an assigned-only list is a dead end for that ad-hoc work
 * (#2174). So once the query is long enough, the picker *also* searches every
 * task in the caller's projects (`/me/search/?type=task`, membership-scoped —
 * ADR-0508 D4) and merges those matches in, deduped against the assigned list.
 * The empty state names that fallback so it is never a dead end.
 *
 * The popover is focus-trapped (WCAG 2.4.3 / 2.1.2): Tab cycles within, Escape
 * closes and restores focus to the trigger, and the whole thing is a `dialog`.
 * Enter anywhere in the form logs (the form's submit), matching the design's
 * "↵ to log" affordance.
 *
 * Below `md` the identical form renders inside the shared mobile `BottomSheet`
 * instead of the anchored popover (#1770) — the desktop popover's `w-[360px]`
 * would overflow a phone and its outside-click dismissal fights touch. The sheet
 * owns its own focus trap, so the popover's trap is engaged only on desktop; the
 * roving-focus lookup is scoped to the shared `<form>` element rather than the
 * shell so it works under either surface.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useMyWork, type MyWorkTask } from '@/hooks/useMyWork';
import { useOmniSearch } from '@/hooks/useOmniSearch';
import { useCreateTimeEntry } from '@/hooks/useCreateTimeEntry';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { formatLoggedMinutes } from '@/lib/formatElapsed';
import { localTodayIso } from '@/lib/localDate';
import { ClockIcon } from '@/components/Icons';
import { parseDurationToMinutes } from './durationInput';

// Always mounted (#1770): icon-only below md, icon + "Log time" label from md up.
// Mobile opens a bottom sheet; desktop opens the anchored popover. `h-11` (44px)
// below md meets the mobile touch-target floor — matching the responsive shrink
// its TopBar siblings use (TimerChip/NotificationBell) — then `md:h-8` on desktop.
const TRIGGER =
  'inline-flex shrink-0 items-center gap-1 h-11 md:h-8 px-2.5 rounded-control border border-chrome-border/15 text-sm font-medium text-chrome-text-primary hover:bg-neutral-text-primary/5 focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface';

// `h-11` (44px) below md meets the mobile touch-target floor (rule 5); `md:h-9`
// keeps the compact desktop popover density (#1800).
const INPUT =
  'h-11 md:h-9 px-3 rounded-control border border-neutral-border bg-neutral-surface text-sm text-neutral-text-primary placeholder:text-neutral-text-secondary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1';

/** Duration presets — the design's 15m / 30m / 1h / 2h chip row. */
const PRESETS: { label: string; minutes: number }[] = [
  { label: '15m', minutes: 15 },
  { label: '30m', minutes: 30 },
  { label: '1h', minutes: 60 },
  { label: '2h', minutes: 120 },
];

const DEFAULT_MINUTES = 60;

/** Minimum query length before the project-wide task search fires — mirrors the
 *  omni-search endpoint's 2-char floor so a single keystroke never searches. */
const SEARCH_MIN_Q = 2;

/**
 * A loggable task in the picker, normalized across its two sources: the caller's
 * assigned work (`MyWorkTask`) and the membership-scoped project search
 * (`OmniSearchResult`). `shortId` is null for a search hit (the omni-search row
 * carries only the title), so the row renders the mono id only when present.
 *
 * `shortId` here is the server-formatted display reference (`qualified_id` ??
 * `short_id_display`), never the raw hex `short_id` (#2671) — the raw value
 * used to leak both into this label AND into the search predicate below, so
 * typing a task's actual number (e.g. "42") never matched, because the filter
 * was matching against the hex encoding of that number instead.
 */
interface LogCandidate {
  id: string;
  shortId: string | null;
  name: string;
  projectName: string | null;
}

function candidateFromMyWork(task: MyWorkTask): LogCandidate {
  return {
    id: task.id,
    shortId: task.qualified_id ?? task.short_id_display ?? task.short_id,
    name: task.name,
    projectName: task.project_name,
  };
}

/** Display label for the success/Undo toast — the short id when we have it. */
function candidateLabel(c: LogCandidate): string {
  return c.shortId ? `${c.shortId} · ${c.name}` : c.name;
}

interface QuickLogTimeProps {
  /**
   * Render only the form, open from mount, inside a surface that owns focus and
   * dismissal (the ⌘K palette in shell v2, which has no top-bar Log time button).
   */
  inline?: boolean;
  /** The inline form was canceled or submitted. */
  onDone?: () => void;
}

export function QuickLogTime({ inline = false, onDone }: QuickLogTimeProps = {}) {
  const [open, setOpenState] = useState(inline);
  // An inline form has no popover to close: closing it tells the host surface instead.
  const setOpen = useCallback(
    (next: boolean) => {
      if (!inline) setOpenState(next);
      else if (!next) onDone?.();
    },
    [inline, onDone],
  );
  const searchRef = useRef<HTMLInputElement>(null);
  // Deferred a tick: the host's focus trap records where to return on close in its own
  // mount effect, which runs after this child's, and must see the control that opened it.
  useEffect(() => {
    if (!inline) return undefined;
    const id = window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [inline]);
  const isMobile = useBreakpoint() === 'sm';
  const headingId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The shared form element — the roving-focus lookup scopes to this, not the
  // shell, so it resolves under both the desktop popover and the mobile sheet.
  const formRef = useRef<HTMLFormElement>(null);
  const { data } = useMyWork();
  const createEntry = useCreateTimeEntry();

  // Desktop popover owns its focus trap; on mobile the BottomSheet owns it, so
  // the popover trap is engaged only when the popover is the surface in play.
  // `createEntry.isPending` is the focusKey (web-rule 362): `canLog` folds it in
  // and disables the Log button, so the pressed control is blurred to <body>.
  const popoverRef = useFocusTrap<HTMLDivElement>(
    open && !isMobile && !inline,
    () => setOpen(false),
    createEntry.isPending,
  );

  const [query, setQuery] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [minutes, setMinutes] = useState<number>(DEFAULT_MINUTES);
  const [manualText, setManualText] = useState('');
  const [entryDate, setEntryDate] = useState(localTodayIso());
  const [note, setNote] = useState('');

  // Mounted globally in the TopBar, this fires on every route — so it must
  // tolerate an unexpected `/me/work/` payload (API skew, partial outage) and
  // render "no tasks" rather than tear down the whole app via the root error
  // boundary. `p?.results ?? []` guards a page that isn't the paginated shape.
  // Exclude phases (issue #1754, ADR-0293) BEFORE the query filter, so a
  // phase is never selectable, roving-focusable, or the default selection —
  // a phase can't be assigned in the first place (`assignee_on_phase`, #1753),
  // so this is defense-in-depth for the interim / a legacy payload.
  const tasks = useMemo(
    () =>
      (data?.pages ?? [])
        .flatMap((p) => p?.results ?? [])
        .filter((t) => !t.is_phase)
        .map(candidateFromMyWork),
    [data],
  );

  const trimmedQuery = query.trim();
  const searchActive = open && trimmedQuery.length >= SEARCH_MIN_Q;
  // Fall back to a membership-scoped search across every task in the caller's
  // projects, so ad-hoc work on an unassigned task is loggable (#2174). Gated on
  // the popover being open + a ≥2-char query; the hook debounces internally.
  const { data: searchHits, isFetching: searchFetching } = useOmniSearch(
    trimmedQuery,
    searchActive,
    'task',
  );

  const assignedFiltered = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    if (!q) return tasks;
    return tasks.filter(
      (t) => t.name.toLowerCase().includes(q) || (t.shortId ?? '').toLowerCase().includes(q),
    );
  }, [tasks, trimmedQuery]);

  // Merge assigned matches with the project-search hits the caller isn't assigned
  // to (deduped by id — an assigned task also returned by search shows once).
  const filtered = useMemo(() => {
    if (!searchActive) return assignedFiltered;
    const seen = new Set(assignedFiltered.map((c) => c.id));
    const extra: LogCandidate[] = (searchHits ?? [])
      .filter((r) => !seen.has(r.id))
      .map((r) => ({
        id: r.id,
        shortId: null,
        name: r.title,
        projectName: r.project_name,
      }));
    return [...assignedFiltered, ...extra];
  }, [assignedFiltered, searchHits, searchActive]);

  // Re-seat the form to its defaults each time the popover opens so a prior
  // half-filled session never leaks into the next quick-log.
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setMinutes(DEFAULT_MINUTES);
    setManualText('');
    setEntryDate(localTodayIso());
    setNote('');
  }, [open]);

  // Default the selection to the first candidate once the list is available. An
  // assigned selection persists across query typing (so filtering doesn't drop it);
  // a search-only selection persists only while it is still in view.
  useEffect(() => {
    if (!open) return;
    const stillValid =
      selectedTaskId !== null &&
      (tasks.some((t) => t.id === selectedTaskId) || filtered.some((t) => t.id === selectedTaskId));
    if (stillValid) return;
    setSelectedTaskId(filtered[0]?.id ?? tasks[0]?.id ?? null);
  }, [open, tasks, filtered, selectedTaskId]);

  // Close on an outside click (the focus trap already handles Escape). Desktop
  // popover only — on mobile the BottomSheet's scrim owns dismissal.
  useEffect(() => {
    if (!open || isMobile || inline) return undefined;
    function onMouseDown(e: MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open, isMobile, inline, setOpen]);

  // Restore focus to the trigger when the mobile sheet closes (WCAG 2.4.3). The
  // desktop popover gets this from `useFocusTrap`; the shared BottomSheet leaves
  // close-side restoration to the caller, so the mobile path must do it itself to
  // stay symmetric — otherwise focus drops to <body> after submit/cancel/scrim.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open && isMobile) triggerRef.current?.focus();
    wasOpen.current = open;
  }, [open, isMobile]);

  const selectedTask =
    filtered.find((t) => t.id === selectedTaskId) ??
    tasks.find((t) => t.id === selectedTaskId) ??
    null;
  // A half-typed manual value keeps `minutes` at its previous (valid) figure, so
  // the enabled state and the submit guard must both consult `manualInvalid` —
  // otherwise the button would log a stale duration the user never typed.
  const manualInvalid = manualText.trim() !== '' && parseDurationToMinutes(manualText) === null;
  const activePreset = manualText.trim() === '' ? minutes : null;
  const canLog = selectedTask !== null && minutes > 0 && !manualInvalid && !createEntry.isPending;
  const selectionInFiltered = filtered.some((t) => t.id === selectedTaskId);

  // Empty-picker guidance — always names the path forward so quick-log is never a
  // dead end for ad-hoc work (#2174).
  const emptyMessage =
    searchActive && searchFetching
      ? 'Searching your projects…'
      : trimmedQuery.length >= SEARCH_MIN_Q
        ? `No tasks match “${trimmedQuery}” in your projects.`
        : tasks.length === 0
          ? 'No assigned tasks yet — search above to log against any task in your projects.'
          : `No assigned task matches “${trimmedQuery}”. Keep typing to search all your projects.`;

  function selectPreset(m: number) {
    setMinutes(m);
    setManualText('');
  }

  function onManualChange(value: string) {
    setManualText(value);
    const parsed = parseDurationToMinutes(value);
    if (parsed !== null) setMinutes(parsed);
  }

  /** Arrow-key roving selection across the (filtered) task list, so the radio
   *  group honors the ARIA radio keyboard contract, not just its roles. */
  function onTaskKeyDown(e: ReactKeyboardEvent) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (filtered.length === 0) return;
    e.preventDefault();
    const idx = filtered.findIndex((t) => t.id === selectedTaskId);
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    const next = filtered[(idx + delta + filtered.length) % filtered.length];
    setSelectedTaskId(next.id);
    // Move focus to the newly-selected radio to match the roving-tabindex model.
    const container = formRef.current;
    container?.querySelector<HTMLElement>(`[data-task-id="${next.id}"]`)?.focus();
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canLog || !selectedTask) return;
    createEntry.mutate({
      taskId: selectedTask.id,
      taskLabel: candidateLabel(selectedTask),
      minutes,
      entryDate,
      note: note.trim() || undefined,
    });
    setOpen(false);
  }

  const formBody = (
    <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-sm font-semibold text-neutral-text-primary">
        Log time
      </h2>

      {/* Task picker — assigned work first, with a project-wide search fallback. */}
      <div className="flex flex-col gap-1.5">
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-neutral-text-secondary">Task</span>
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search your tasks or projects"
            aria-label="Search your tasks or projects"
            ref={searchRef}
            className={INPUT}
          />
        </label>
        {filtered.length === 0 ? (
          // Never a dead end (#2174): the copy always names the path forward —
          // keep typing to reach the project-wide search, or (no assigned work)
          // search to log against any task in the caller's projects.
          <p
            role="status"
            aria-live="polite"
            className="px-1 py-2 text-xs text-neutral-text-secondary"
          >
            {emptyMessage}
          </p>
        ) : (
          <ul
            role="radiogroup"
            aria-label="Select a task"
            onKeyDown={onTaskKeyDown}
            className="max-h-40 overflow-y-auto rounded-control border border-neutral-border"
          >
            {filtered.map((t) => {
              const selected = t.id === selectedTaskId;
              // Roving tabindex: only the selected radio is tabbable; if the
              // selection has been filtered out of view, the first visible
              // item takes the tab stop so keyboard entry is never stranded.
              const roving = selected || (!selectionInFiltered && t.id === filtered[0]?.id);
              return (
                <li key={t.id} role="none">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={roving ? 0 : -1}
                    data-task-id={t.id}
                    onClick={() => setSelectedTaskId(t.id)}
                    className={`flex min-h-11 md:min-h-0 w-full flex-col justify-center gap-0.5 px-2 py-1.5 text-left focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary ${
                      selected ? 'bg-brand-primary/10' : 'hover:bg-neutral-surface-raised'
                    }`}
                  >
                    <span className="truncate text-sm text-neutral-text-primary">
                      {t.shortId && (
                        <>
                          <span className="tppm-mono text-xs text-neutral-text-secondary">
                            {t.shortId}
                          </span>{' '}
                        </>
                      )}
                      {t.name}
                    </span>
                    {t.projectName && (
                      <span className="truncate text-xs text-neutral-text-secondary">
                        {t.projectName}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Duration — preset chips + manual entry. */}
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-neutral-text-secondary" id="quicklog-duration">
          Duration
        </span>
        <div className="flex items-center gap-1.5" role="group" aria-labelledby="quicklog-duration">
          {PRESETS.map((p) => (
            <button
              key={p.minutes}
              type="button"
              aria-pressed={activePreset === p.minutes}
              onClick={() => selectPreset(p.minutes)}
              className={`h-11 md:h-8 flex-1 rounded-control border text-sm font-medium focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 ${
                activePreset === p.minutes
                  ? 'border-brand-primary bg-brand-primary/10 text-brand-primary'
                  : 'border-neutral-border text-neutral-text-primary hover:border-brand-primary/40'
              }`}
            >
              {p.label}
            </button>
          ))}
          <input
            type="text"
            inputMode="numeric"
            value={manualText}
            onChange={(e) => onManualChange(e.target.value)}
            placeholder="1:30"
            aria-label="Custom duration (h:mm or minutes)"
            aria-invalid={manualInvalid}
            className={`tppm-mono h-11 md:h-8 w-16 rounded-control border bg-neutral-surface px-2 text-center text-sm text-neutral-text-primary placeholder:text-neutral-text-secondary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 ${
              manualInvalid ? 'border-semantic-critical' : 'border-neutral-border'
            }`}
          />
        </div>
        {manualInvalid && (
          <p role="alert" className="text-xs text-semantic-critical">
            Enter a duration like “1:30”, “90”, or “1.5”.
          </p>
        )}
      </div>

      {/* Date — defaults to today; no future entries (server enforces too). */}
      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-neutral-text-secondary">Date</span>
        <input
          type="date"
          value={entryDate}
          max={localTodayIso()}
          onChange={(e) => setEntryDate(e.target.value)}
          className={`${INPUT} tppm-mono`}
        />
      </label>

      {/* Note — optional. */}
      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-neutral-text-secondary">Note</span>
        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={500}
          placeholder="Optional"
          className={INPUT}
        />
      </label>

      {/* Footer — below md the actions stack full-width (Log primary, bottom-most
          and thumb-reachable) so the primary capture action can never be clipped
          off the phone's right edge (#1800); from md up they revert to the
          compact right-aligned popover row. */}
      <div className="flex flex-col gap-2 pt-1 md:flex-row md:items-center md:justify-end">
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="h-11 w-full rounded-control border border-neutral-border px-4 text-sm font-medium text-neutral-text-secondary hover:text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 md:h-9 md:w-auto"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={!canLog}
          // not a placeholder (rule 122 scope): disabled while the request is pending, or until the required input is provided
          className="h-11 w-full rounded-control bg-brand-primary px-4 text-sm font-medium text-neutral-text-inverse hover:bg-brand-primary-dark focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50 md:h-9 md:w-auto"
        >
          Log {formatLoggedMinutes(minutes)}
        </button>
      </div>
    </form>
  );

  if (inline) return formBody;

  return (
    <>
      <div ref={wrapperRef} className="relative shrink-0">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen(!open)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label="Log time"
          className={TRIGGER}
        >
          <ClockIcon aria-hidden="true" />
          <span className="hidden md:inline">Log time</span>
        </button>

        {/* Desktop: anchored popover with its own focus trap (engaged only here). */}
        {open && !isMobile && (
          <div
            ref={popoverRef}
            role="dialog"
            aria-labelledby={headingId}
            tabIndex={-1}
            className="absolute right-0 top-full mt-1 z-[51] w-[360px] rounded-card border border-neutral-border bg-neutral-surface p-4 shadow-pop"
          >
            {formBody}
          </div>
        )}
      </div>

      {/* Mobile: the identical form inside the shared bottom sheet, which owns its
          scrim dismiss and focus trap. `size="full"` keeps the form usable above
          the software keyboard; the sheet self-gates to below-md via mobileOnly. */}
      {isMobile && (
        <BottomSheet isOpen={open} onClose={() => setOpen(false)} titleId={headingId} size="full">
          <div className="px-4 pb-[env(safe-area-inset-bottom)]">{formBody}</div>
        </BottomSheet>
      )}
    </>
  );
}
