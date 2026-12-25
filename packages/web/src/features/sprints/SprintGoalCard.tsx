import { useEffect, useRef, useState } from 'react';
import type { ApiSprint } from '@/types';
import { useSprintMutations } from '@/hooks/useSprints';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { Button } from '@/components/Button';
import { formatDateRange, sprintDayOf } from './sprintMath';
import { CheckIcon } from '@/components/Icons';

interface Props {
  sprint: ApiSprint;
  projectId: string;
  /**
   * Whether the current viewer may edit the goal inline. Render-gate only —
   * the API independently enforces write permission. Matches the board
   * SprintPanel's SCHEDULER+ inline-edit posture (passed from SprintsView's
   * ``useCanManageScope``). When false the card is a read-only banner.
   */
  canEdit?: boolean;
  /**
   * Heading label. Defaults to "<iteration label> Goal" (e.g. "Sprint Goal",
   * "Iteration Goal") derived from the project's configurable iteration
   * terminology (ADR-0111, #862); the PLANNED-state planning bridge (#866)
   * passes "Draft sprint goal" since the goal is still being shaped.
   */
  heading?: string;
}

/** The three "good sprint goal" heuristics surfaced as live, advisory hints. */
export interface GoalQuality {
  /** Reads as an outcome, not a checklist of tasks. */
  outcome: boolean;
  /** One focused theme rather than several stitched together. */
  single: boolean;
  /** Carries a cue for how you'd know it's met. */
  measurable: boolean;
}

/**
 * Score a goal draft against the three good-goal heuristics (DA-15).
 *
 * These are deliberately *soft nudges*, not validation — a goal that fails one
 * still saves. They exist to coach the writer toward an outcome statement (the
 * Scrum-Guide framing the Agile Coach persona cares about), which is why the
 * editor never blocks Save on them. Heuristics, not parsing: cheap and
 * forgiving on purpose.
 */
/**
 * Vocabulary that reads as a verifiable outcome ("…so that checkout passes",
 * "signed off", "end-to-end"). Held as data rather than one long inline
 * alternation: the list is the thing that gets edited, and a 20-branch literal
 * is unreadable at the call site (S5843). Entries are regex fragments, so the
 * few that need optional punctuation keep it (`end[- ]to[- ]end`).
 *
 * Order matters only for the multi-word entries: "so that" precedes "so" so the
 * longer phrase wins the alternation. Word boundaries are applied once, around
 * the whole group, exactly as the previous single literal did.
 */
const MEASURABLE_TERMS = [
  'so that',
  'so',
  'can',
  'without',
  'proven',
  'prove',
  'demo',
  'demos',
  'demonstrate',
  'ready',
  'pass',
  'passes',
  'passed',
  'verified',
  'verify',
  'live',
  'end[- ]to[- ]end',
  'under',
  'within',
  'complete',
  'completed',
  'signed[- ]?off',
  'met',
];
const MEASURABLE_TERMS_RE = new RegExp(String.raw`\b(${MEASURABLE_TERMS.join('|')})\b`);

export function evaluateSprintGoal(raw: string): GoalQuality {
  const text = raw.trim();
  if (text.length < 8) return { outcome: false, single: false, measurable: false };
  const lower = text.toLowerCase();
  // `[^\S\n]*` (horizontal whitespace only) rather than `\s*` after the `(^|\n)`
  // line-start: `\s` matches `\n` too, so `\n|\s*` overlap makes the match
  // ambiguous and backtrack super-linearly (S5852). A list marker is indented
  // with spaces/tabs on its own line, never across a newline, so this is
  // behavior-equivalent.
  const hasBullets = /(?:^|\n)[^\S\n]*[-*•]/.test(raw) || /(?:^|\n)[^\S\n]*\d+[.)]/.test(raw);
  const andCount = (lower.match(/\band\b/g) ?? []).length;
  const sentenceBreaks = (text.match(/[.;]/g) ?? []).length;
  const outcome = !hasBullets && andCount <= 1 && text.length >= 12;
  const single = sentenceBreaks <= 1 && andCount <= 1 && !hasBullets;
  const measurable = /\d/.test(text) || MEASURABLE_TERMS_RE.test(lower);
  return { outcome, single, measurable };
}

const HINTS: { key: keyof GoalQuality; label: string }[] = [
  { key: 'outcome', label: 'Describes an outcome, not a checklist' },
  { key: 'single', label: 'Single, focused theme' },
  { key: 'measurable', label: "Has a way to know it's met" },
];

/**
 * "Sprint goal" card — the left column of the SprintsView two-column grid.
 *
 * Two states (DA-15, #920):
 *  - **Banner** (read): the goal narrative, the SP-id chip, an Edit affordance
 *    (when ``canEdit``), and the metadata row (window, day-N-of-M, tasks,
 *    points). Numerics use ``.tppm-mono`` per web CLAUDE.md rule 8c.
 *  - **Editor** (inline): a textarea bound to a draft plus the three live
 *    good-goal hints, saved through ``updateSprint``. The goal is the team's
 *    commitment artifact, so editing happens in-place in the workspace rather
 *    than only inside the full Plan-sprint modal.
 */
export function SprintGoalCard({ sprint, projectId, canEdit = false, heading }: Props) {
  const itl = useIterationLabel(projectId);
  const showDayOf = sprint.state === 'ACTIVE';
  const { day, total } = sprintDayOf(sprint.start_date, sprint.finish_date);
  // null = no commitment snapshot yet; render a dash, not a "0" that contradicts
  // the points chip beside it.
  const taskCount = sprint.committed_task_count;
  const points = sprint.committed_points;

  const { updateSprint } = useSprintMutations(projectId);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(sprint.goal ?? '');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Re-seed the draft whenever we enter edit mode or the saved goal changes
  // underneath us (e.g. another writer updates it live).
  useEffect(() => {
    if (editing) setDraft(sprint.goal ?? '');
  }, [editing, sprint.goal]);

  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  const quality = evaluateSprintGoal(draft);
  const trimmed = draft.trim();
  const dirty = trimmed !== (sprint.goal ?? '').trim();
  const canSave = dirty && !updateSprint.isPending;

  function handleSave() {
    if (!canSave) return;
    updateSprint.mutate(
      { sprintId: sprint.id, payload: { goal: trimmed } },
      { onSuccess: () => setEditing(false) },
    );
  }

  function handleCancel() {
    setDraft(sprint.goal ?? '');
    setEditing(false);
  }

  return (
    <section
      aria-labelledby="sprint-goal-heading"
      className="rounded-card border border-neutral-border bg-neutral-surface p-4 flex flex-col gap-3"
    >
      <div className="flex items-center gap-3">
        <h2
          id="sprint-goal-heading"
          className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary"
        >
          {heading ?? `${itl.singular} Goal`}
        </h2>
        <span
          role="img"
          className="tppm-mono text-xs px-2 py-0.5 rounded border border-neutral-border text-neutral-text-secondary"
          aria-label={`${itl.singular} id ${sprint.qualified_id}`}
        >
          {sprint.qualified_id}
        </span>
        <div className="flex-1" />
        {canEdit && !editing && (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="text-xs font-medium text-brand-primary hover:text-brand-primary-dark
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded px-1"
          >
            Edit
          </button>
        )}
      </div>

      {editing ? (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-neutral-text-secondary">
              Goal — one outcome, not a task list
            </span>
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              maxLength={1000}
              placeholder={`What outcome does this ${itl.lower} deliver?`}
              className="px-3 py-2 rounded border border-brand-primary bg-neutral-surface
                text-sm text-neutral-text-primary placeholder:text-neutral-text-secondary resize-none
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            />
          </label>

          <ul className="flex flex-col gap-1.5" aria-label="Good-goal hints">
            {HINTS.map(({ key, label }) => (
              <GoalHint key={key} on={quality[key]} label={label} />
            ))}
          </ul>

          {updateSprint.isError && (
            <p role="alert" className="text-xs text-semantic-critical">
              Failed to save the goal. Please try again.
            </p>
          )}

          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="md" onClick={handleCancel}>
              Cancel
            </Button>
            <Button variant="primary" size="md" onClick={handleSave} disabled={!canSave}>
              {updateSprint.isPending ? 'Saving…' : 'Save goal'}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm text-neutral-text-primary leading-relaxed">
            {sprint.goal || (
              <span className="italic text-neutral-text-secondary">
                No goal set for this {itl.lower}.
              </span>
            )}
          </p>

          {/* `<dl>` only permits dt/dd groups (each optionally wrapped in a
              `<div>`), `<script>` or `<template>` as direct children (WCAG
              1.3.1, axe `definition-list`) — even a `<div>` wrapper's OWN
              children must be a dt/dd group, so the points-committed chip
              (neither) cannot live inside the `<dl>` at all, wrapped or not
              (#3482). The flex/gap layout moves up to this wrapping `<div>`,
              and `contents` on the `<dl>` makes its dt/dd-group `<div>`s
              participate in that flex layout directly — visually identical,
              with the chip now a sibling of the `<dl>` instead of a child. */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-neutral-text-secondary">
            <dl className="contents">
              <div className="flex items-center gap-1.5">
                <dt className="font-medium uppercase tracking-wide text-neutral-text-secondary">
                  Window
                </dt>
                <dd className="tppm-mono text-neutral-text-primary">
                  {formatDateRange(sprint.start_date, sprint.finish_date)}
                </dd>
              </div>

              {showDayOf && (
                <div className="flex items-center gap-1.5">
                  <dt className="font-medium uppercase tracking-wide text-neutral-text-secondary">
                    Day
                  </dt>
                  <dd className="tppm-mono text-neutral-text-primary">
                    {day} of {total}
                  </dd>
                </div>
              )}

              <div className="flex items-center gap-1.5">
                <dt className="font-medium uppercase tracking-wide text-neutral-text-secondary">
                  Tasks
                </dt>
                <dd className="tppm-mono text-neutral-text-primary">{taskCount ?? '—'}</dd>
              </div>
            </dl>

            {/* The `<span>` inside has no role, so `aria-label` on it would not
                even suppress its own text to NVDA/JAWS (web-rule 171) —
                visually-hidden text carries the expansion instead. */}
            <div>
              <span
                className="tppm-mono text-xs px-2 py-0.5 rounded border border-neutral-border text-neutral-text-primary"
                aria-hidden="true"
              >
                {points ?? '—'} pts committed
              </span>
              <span className="sr-only">
                {points === null ? 'No committed points' : `${points} story points committed`}
              </span>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

/** A single live good-goal hint: filled sage check when satisfied, hollow when not. */
function GoalHint({ on, label }: { on: boolean; label: string }) {
  return (
    <li className="flex items-center gap-2 text-xs">
      <span
        aria-hidden
        className={[
          'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded',
          on ? 'bg-semantic-on-track text-navy-900' : 'border border-neutral-border',
        ].join(' ')}
      >
        {/* Hollow box is the "not yet" state — the box holds the layout, so the
            mark is omitted rather than hidden. */}
        {on && <CheckIcon className="h-2.5 w-2.5" />}
      </span>
      <span
        className={
          on
            ? 'text-neutral-text-secondary line-through decoration-neutral-text-disabled'
            : 'text-neutral-text-primary'
        }
      >
        {label}
      </span>
      <span className="sr-only">{on ? '(met)' : '(not yet)'}</span>
    </li>
  );
}
