import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/Button';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import type { DeliveryMode, GovernanceClass, Task } from '@/types';
import { shouldDiscloseUndoFloor } from '@/lib/roles';
import type { ClassificationError } from './useClassificationPopover';
import {
  useTaskClassificationState,
  type ClassificationDryRun,
  type TaskClassificationState,
} from '@/hooks/useTaskClassification';
import { getActiveDateFormat } from '@/lib/formatUtcDate';
import {
  formatInstantTime,
  getActiveTimeZone,
  resolveUserDatePrefs,
} from '@/lib/formatUserDateTime';
import {
  governanceChoices,
  governanceCountsText,
  WORK_MODES,
  governanceLabel,
  modeCountsText,
  rollupLabel,
} from '@/lib/taskClassification';
import { deliveryModeLabel } from '../deliveryModePresentation';
import { CLASSIFICATION_PRESETS, matchingPreset, resolveSubtree } from './classificationPreview';

/**
 * The classification popover — `⌘⇧M` on a row (#2736, ADR-0801).
 *
 * Declares the hybrid split once for a subtree, on the two orthogonal axes the
 * model actually carries. The two axis rows stay visible under the presets on
 * purpose: a preset covers the 90% case, and a blended team that wants
 * `flow + kanban` must not have to learn Scrum vocabulary to say so.
 *
 * It opens on what is true now, then says what each choice would change, then what
 * applying it would do. All three are server facts (#3300): the dry run is computed by
 * the cascade's own per-row rule, so the preview cannot promise what Apply does not do.
 */

const POPOVER_WIDTH = 400;
const VIEWPORT_PAD = 8;

/** `null` in an axis means "leave this axis alone" — the API allows one axis. */
type GovernanceChoice = GovernanceClass | null;
type DeliveryChoice = DeliveryMode | null;

interface AxisOption<V> {
  value: V;
  label: string;
  /** Rows the choice would change. Undefined until the server has said. */
  changes?: number;
  disabled?: boolean;
}

function governanceOptions(
  cascade: boolean,
  counts: TaskClassificationState['options']['governance_class'] | undefined,
  stayHybrid: number,
): AxisOption<GovernanceChoice>[] {
  const keep = cascade ? "Keep each row's current label" : 'Keep the current label';
  return [
    {
      value: null,
      label:
        cascade && stayHybrid > 0
          ? `${keep} (${stayHybrid} ${stayHybrid === 1 ? 'stays' : 'stay'} Hybrid)`
          : keep,
    },
    // These are writes to apply, so no current value is passed: a `hybrid` task shows it
    // in the Now block, and "Keep the current label" leaves it alone.
    ...governanceChoices().map((g) => ({
      value: g,
      label: `Set ${cascade ? 'all ' : ''}to ${governanceLabel(g)}`,
      changes: counts?.[g],
    })),
  ];
}

function deliveryOptions(
  cascade: boolean,
  counts: TaskClassificationState['options']['delivery_mode'] | undefined,
): AxisOption<DeliveryChoice>[] {
  return [
    { value: null, label: cascade ? "Keep each task's current mode" : 'Keep the current mode' },
    ...WORK_MODES.map((m) => ({
      value: m,
      label: `Set ${cascade ? 'all ' : ''}to ${deliveryModeLabel(m)}`,
      changes: counts?.[m],
    })),
    // A cascade cannot convert tasks into gates: `is_milestone`, `duration = 0` and this
    // value are one coupled fact, and the serializer rejects it. Shown rather than hidden
    // so the taxonomy stays legible.
    { value: 'milestone', label: 'Milestone', disabled: true },
  ];
}

export interface ClassificationPopoverProps {
  /** Viewport-coordinate anchor — usually the focused row's left edge / top. */
  anchor: { x: number; y: number };
  projectId: string;
  /** The subtree root. */
  target: Task;
  /** Every task in the project, for the number of descendants in the scope sentence. */
  tasks: Task[];
  isPending: boolean;
  /**
   * The server's `Project.can_undo_batch_operations` — may THIS caller reverse the
   * cascade they are about to apply? (#3357, web rule 373(d))
   *
   * Three-valued on purpose: `undefined` is "the project query has not answered
   * yet", which is not the same as `false`. Pass the raw field through; the
   * disclosure decision is {@link shouldDiscloseUndoFloor}, which discloses only on
   * an affirmative `false`.
   */
  canUndoBatchOperations: boolean | undefined;
  /**
   * The refusal from a failed cascade. Only a `retryable` one switches Apply to
   * "Retry" — see {@link ClassificationError}.
   */
  error: ClassificationError | null;
  onApply: (spec: {
    subtree: string;
    cascade: boolean;
    governance_class: GovernanceClass | null;
    delivery_mode: DeliveryMode | null;
    preserve_governance_overrides: boolean;
    skip_milestones: boolean;
  }) => void;
  onClose: () => void;
}

function pluralSuffix(count: number): string {
  return count === 1 ? '' : 's';
}

function scopeSuffix(cascade: boolean, descendantCount: number): string {
  if (!cascade || descendantCount <= 0) return ' only.';
  return ` and its ${descendantCount} descendant${pluralSuffix(descendantCount)}.`;
}

function applyLabel(retryable: boolean | undefined, cascade: boolean): string {
  if (retryable) return 'Retry';
  return cascade ? 'Apply to subtree' : 'Apply to task';
}

function clampToViewport(
  anchorX: number,
  anchorY: number,
  rect: { width: number; height: number },
  vw: number,
  vh: number,
): { top: number; left: number } {
  let left = anchorX;
  let top = anchorY;
  if (left + rect.width > vw - VIEWPORT_PAD) left = vw - VIEWPORT_PAD - rect.width;
  if (left < VIEWPORT_PAD) left = VIEWPORT_PAD;
  if (top + rect.height > vh - VIEWPORT_PAD)
    top = Math.max(VIEWPORT_PAD, vh - VIEWPORT_PAD - rect.height);
  if (top < VIEWPORT_PAD) top = VIEWPORT_PAD;
  return { top, left };
}

export function ClassificationPopover({
  anchor,
  projectId,
  target,
  tasks,
  isPending,
  canUndoBatchOperations,
  error,
  onApply,
  onClose,
}: ClassificationPopoverProps) {
  const [governanceClass, setGovernanceClass] = useState<GovernanceChoice>(null);
  const [deliveryMode, setDeliveryMode] = useState<DeliveryChoice>(null);
  const [cascade, setCascade] = useState(true);
  const [preserveOverrides, setPreserveOverrides] = useState(true);

  /**
   * A refusal describes the request that was refused, so it goes stale the
   * instant any part of the spec changes — and the cap refusal's copy literally
   * instructs the planner to turn off **Cascade to descendants**, so leaving it
   * up tells them to do the thing they just did while the button beside it has
   * already recomputed to "Apply to task" (#3302).
   *
   * Held here rather than reset through the controller because this component
   * owns the spec: nothing upstream can see the toggle that invalidated it. The
   * render-phase compare is React's derived-state pattern — a new refusal (or the
   * `null` a fresh submit produces) is a different object, which un-suppresses.
   */
  const [lastError, setLastError] = useState<ClassificationError | null>(error);
  const [specEditedSinceError, setSpecEditedSinceError] = useState(false);
  if (error !== lastError) {
    setLastError(error);
    setSpecEditedSinceError(false);
  }
  const visibleError = specEditedSinceError ? null : error;
  const markSpecEdited = () => setSpecEditedSinceError(true);

  const containerRef = useFocusTrap<HTMLDivElement>(true, onClose, isPending);
  const [position, setPosition] = useState({ top: anchor.y, left: anchor.x });

  const descendantCount = useMemo(
    () => Math.max(0, resolveSubtree(tasks, target.id, true).length - 1),
    [tasks, target.id],
  );

  const {
    data: state,
    isPlaceholderData,
    isError,
    refetch,
  } = useTaskClassificationState(projectId, target.id, {
    query: {
      cascade,
      preserve_governance_overrides: preserveOverrides,
      ...(governanceClass && { governance_class: governanceClass }),
      ...(deliveryMode && { delivery_mode: deliveryMode }),
    },
  });
  // The previous answer stays on screen while the next one loads, but it answers another
  // question, so nothing may be applied on the strength of it.
  const preview = isPlaceholderData ? null : (state?.preview ?? null);

  const activePreset = matchingPreset(governanceClass, deliveryMode);
  const axisNamed = governanceClass !== null || deliveryMode !== null;
  // A failed dry run does not block Apply: the server still decides, and says why.
  const canApply = axisNamed && (isError || (preview !== null && preview.rows_changed > 0));
  // Web rule 373(d): the undo floor (Admin+) sits above the apply floor, so a caller
  // can commit a cascade nobody but a Project Manager can replay. #3304 stopped
  // OFFERING them the Undo; this says so before they act, on the standing surface
  // that commits it — the 8s toast cannot carry a second clause (rule 356).
  const discloseUndoFloor = shouldDiscloseUndoFloor(canUndoBatchOperations);
  /**
   * Id for the disclosure note, bound from BOTH the dialog and the Apply button.
   *
   * The dialog binding is the mechanism, not the belt-and-braces (web rule 380).
   * `aria-describedby` is announced when the described element takes FOCUS — and this
   * popover submits on `Enter` from anywhere inside it, while `useFocusTrap` seats
   * initial focus on the first preset chip. So the fastest keyboard path (open, arrow
   * an axis, Enter) never focuses Apply, and a screen-reader user bound only at the
   * button would commit the cascade having never heard the disclosure. A dialog
   * description is announced on focus ENTRY, whichever child receives it.
   *
   * `useId` rather than a module constant because a duplicate id silently breaks every
   * `aria-describedby` pointing at it and NO test catches that: the unit and E2E
   * assertions both compare the attribute against `note.id`, which still matches.
   */
  const undoFloorId = useId();

  // Clamp inside the viewport before first paint so the popover never opens
  // half off-screen on a row near the bottom of a tall grid.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const next = clampToViewport(anchor.x, anchor.y, rect, vw, vh);
    setPosition((prev) => (prev.top === next.top && prev.left === next.left ? prev : next));
    // `discloseUndoFloor` and `visibleError` are dependencies because the clamp pins
    // `top` to `vh - pad - height` from ONE measurement, and this is `position: fixed`
    // — there is no page scroll to recover content pushed below the viewport floor.
    // `state` is one because the Now block and the preview arrive after mount. All of
    // them insert lines, and they stack.
  }, [anchor.x, anchor.y, containerRef, discloseUndoFloor, visibleError, state]);

  // Click-outside closes. mousedown (not click) so we fire before an inner
  // control's click handler can run against a popover that is about to unmount.
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [containerRef, onClose]);

  // Enter submits from anywhere inside the popover. There is no free-text field
  // here, so Enter has no other sensible meaning — and a radio chip does not
  // submit on Enter by itself, which would otherwise make the keyboard path
  // require a Tab to Apply that the pointer path does not.
  //
  // A ref rather than an effect dependency: `submit` is a fresh closure on every
  // render (it reads six pieces of state), so listing it would rebind the window
  // listener on each keystroke of state change.
  const submitRef = useRef<() => void>(() => {});
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.shiftKey) return;
      if (!containerRef.current?.contains(e.target as Node)) return;
      e.preventDefault();
      submitRef.current();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [containerRef]);

  const applyPreset = (preset: (typeof CLASSIFICATION_PRESETS)[number]) => {
    markSpecEdited();
    setGovernanceClass(preset.governanceClass);
    setDeliveryMode(preset.deliveryMode);
  };

  const chooseGovernance = (v: GovernanceChoice) => {
    markSpecEdited();
    setGovernanceClass(v);
  };

  const chooseDelivery = (v: DeliveryChoice) => {
    markSpecEdited();
    setDeliveryMode(v);
  };

  const submit = () => {
    if (!canApply || isPending) return;
    onApply({
      subtree: target.id,
      cascade,
      governance_class: governanceClass,
      delivery_mode: deliveryMode,
      preserve_governance_overrides: preserveOverrides,
      skip_milestones: true,
    });
  };
  submitRef.current = submit;

  return createPortal(
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="false"
      aria-label="Classification"
      aria-describedby={discloseUndoFloor ? undoFloorId : undefined}
      data-testid="classification-popover"
      tabIndex={-1}
      style={{ top: position.top, left: position.left, width: POPOVER_WIDTH }}
      className="fixed z-50 max-h-[calc(100dvh-16px)] max-w-[calc(100vw-16px)] overflow-y-auto rounded-card
                 border border-neutral-border bg-neutral-surface shadow-pop text-xs text-neutral-text-primary"
    >
      <div className="px-4 pt-3 pb-2 border-b border-neutral-border">
        <h2 className="text-sm font-semibold">Classification</h2>
        <p className="mt-1 text-neutral-text-secondary leading-snug">
          Applies to <span className="font-medium text-neutral-text-primary">{target.name}</span>
          {scopeSuffix(cascade, descendantCount)}
        </p>
      </div>

      <NowBlock target={target} state={state} isError={isError} onRetry={() => void refetch()} />

      <div className="px-4 py-3 space-y-3">
        <AxisRow label="Preset" note="sets both">
          {CLASSIFICATION_PRESETS.map((preset) => (
            <ChipButton
              key={preset.key}
              selected={activePreset === preset.key}
              onClick={() => applyPreset(preset)}
              testId={`classification-preset-${preset.key}`}
            >
              {preset.label}
            </ChipButton>
          ))}
        </AxisRow>

        <AxisRadioRow
          name="governance_class"
          label="Governance label"
          options={governanceOptions(
            cascade,
            state?.options.governance_class,
            state?.governance_counts.hybrid ?? 0,
          )}
          value={governanceClass}
          onChange={chooseGovernance}
        />

        <AxisRadioRow
          name="delivery_mode"
          label="Delivery mode"
          options={deliveryOptions(cascade, state?.options.delivery_mode)}
          value={deliveryMode}
          onChange={chooseDelivery}
          disabledTitle="A cascade cannot convert tasks into milestones — set is_milestone on the task itself."
        />

        <div className="flex flex-col gap-1.5 pt-1 border-t border-neutral-border">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={cascade}
              onChange={(e) => {
                markSpecEdited();
                setCascade(e.target.checked);
              }}
              data-testid="classification-cascade"
            />
            <span>
              Cascade to descendants
              {descendantCount > 0 ? ` (${descendantCount})` : ''}
            </span>
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={preserveOverrides}
              onChange={(e) => {
                markSpecEdited();
                setPreserveOverrides(e.target.checked);
              }}
              disabled={governanceClass === null}
              data-testid="classification-preserve-overrides"
            />
            {/* Default on, and that default is what makes cascading safe to try:
                a hand-tuned compliance branch inside an otherwise agile phase
                survives a re-declaration of the phase. */}
            <span className={governanceClass === null ? 'text-neutral-text-secondary' : ''}>
              Keep explicit governance overrides
            </span>
          </label>
        </div>
      </div>

      <div className="sticky bottom-0 border-t border-neutral-border bg-neutral-surface px-4 py-3">
        {/* Rule 373(d): the reversal floor, disclosed BEFORE the act — not appended
            to the receipt afterwards (rule 356: a notice about a missing notice is
            noise, and an 8s `aria-live` region cannot carry a second clause).

            Standing content, so a plain `<p>` — deliberately NOT inside the
            `role="status"` preview below, whose implicit `aria-atomic` would make AT
            re-read this sentence on every keystroke that changes the preview. It is
            bound to Apply with `aria-describedby` because it is about that act, but
            the binding is belt-and-braces: DOM containment inside the dialog is what
            actually guarantees a reader meets it (rule 377(c)).

            Leads with the FACT, not the floor. "Reversing a cascade needs Project
            Manager" states a rule that is under live revision — #3355 is open on
            whether the Admin+ floor is right at all, and `structural_operation_services`
            already implements actor-or-Admin instead. If that floor moves, a sentence
            naming it is wrong copy; a sentence naming what happens to THIS caller stays
            true and simply stops rendering, because the server field flips with the
            predicate. The role belongs in the recovery clause, where rule 373(d)
            requires it: the reader needs to know someone can.

            "Project Manager" rather than "an Admin" because it is the server's own
            label for ROLE_ADMIN (access/models.py), so the sentence matches the member
            list and the role chip this user already sees.

            Third clause because the first two alone overstate the harm. The cascade
            deletes nothing and this popover stays reachable, so it is not a dead end —
            what is unrecoverable is the prior per-row mixture the ledger undo would
            replay. */}
        {discloseUndoFloor && (
          <div id={undoFloorId} className="mb-2" data-testid="classification-undo-floor">
            <p className="leading-snug font-medium text-neutral-text-primary">
              You won&rsquo;t be able to reverse this — someone with Project Manager rights can.
            </p>
            <p className="mt-1 leading-snug text-neutral-text-secondary">
              Reclassifying afterwards won&rsquo;t restore what each row had before.
            </p>
          </div>
        )}
        {/* A sibling of the preview, not a child of it: `role="status"` carries an
            implicit `aria-atomic="true"`, so an error appended inside it makes AT
            re-read the whole preview before the refusal — and nesting `role="alert"`
            inside `role="status"` risks a double announcement instead. Same anatomy as `ScheduleCommitPopover` (#3302). */}
        {visibleError && (
          <div
            role="alert"
            className="mb-2 leading-snug text-semantic-critical"
            data-testid="classification-error"
          >
            <div>{visibleError.message}</div>
            {visibleError.detail && <div className="mt-1">{visibleError.detail}</div>}
          </div>
        )}
        <div className="flex flex-col gap-2">
          <div
            role="status"
            aria-live="polite"
            className="leading-snug text-neutral-text-secondary"
            data-testid="classification-preview"
          >
            {!axisNamed ? (
              <span>Choose a preset, or a value on either axis.</span>
            ) : preview ? (
              <IfApplied
                name={target.name}
                preview={preview}
                deliveryMode={deliveryMode}
                governanceClass={governanceClass}
              />
            ) : isError ? (
              <span>Couldn&rsquo;t preview this change. You can still apply it.</span>
            ) : (
              <span>Working out what this would change…</span>
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!canApply || isPending}
              onClick={submit}
              aria-describedby={discloseUndoFloor ? undoFloorId : undefined}
              data-testid="classification-apply"
            >
              {/* A refused 4xx keeps the Apply label: the way forward is to change
                  the scope or the axis and submit again, not to resend a request
                  the server has already decided on (#3302). */}
              {applyLabel(visibleError?.retryable, cascade)}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** What the row and its tasks are set to before anything is chosen. */
function NowBlock({
  target,
  state,
  isError,
  onRetry,
}: {
  target: Task;
  state: TaskClassificationState | undefined;
  isError: boolean;
  onRetry: () => void;
}) {
  // The row's own values are on screen at once; the server's replace them when they land.
  const mode: string | undefined = state?.delivery_mode ?? target.deliveryMode;
  const governance: string | undefined = state?.governance_class ?? target.governanceClass;
  const total = state ? WORK_MODES.reduce((n, m) => n + state.mode_counts[m], 0) : 0;
  const gates = state?.milestones_not_counted ?? 0;
  return (
    <div
      className="border-b border-neutral-border bg-neutral-surface-raised px-4 py-2 leading-snug"
      data-testid="classification-now"
    >
      <h3 className="font-semibold text-neutral-text-secondary">Now</h3>
      <p>
        This row:{' '}
        <span className="font-medium" title={mode}>
          {mode ? deliveryModeLabel(mode) : 'Loading…'}
        </span>{' '}
        · Governance:{' '}
        <span className="font-medium" title={governance}>
          {governance ? governanceLabel(governance) : 'Loading…'}
        </span>
      </p>
      {state && total + gates > 0 && (
        <p>
          Its {total} task{pluralSuffix(total)}
          {total > 0 ? `: ${modeCountsText(state.mode_counts)}` : ''}
          {gates > 0 && ` (${gates} milestone${pluralSuffix(gates)} not counted)`}
        </p>
      )}
      {/* Phases and milestones are counted here too, so this does not say "tasks". A row
          with nothing under it already shows its value on the first line. */}
      {state && total + gates > 0 && state.governance_counts.hybrid > 0 && (
        <p>
          Governance of this row and those under it: {governanceCountsText(state.governance_counts)}
        </p>
      )}
      {state ? (
        <p className="text-neutral-text-secondary">
          From the server · as of{' '}
          {formatInstantTime(
            state._provenance.computed_at,
            resolveUserDatePrefs(getActiveTimeZone(), getActiveDateFormat()),
          )}
        </p>
      ) : isError ? (
        <p className="text-neutral-text-secondary">
          Couldn&rsquo;t load the counts.{' '}
          <button
            type="button"
            onClick={onRetry}
            className="rounded-chip underline focus-visible:outline-none focus-visible:ring-2
                       focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            Try again
          </button>
        </p>
      ) : (
        <p className="text-neutral-text-secondary">Counting its tasks…</p>
      )}
    </div>
  );
}

/** The dry run in words. Only effects the server computed: no claim about any view. */
function IfApplied({
  name,
  preview,
  deliveryMode,
  governanceClass,
}: {
  name: string;
  preview: ClassificationDryRun;
  deliveryMode: DeliveryChoice;
  governanceClass: GovernanceChoice;
}) {
  const { before, after } = preview.rolls_up_as;
  const sampled = preview.velocity_sampled_tasks.after - preview.velocity_sampled_tasks.before;
  const n = Math.abs(sampled);
  return (
    <>
      <div className="font-medium text-neutral-text-primary">
        If applied: {preview.rows_changed} task{pluralSuffix(preview.rows_changed)} change
        {preview.rows_changed === 1 ? 's' : ''}
      </div>
      {preview.milestones_skipped > 0 && (
        <div>
          {preview.milestones_skipped} milestone{pluralSuffix(preview.milestones_skipped)} unchanged
          — a gate is not a delivery mode
        </div>
      )}
      {governanceClass && (
        <div>
          {preview.overrides_kept} governance override{pluralSuffix(preview.overrides_kept)} kept
        </div>
      )}
      {deliveryMode ? (
        <>
          <div>
            {before === after
              ? `${name} still rolls up as: ${rollupLabel(after)}.`
              : `${name} would roll up as: ${rollupLabel(after)}. It now rolls up as: ${rollupLabel(before)}.`}
          </div>
          <div>
            {n === 0
              ? 'The forecast samples the same tasks from team velocity.'
              : `The forecast would sample ${n} ${sampled > 0 ? 'more' : 'fewer'} task${pluralSuffix(n)} from team velocity.`}
          </div>
        </>
      ) : (
        <div>A label only. Dates, progress and the forecast stay the same.</div>
      )}
    </>
  );
}

function AxisRow({ label, note, children }: { label: string; note: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="w-24 shrink-0 text-neutral-text-secondary">{label}</span>
      {children}
      <span className="ml-auto text-neutral-text-secondary">{note}</span>
    </div>
  );
}

/**
 * One axis as a native radio group: arrow keys, group semantics and the "one of these is
 * selected" announcement all come from the platform.
 */
function AxisRadioRow<V extends string | null>({
  name,
  label,
  options,
  value,
  onChange,
  disabledTitle,
}: {
  name: string;
  label: string;
  options: Array<AxisOption<V>>;
  value: V;
  onChange: (v: V) => void;
  disabledTitle?: string;
}) {
  return (
    <fieldset className="m-0 border-0 p-0">
      <legend className="mb-1 font-semibold text-neutral-text-secondary">{label}</legend>
      {options.map((opt) => (
        <label
          key={opt.label}
          title={opt.disabled ? disabledTitle : undefined}
          className={[
            'flex min-h-11 items-center gap-2 rounded-chip px-1 md:min-h-6',
            opt.disabled ? 'cursor-not-allowed text-neutral-text-disabled' : 'cursor-pointer',
          ].join(' ')}
        >
          <input
            type="radio"
            className="accent-brand-primary focus-visible:outline-none focus-visible:ring-2
                       focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            name={name}
            checked={opt.value === value}
            disabled={opt.disabled}
            onChange={() => onChange(opt.value)}
          />
          <span className={opt.value === value ? 'font-medium' : ''}>{opt.label}</span>
          {opt.changes !== undefined && (
            <span className="ml-auto text-neutral-text-secondary">
              changes <span className="tppm-mono">{opt.changes}</span>
            </span>
          )}
        </label>
      ))}
    </fieldset>
  );
}

function ChipButton({
  selected,
  onClick,
  children,
  testId,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
  testId: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      data-testid={testId}
      className={[
        'inline-flex items-center rounded-chip border px-2 py-0.5',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
        selected
          ? 'border-brand-primary bg-brand-primary/10 text-brand-primary font-medium'
          : 'border-neutral-border text-neutral-text-secondary hover:border-brand-primary',
      ].join(' ')}
    >
      {children}
    </button>
  );
}
