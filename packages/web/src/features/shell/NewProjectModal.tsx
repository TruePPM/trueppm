import { useId, useRef, useState, useEffect, type ChangeEvent, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useCreateProject } from '@/hooks/useProjectMutations';
import { usePrograms } from '@/hooks/usePrograms';
import { useProjects } from '@/hooks/useProjects';
import { useWorkspaceSettings } from '@/features/settings/hooks/useWorkspaceSettings';
import { toast } from '@/components/Toast';
import { TemplateGallery } from './TemplateGallery';
import { TemplatePhasePicker } from './TemplatePhasePicker';
import { useExcludedPhases } from './useExcludedPhases';
import { StartWayCards } from './StartWayCards';
import { StartCalendarPicker } from './StartCalendarPicker';
import { useInheritedCalendar } from './useInheritedCalendar';
import { useStartSheetCompact } from './useStartSheetCompact';
import { deriveStartSheetMethodology, type WayIn } from './deriveStartSheetMethodology';
import {
  useApplyTemplate,
  useProjectTemplates,
  type ProjectTemplate,
} from '@/hooks/useProjectTemplates';
import { ROLE_ADMIN } from '@/lib/roles';
import { SELECT_CHEVRON } from './selectChevron';
import { DRAFT_EXCLUSION_SENTENCE } from '@/features/project/draftExclusion';
import { UnsavedChangesDialog, useUnsavedChangesGuard } from '@/components/dialog';
import type { Methodology } from '@/types';
import { getFocusable } from '@/hooks/useFocusTrap';
import { extractFieldErrors, extractFormLevelMessage } from '@/lib/apiError';
import { KeyStatusLine } from '@/features/keys/KeyStatusLine';
import { useCreateKeyField } from '@/features/keys/useCreateKeyField';
import { KEY_MAX_LENGTH } from '@/features/keys/keyFormat';

/** Where the user asked to land after the project exists (#2710). */
export interface CreatedProjectIntent {
  /**
   * Open the CSV/Excel import wizard on arrival instead of landing on an empty
   * project. The wizard needs a project id, so the project is created first and
   * handed in — the flow is one path from the user's side, two steps from the
   * server's.
   */
  importCsv?: boolean;
  /**
   * The methodology this project was derived with (ADR-0791) and whether a template
   * application was just fired for it (ADR-0800). Set only on the `template`
   * way — lets the caller route straight to the surface that matches how the project
   * will actually be worked (the agile backlog for AGILE, the schedule for
   * WATERFALL/HYBRID) instead of always landing on Overview regardless of
   * methodology, and to skip that surface's default empty state while the
   * fire-and-forget apply is still streaming rows in over the board WebSocket
   * (ADR-0789 §4 — the sheet never blocks on seeding, so the destination may still
   * be genuinely empty for a moment after navigation).
   */
  methodology?: Methodology;
  templateApplied?: boolean;
  /**
   * Set on the `blank` way. Routes to the surface the Blank card names — the
   * Schedule's outline canvas, or the product backlog for AGILE (#3311). Carried
   * as its own flag rather than inferred from "no other flag set" so the import
   * way's fallthrough to Overview stays explicit: `{}` means "nothing special",
   * and a future way that adds no flag must not silently inherit blank's landing.
   */
  blank?: boolean;
  /**
   * The template application to show progress for on arrival (ADR-0799 §1).
   * Set only for the template way, once `useApplyTemplate`'s `202` response
   * resolves — the seed banner polls this id and reads its `result_summary` for
   * the counts. Absent on a failed dispatch, which is why it is distinct from
   * `templateApplied`: the caller still lands on the seeded surface, just without
   * an application to poll.
   */
  templateApplicationId?: string;
}

interface Props {
  onClose: () => void;
  /**
   * Called after the project is created so the caller can navigate to it.
   *
   * `intent` carries what the user asked for at the moment of commitment (#2710).
   * Callers that only ever create blank projects can ignore it — it is optional
   * precisely so the existing call sites did not have to change.
   */
  onCreated: (projectId: string, intent?: CreatedProjectIntent) => void;
  /**
   * Preselect the "Import" way (#2710, adapted for #2728's one-screen sheet). Set
   * by the entry points a user reaches *because* they have a spreadsheet — the
   * zero-project sidebar and the My Work empty state — so the way they came for is
   * the one they land on. Still just the default selection: the way cards stay a
   * live, changeable choice like every other way.
   */
  importFirst?: boolean;
  /**
   * Optional route-inferred program to preselect in the picker (ADR-0070,
   * ADR-0764). This only SEEDS the sheet's own `selectedProgramId` state — once the
   * user changes the picker, the payload follows that selection, never this prop
   * (#2673). Caller must already hold ADMIN+ on the target program for it to be a
   * legal initial value — the server gate raises 400 otherwise, and the picker
   * itself only ever offers programs the current user administers.
   */
  programId?: string;
  /**
   * Display name for `programId`, used only until `usePrograms()` resolves and the
   * picker can show the canonical name from the fetched list (ADR-0764 §2) — a
   * transient fallback, not a second source of truth.
   */
  programName?: string;
}

/** Ties the footer's commit note to the submit button via `aria-describedby`. */
const COMMIT_NOTE_ID = 'new-project-commit-note';

/**
 * The footer's reassurance line (#3130), replacing the design handoff's "Nothing is
 * created until you open the designer".
 *
 * That sentence describes the create-as-draft path, which this sheet deliberately
 * does not have and will not have before #3129 (see the component docblock and
 * `docs/design/handoff/2026-08-v4-beta1-review/README.md` §5). Shipping it would
 * assert a capability no code delivers — the rule-308 class — so the line states
 * what *is* true of the sheet as built: `handleSubmit` is the only caller of
 * `useCreateProject`, so nothing is written before the press.
 *
 * It deliberately stops there, and now for a different reason than it once did.
 * An earlier draft added "Closing this sheet discards what you have entered" —
 * true at the time, because the sheet had no unsaved-changes guard on any of its
 * four dismiss paths, in violation of rule 217. That gap is closed (#3310): a
 * dirty dismiss opens `UnsavedChangesDialog` on all four. So the sentence is no
 * longer true, and it is also no longer needed — the guard states the warning at
 * the moment the user can act on it, which is exactly where the note could not.
 *
 * `commitLabel` is passed in rather than hard-coded because the button renames
 * itself on the Import way — a note naming a button that is not on screen is the
 * same class of wrong sentence, one step removed (rule 316).
 */
function commitNote(commitLabel: string): string {
  return `Nothing is created until you press ${commitLabel}.`;
}

/**
 * Copy for the two non-template ways. `blank` is a function of the derived
 * methodology because the surface it lands on is (#3311): an AGILE project has no
 * schedule outline to open into — `methodologyTabs.ts` hides the Schedule entirely
 * — so promising one there would name a screen the path deliberately cannot reach.
 * The card and `createdProjectDestination` must be read together; a test pins both.
 */
const WAY_DETAIL: Record<
  Exclude<WayIn, 'template'>,
  { title: string; body: (methodology: Methodology) => string }
> = {
  blank: {
    title: 'Start empty',
    body: (methodology) =>
      methodology === 'AGILE'
        ? 'Opens straight into the product backlog, ready for your first item — the fastest way in when you already know the shape.'
        : 'Opens straight into the outline with the cursor already in the first row — the fastest way in when you already know the shape.',
  },
  import: {
    title: 'Bring in a spreadsheet',
    body: () =>
      'Creates the project, then opens the import wizard so you can paste or upload rows straight into the outline.',
  },
};

/**
 * The Start sheet — one screen for creating a project (#2728), replacing the old
 * 3-step modal (name+description → schedule → template/methodology). Collects only
 * what changes what happens next, in the order the design handoff's case 01 puts
 * them (#3130): the body leads with the **way in** — one choice among three peer
 * ways (Template / Blank / Import; a fourth, "Seed from a brief", is cut, and
 * ADR-0913 records the zero-egress and ordering constraints that gate its return)
 * — and then the project's own fields, name / program / start date. The **working
 * calendar sits in the footer** beside the actions rather than mid-body: it is the
 * one field whose default is already resolved and correct for most projects
 * (ADR-0441), so it belongs next to the commit, not between the fields and the
 * choice that drives them. Methodology is derived
 * from that choice and shown read-only; it is never asked and never enforced
 * (ADR-0041), and stays changeable afterward in project settings — same as the
 * fields #2728 cut entirely from this screen (description, "copy settings from",
 * "use program defaults", default member role): every one of them still has a home
 * in project settings after creation, this screen only decides what happens next.
 *
 * Deliberate divergence from the design handoff (issue #2728): the original design
 * writes the project as a `draft` on the first keystroke. This still creates on
 * **submit**, exactly like the modal it replaces.
 *
 * That divergence was re-examined in #3127 and upheld on **both** halves; the reasoning
 * is in `docs/design/handoff/2026-08-v4-beta1-review/README.md` §5. **#3233 resolves the
 * first half and leaves the second standing** — read both parts before changing either:
 *
 *   1. **Draft lifecycle — now wired.** #3127's objection was conditional, not
 *      permanent: `commit_project()` is the only way out of `draft` and had no caller in
 *      the web app, so creating drafts here would have stranded every new project outside
 *      rollup, search, My Work and notifications with no way back. Its stated unblocking
 *      condition was "#3129 ships", and #3129 has shipped — `useCommitProject`,
 *      `CommitPlanConfirmDialog` and the Overview Commit button all exist. The footer's
 *      "Create as a draft" checkbox sends `start_as_draft`, which #3233 added as a
 *      create-only *intent* flag; the server still owns `lifecycle` (#3127 is not
 *      reopened). It is **opt-in and defaults to off**, so the ordinary create is
 *      unchanged and still produces an `ACTIVE` project.
 *
 *   2. **Create-on-keystroke — still rejected.** Writing the row as the user types would
 *      fire a real `project.created` webhook at subscribers for every abandoned sheet.
 *      "Leaving is free" remains worth building as persistence of *this sheet's* state
 *      rather than a server row, and still owes a `ux-design` pass and rule 217 first.
 *
 * That is also why the footer's commit note is worded to the create-on-submit
 * behavior rather than the handoff's "Nothing is created until you open the
 * designer" (#3130): this sheet creates a real project the moment Create is pressed —
 * `ACTIVE`, or `DRAFT` if the footer checkbox is ticked (#3233), but a real row either
 * way — so the handoff's sentence would be a false capability claim of the rule-308
 * class. The note is deliberately silent about which lifecycle results: the checkbox
 * sitting directly above it, with `DRAFT_EXCLUSION_SENTENCE` as its description, is
 * where that is stated, and repeating it here would give one fact two owners (rule 328). `commitNote()` therefore states the one thing that does hold
 * — nothing is written before the press — and takes the button's own `commitLabel`
 * so the sentence and the control cannot drift (rule 316). It deliberately stops
 * short of the discard half; `commitNote()`'s docblock says why.
 *
 * Below 900px (`useStartSheetCompact`) this becomes a full-screen surface with the
 * same order and the way cards laid out two per row — 2 + 1 for today's three ways
 * — instead of one row of three.
 *
 * Focus is trapped within the dialog and restored to the trigger element on close.
 */
const CREATE_FIELD_LABELS: Record<string, string> = {
  program: 'Program',
  calendar: 'Working calendar',
  methodology: 'Methodology',
};

function humanizeField(field: string): string {
  const spaced = field.replaceAll('_', ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function NewProjectModal({
  onClose,
  onCreated,
  programId,
  programName,
  importFirst = false,
}: Props) {
  const [name, setName] = useState('');
  const [startDate, setStartDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [way, setWay] = useState<WayIn>(importFirst ? 'import' : 'blank');
  // Template chosen when way === 'template' (#2729, ADR-0789). Kept even when the
  // user switches to another way and back, so flipping through the ways to compare
  // them doesn't lose a deliberate pick.
  const [template, setTemplate] = useState<ProjectTemplate | null>(null);
  const [excludedPhases, setExcludedPhases] = useExcludedPhases(template?.id ?? null);
  // Explicit working-calendar override; null = follow the inherited default shown
  // by the picker (nothing sent on create — the server resolves it the same way).
  const [calendarOverride, setCalendarOverride] = useState<string | null>(null);
  // #3233. Default false: ACTIVE stays the default create, so the sheet's existing
  // behaviour is unchanged unless the user asks for a draft.
  const [startAsDraft, setStartAsDraft] = useState(false);
  // The program this project attaches to (#2673, ADR-0764). `programId` only seeds
  // this — it is the single source of truth from here on, read by the picker and
  // the create payload.
  const [selectedProgramId, setSelectedProgramId] = useState<string | null>(programId ?? null);

  const nameRef = useRef<HTMLInputElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<Element | null>(null);
  const compact = useStartSheetCompact();

  // The project key (ADR-1237 UX §1): follows Name until the user types in it.
  const keyField = useCreateKeyField('project', name);
  const keyInputId = useId();
  const keyStatusId = useId();
  const keyHintId = useId();

  // ── Unsaved-changes guard (web-rule 217, #3310) ────────────────────────────
  //
  // The sheet collects a name, a program, a start date, a calendar override and
  // a draft flag, and every one of its four dismiss paths — Escape, backdrop,
  // the compact ×, Cancel — used to throw all of it away silently. It is the
  // only in-app project-create surface and is mounted from six places, so an
  // accidental backdrop click during a busy day meant re-entering the whole
  // setup with no indication anything had been lost.
  //
  // `startDate` seeds from `new Date()`, which is not stable across renders, so
  // the baseline is captured once at mount rather than recomputed — otherwise a
  // sheet left open across midnight would read dirty on its own.
  const baselineRef = useRef({
    name: '',
    startDate,
    calendarOverride: null as string | null,
    startAsDraft: false,
    selectedProgramId: programId ?? null,
  });
  // Rule 217's structural compare. `way` and `template` are deliberately NOT in
  // it: flipping between the ways to compare them is browsing, not authoring —
  // the same reading that makes `template` survive a way switch above — and
  // prompting on it would fire the guard on a user who has typed nothing.
  // A key the user typed is authored input; a key that is still following Name is
  // not (it is derived from `name`, which already counts).
  const typedKey = keyField.touched ? keyField.value : '';
  const dirty =
    JSON.stringify({ name, startDate, calendarOverride, startAsDraft, selectedProgramId }) !==
      JSON.stringify(baselineRef.current) || typedKey !== '';

  // `escapeToClose: false` because this component already owns a document-level
  // keydown handler for its own focus trap; letting the hook install a second
  // one is the rule-204 double-fire. The existing handler calls `requestClose`
  // instead of `onClose`, so all four paths route through one decision.
  const { requestClose, guardOpen, keepEditing, discard } = useUnsavedChangesGuard({
    dirty,
    onClose,
    escapeToClose: false,
  });

  const queryClient = useQueryClient();
  const createProject = useCreateProject();
  // Map DRF's field errors back onto the controls that own them (#2921). `name` and
  // `start_date` get their own inline line + aria-invalid; `code` already has the
  // key field's status line; every other rejected field (program, calendar, …) and
  // a form-level `detail` go in one banner, each prefixed with its field so the
  // reader knows what to change. The generic sentence is only for a failure that
  // carries nothing readable (transport error, 5xx, HTML body).
  const createFieldErrors = createProject.isError ? extractFieldErrors(createProject.error) : {};
  const serverNameError = createFieldErrors.name;
  const serverStartDateError = createFieldErrors.start_date;
  const createBannerLines = createProject.isError
    ? [
        ...Object.entries(createFieldErrors)
          .filter(([field]) => !['name', 'start_date', 'code'].includes(field))
          .map(
            ([field, message]) =>
              `${CREATE_FIELD_LABELS[field] ?? humanizeField(field)}: ${message}`,
          ),
        ...(extractFormLevelMessage(createProject.error)
          ? [extractFormLevelMessage(createProject.error) as string]
          : []),
      ]
    : [];
  const createHasReadableReason =
    createBannerLines.length > 0 ||
    Object.keys(createFieldErrors).some((f) => ['name', 'start_date', 'code'].includes(f));
  const applyTemplate = useApplyTemplate();
  // Program picker options (#2673, ADR-0764). Fetched unconditionally — usually
  // already warm in the ['programs'] cache from Sidebar, which mounts on every
  // authenticated route. Filtered to the exact RBAC predicate MoveToProgramModal
  // established: open programs where the caller holds ADMIN+ (ADR-0070) — offering
  // anything less would 400 at submit. Every row also already carries
  // `effective_methodology`/`effective_calendar` (ADR-0107/ADR-0441), which is what
  // lets the derived-methodology line and the inherited-calendar default resolve
  // with zero extra requests once a program is picked.
  const { data: programs, isLoading: programsLoading } = usePrograms();
  const { data: workspace } = useWorkspaceSettings();
  const eligiblePrograms = (programs ?? []).filter(
    (p) => !p.is_closed && p.my_role !== null && p.my_role >= ROLE_ADMIN,
  );
  const selectedProgramInEligible = eligiblePrograms.some((p) => p.id === selectedProgramId);
  const selectedProgram = eligiblePrograms.find((p) => p.id === selectedProgramId);
  // Canonical display name for the current selection: prefer the fetched list (the
  // more current source), falling back to the route-inferred `programName` prop only
  // while the selection still equals its original seed and the list hasn't resolved
  // it yet (or, defensively, never resolves it — e.g. the program closed between
  // CreateMenu's gate check and this modal opening).
  const selectedProgramName =
    selectedProgram?.name ??
    (selectedProgramId !== null && selectedProgramId === (programId ?? null)
      ? programName
      : undefined);

  const inheritedCalendar = useInheritedCalendar(selectedProgramId);

  const derived = deriveStartSheetMethodology({
    way,
    template,
    programEffectiveMethodology: selectedProgram?.effective_methodology ?? null,
    workspaceMethodology: workspace?.methodology,
  });

  function handleProgramChange(e: ChangeEvent<HTMLSelectElement>) {
    setSelectedProgramId(e.target.value === '' ? null : e.target.value);
  }

  // Capture trigger before the sheet opens; restore focus on unmount.
  useEffect(() => {
    triggerRef.current = document.activeElement;
    // `preventScroll` because Name is no longer the sheet's first control (#3130):
    // the default `focus()` scrolls every scrollable ancestor until the target is
    // visible, which on a short viewport would scroll the way cards — the thing
    // the reorder exists to lead with — off the top of the body before the user
    // has read them. Focus still lands on Name (the one field that starts empty
    // and blocks Create); only the scroll side effect is suppressed.
    nameRef.current?.focus({ preventScroll: true });
    return () => {
      if (triggerRef.current instanceof HTMLElement) triggerRef.current.focus();
    };
  }, []);

  // Same query TemplateGallery itself issues (identical queryKey → TanStack Query
  // dedupes to the one in-flight/cached request, not a second fetch) — read here
  // too only to auto-select the first template once the Template way is chosen and
  // nothing is picked yet. Mirrors #2733's "cursor already in it" philosophy:
  // landing on Template always lands on a ready-to-create state, never an empty
  // list waiting for a first click.
  const { data: templatesForWay } = useProjectTemplates(selectedProgramId);

  // The first project the reader can see, for the empty state's "publish from…"
  // route. Undefined on a truly fresh workspace with no projects at all, where
  // the gallery falls back to naming the path in prose — there is nowhere to
  // publish from yet, so a link would point at nothing.
  const { data: visibleProjects } = useProjects();
  const firstProject = visibleProjects?.[0];
  const publishFrom = firstProject ? { id: firstProject.id, name: firstProject.name } : null;
  useEffect(() => {
    if (way === 'template' && !template && templatesForWay && templatesForWay.length > 0) {
      setTemplate(templatesForWay[0]);
    }
  }, [way, template, templatesForWay]);

  // Escape requests a close (guarded when dirty); Tab/Shift+Tab cycles within
  // the dialog. Both yield entirely while the unsaved-changes prompt is open:
  // that prompt is a nested `alertdialog` running its own `useFocusTrap`, and a
  // parent trap that keeps cycling underneath it fights the child for focus and
  // double-handles Escape (rule 245(b)).
  //
  // This stays a hand-rolled trap rather than `useFocusTrap` (#3208), for two
  // reasons the hook cannot express: the listener is registered in the **capture
  // phase** (see the Escape comment below — `useFocusTrap` binds on bubble, which
  // is exactly the ordering that made Escape look inert here), and it must yield
  // wholesale on `guardOpen` rather than on the dialog's own open state. Only the
  // *selector* is shared, which is the duplication #3208 was about.
  useEffect(() => {
    if (guardOpen) return undefined;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Capture phase + stopPropagation, because an open modal owns Escape.
        // The sheet is mounted as a sibling of the Sidebar, whose Browse
        // switcher installs its own document-level Escape listener while it is
        // open — and the switcher is *how you reach this sheet*, so it is still
        // open behind it on the primary entry path. Both listeners sit on
        // `document`, so ordering is registration order and the switcher's is
        // first; on a plain bubble-phase listener its handler ran, moved focus
        // to the Browse trigger, and the guard never appeared. Escape looked
        // inert on a dirty sheet, and a second press was needed to prompt.
        // Only Escape is swallowed — every other key, Tab included, propagates.
        e.stopPropagation();
        requestClose();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusable = getFocusable(dialogRef.current);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable.at(-1)!;
      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handler, true);
    return () => document.removeEventListener('keydown', handler, true);
  }, [guardOpen, requestClose]);

  // A pending key check never blocks (the server re-validates); only a format
  // error or a confirmed "in use" does (ADR-1237 UX §1).
  const canSubmit =
    name.trim().length > 0 &&
    startDate.length > 0 &&
    (way !== 'template' || template !== null) &&
    !keyField.blocksSubmit;

  // Single source for what the commit is called — the button renders it, and the
  // footer's commit note names it. Two hand-kept copies of a control's label is
  // how a note ends up naming a button that is not on screen (rule 316). The
  // pending branch is derived here rather than in the button's JSX for the same
  // reason: a `isPending ? 'Creating…' : label` ternary applied only at the button
  // is a second source, and it is the branch that would make the note name a
  // button nobody can see — while denying a create that is already in flight.
  const commitLabel = way === 'import' ? 'Create & import spreadsheet' : 'Create project';
  const submitLabel = createProject.isPending ? 'Creating…' : commitLabel;

  /**
   * What the user asked for at the moment of commitment (#2710) — fully determined
   * by `way` now that Import is a peer way rather than a second footer button.
   */
  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit || createProject.isPending) return;
    const intent: CreatedProjectIntent =
      way === 'import'
        ? { importCsv: true }
        : way === 'template' && template
          ? { methodology: derived.methodology, templateApplied: true }
          : way === 'blank'
            ? // The derived methodology decides which surface the Blank card's
              // promise actually lives on (#3311) — see createdProjectDestination.
              { methodology: derived.methodology, blank: true }
            : {};
    createProject.mutate(
      {
        name: name.trim(),
        start_date: startDate,
        // Blank is legal: the server derives the key from the name (ADR-1237 §1).
        ...(keyField.value ? { code: keyField.value } : {}),
        // Methodology is never asked here (#2728), so nobody is recorded as setting it
        // (ADR-1721). Blank and Import leave it out: the server resolves the same
        // program-then-workspace default the derived line shows. A template's value
        // has to be sent, marked as filled in rather than chosen.
        ...(way === 'template' && template
          ? { methodology: derived.methodology, methodology_is_default: true }
          : {}),
        ...(selectedProgramId ? { program: selectedProgramId } : {}),
        ...(calendarOverride ? { calendar: calendarOverride } : {}),
        // Omitted entirely when false rather than sent as `false`, so an ordinary
        // create's payload is byte-identical to what it was before #3233.
        ...(startAsDraft ? { start_as_draft: true } : {}),
      },
      {
        // A 400 on `code` (lost a race for the key, reserved word, format) belongs
        // to the key field: show the server's words in its status line and put the
        // user there, leaving every other field as it was.
        onError: (err) => {
          const codeError = extractFieldErrors(err).code;
          if (codeError) {
            keyField.setServerError(codeError);
            keyRef.current?.focus();
          }
        },
        onSuccess: (data) => {
          if (selectedProgramId) {
            void queryClient.invalidateQueries({
              queryKey: ['programs', selectedProgramId, 'projects'],
            });
          }
          // Confirm the create like every other creation moment (rule 185, #2048) —
          // the sheet closes on navigation, so without this the user's first
          // commitment lands silently on an empty Overview.
          toast.success(`Created ${name.trim()}`);
          if (way === 'template' && template) {
            // Fire-and-navigate (#2729, ADR-0789 §4): the sheet never blocks on
            // *seeding* — the server returns 202 and the rows arrive over the
            // board WebSocket as the job completes. It does wait on the 202
            // *dispatch* response itself (a same-request round trip, not the
            // Celery job) so the application id can travel in `intent` and the
            // seeded landing (#2731, ADR-0799 §1) has something to poll the
            // moment it mounts, rather than a landing that races its own banner.
            applyTemplate.mutate(
              { templateId: template.id, projectId: data.id, excludePhases: excludedPhases },
              {
                onSuccess: (applyData) => {
                  onCreated(data.id, {
                    ...intent,
                    templateApplicationId: applyData.application,
                    methodology: derived.methodology,
                  });
                },
                // A failed *dispatch* still leaves a real, empty project — say so
                // rather than letting the skeleton silently not appear, and land
                // without an application id: the seeded landing has nothing to
                // poll, so the schedule renders its normal first-run state.
                onError: () => {
                  toast.error(
                    `Created ${name.trim()}, but couldn't start "${template.name}". Apply it from the project.`,
                  );
                  onCreated(data.id, intent);
                },
              },
            );
            return;
          }
          onCreated(data.id, intent);
        },
      },
    );
  }

  return (
    <>
      {/* Backdrop — click-to-close but never a Tab stop (tabIndex=-1), so the
          first Tab lands on a control inside the dialog, not this invisible
          full-screen button (issue 1357). Hidden on the compact full-screen
          presentation, where the sheet itself fills the viewport. */}
      {!compact && (
        <button
          type="button"
          aria-label="Close dialog"
          tabIndex={-1}
          className="fixed inset-0 z-50 bg-neutral-overlay cursor-default"
          onClick={requestClose}
        />
      )}
      <div
        className={
          compact
            ? 'fixed inset-0 z-[51] flex flex-col'
            : 'fixed inset-0 z-[51] flex items-center justify-center p-4 pointer-events-none'
        }
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="New project"
          className={
            compact
              ? 'flex h-full w-full flex-col overflow-hidden bg-neutral-surface pointer-events-auto'
              : 'w-full max-w-lg max-h-[90vh] overflow-hidden flex flex-col rounded-card border border-neutral-border bg-neutral-surface pointer-events-auto'
          }
        >
          <div className="flex items-center justify-between px-6 pt-6 mb-5">
            <h2 className="text-base font-semibold text-neutral-text-primary">New project</h2>
            {compact && (
              <button
                type="button"
                aria-label="Close dialog"
                onClick={requestClose}
                className="h-8 w-8 rounded-control text-neutral-text-secondary hover:text-neutral-text-primary
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
              >
                ×
              </button>
            )}
          </div>

          {/* Body — the only scrollable region. The footer stays pinned and
              reachable regardless of how tall the Template list gets.

              Order (#3130, design handoff case 01): the way in first, the
              project's own fields after it. The way drives the derived
              methodology, the detail panel and the submit button's label, so it
              reads as the decision the rest of the sheet follows from rather than
              a fourth field below three. Name still takes focus on mount — the
              way cards always open on a valid selection, so the only thing that
              blocks Create is the one field that starts empty. */}
          <div className="flex-1 overflow-y-auto min-h-0">
            <form
              id="new-project-form"
              onSubmit={handleSubmit}
              className="flex flex-col gap-4 px-6 pb-4"
            >
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-neutral-text-secondary">Start from</span>
                <StartWayCards value={way} onChange={setWay} compact={compact} />

                {/* Methodology is derived, not asked (ADR-0041) — states which
                    views this project will carry as a consequence of the way
                    chosen above. Never enforces anything and stays changeable in
                    project settings afterward. */}
                <p className="text-xs text-neutral-text-secondary">
                  <span className="font-medium text-neutral-text-primary">Views: </span>
                  {derived.caption}
                </p>

                {/* Detail panel — swaps by way without changing the sheet's height
                    class (a fixed min-height keeps Template's list from growing
                    the dialog while Blank/Import's shorter copy sits inside it). */}
                <div className="min-h-[9rem]">
                  {way === 'template' ? (
                    <div className="flex flex-col gap-3">
                      <TemplateGallery
                        programId={selectedProgramId}
                        selectedId={template?.id ?? null}
                        onSelect={setTemplate}
                        // Gives the never-published empty state a route to name
                        // instead of prose (#2909). Any project the reader can see
                        // will do: the Settings page states the Project-Manager
                        // gate itself, so a Member who follows the link is told the
                        // rule rather than shown a control that cannot be pressed.
                        publishFrom={publishFrom}
                      />
                      {template && (
                        <TemplatePhasePicker
                          key={template.id}
                          templateId={template.id}
                          templateName={template.name}
                          excluded={excludedPhases}
                          onChange={setExcludedPhases}
                        />
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1 rounded-card border border-neutral-border p-3">
                      <span className="text-sm font-medium text-neutral-text-primary">
                        {WAY_DETAIL[way].title}
                      </span>
                      <span className="text-xs text-neutral-text-secondary">
                        {WAY_DETAIL[way].body(derived.methodology)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* The project's own fields, below the way in. Grouped so the rule
                  divides the two halves of the body rather than hanging off the
                  first <label>, and so the spacing above and below it matches. */}
              <div className="flex flex-col gap-4 pt-4 border-t border-neutral-border">
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-neutral-text-secondary">
                    Name <span aria-hidden="true">*</span>
                  </span>
                  <input
                    ref={nameRef}
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={255}
                    required
                    aria-required="true"
                    aria-invalid={serverNameError ? true : undefined}
                    aria-describedby={serverNameError ? 'new-project-name-error' : undefined}
                    placeholder="My Project"
                    className="h-9 px-3 rounded-control border border-neutral-border bg-neutral-surface
                    text-sm text-neutral-text-primary placeholder:text-neutral-text-secondary
                    focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
                  />
                  {serverNameError && (
                    <span
                      id="new-project-name-error"
                      role="alert"
                      className="text-xs text-semantic-critical"
                    >
                      {serverNameError}
                    </span>
                  )}
                </label>

                {/* Project key (ADR-1237 UX §1). Below Name, above Program; the
                    status line and hint sit outside the <label> so they describe
                    the input rather than becoming part of its name. */}
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor={keyInputId}
                    className="text-xs font-medium text-neutral-text-secondary"
                  >
                    Key
                  </label>
                  <input
                    id={keyInputId}
                    ref={keyRef}
                    type="text"
                    value={keyField.value}
                    onChange={(e) => keyField.onInput(e.target.value)}
                    maxLength={KEY_MAX_LENGTH.project}
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby={`${keyStatusId} ${keyHintId}`}
                    aria-invalid={keyField.blocksSubmit || undefined}
                    className="tppm-mono h-9 w-full md:w-[160px] px-3 rounded-control border border-neutral-border bg-neutral-surface
                    text-sm text-neutral-text-primary placeholder:text-neutral-text-secondary
                    focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
                  />
                  <KeyStatusLine
                    id={keyStatusId}
                    status={keyField.status}
                    onUseSuggestion={(next) => {
                      keyField.applySuggestion(next);
                      keyRef.current?.focus();
                    }}
                  />
                  <span id={keyHintId} className="text-xs text-neutral-text-secondary">
                    Used in links and IDs like PM-T-12. You can change it later.
                  </span>
                </div>

                {/* Program picker (#2673, ADR-0764) — determines rollup, cadence
                  inheritance, and (via effective_methodology/effective_calendar)
                  two of the derived values below. Options are scoped to open
                  programs the caller administers (ADR-0070) — offering anything
                  less would 400 at submit. */}
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-neutral-text-secondary">Program</span>
                  <select
                    value={selectedProgramId ?? ''}
                    onChange={handleProgramChange}
                    disabled={programsLoading}
                    aria-label="Program"
                    style={{ backgroundImage: SELECT_CHEVRON }}
                    // not a placeholder (rule 122 scope): disabled while the request is pending
                    className="h-9 pl-3 pr-8 rounded-control border border-neutral-border bg-neutral-surface
                    text-sm text-neutral-text-primary appearance-none bg-no-repeat bg-[right_0.5rem_center]
                    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
                    disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <option value="">None — standalone project</option>
                    {selectedProgramId && !selectedProgramInEligible && (
                      <option value={selectedProgramId}>
                        {selectedProgramName ?? (programsLoading ? 'Loading…' : 'Unnamed program')}
                      </option>
                    )}
                    {eligiblePrograms.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.code ? `${p.name} (${p.code})` : p.name}
                      </option>
                    ))}
                  </select>
                  <span className="text-xs text-neutral-text-secondary">
                    Groups this project for shared rollup and cadence. You can move it to a
                    different program later from project settings.
                  </span>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-neutral-text-secondary">
                    Start date <span aria-hidden="true">*</span>
                  </span>
                  <input
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    required
                    aria-required="true"
                    aria-invalid={serverStartDateError ? true : undefined}
                    aria-describedby={
                      serverStartDateError ? 'new-project-start-date-error' : undefined
                    }
                    className="h-9 px-3 rounded-control border border-neutral-border bg-neutral-surface
                    text-sm text-neutral-text-primary
                    focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
                  />
                  {serverStartDateError && (
                    <span
                      id="new-project-start-date-error"
                      role="alert"
                      className="text-xs text-semantic-critical"
                    >
                      {serverStartDateError}
                    </span>
                  )}
                </label>
              </div>

              {/* A key rejection is shown in the key's own status line instead. */}
              {createBannerLines.length > 0 && (
                <div role="alert" className="flex flex-col gap-0.5 text-xs text-semantic-critical">
                  {createBannerLines.map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </div>
              )}
              {createProject.isError && !createHasReadableReason && (
                <p role="alert" className="text-xs text-semantic-critical">
                  Failed to create project. Please try again.
                </p>
              )}
            </form>
          </div>

          {/* Footer — pinned below the scroller, and the home of the working
              calendar (#3130, design handoff case 01: "template / blank / import,
              calendar in the footer"). Both the calendar and the commit note stay
              on screen however tall the Template list grows, which is the point of
              pinning them rather than letting them scroll away above it.

              The submit button is outside the <form> DOM subtree but still
              participates in it via the `form` attribute, so Enter-to-submit and
              the Create click both work. The calendar select sits outside the form
              too and is unaffected: it is controlled React state read straight out
              of `calendarOverride` at submit, never a form field. */}
          <div className="flex flex-col gap-3 border-t border-neutral-border px-6 pb-6 pt-4">
            <StartCalendarPicker
              value={calendarOverride}
              onChange={setCalendarOverride}
              inherited={inheritedCalendar}
              // Keeps implicit submission alive now that this field sits outside
              // the <form> subtree — without it, Enter submits from Name, Program
              // and Start date but silently does nothing from here, which is the
              // kind of inconsistency a keyboard user reads as a broken field.
              formId="new-project-form"
            />

            {/* States what pressing Create actually does. Read the `commitNote`
                docblock before rewording it — the handoff's version of this line
                describes a draft lifecycle the sheet does not have.

                Suppressed while the create is in flight: at that point the
                sentence is simply false, and rule 316 prefers rendering nothing
                to rendering a confident wrong one. The button is disabled and
                reads "Creating…" throughout that window, so nothing is left
                unexplained. */}
            {/* Create as a draft (#3233).

                Sits in the footer beside the calendar for the same reason the calendar
                does (ADR-0441): its default is already resolved and correct for most
                projects, so it belongs next to the commit rather than between the fields
                and the choice that drives them.

                This wires the FIRST half of the handoff's draft design only. The second
                half — writing the row on the first keystroke — stays rejected: it would
                fire a real `project.created` webhook at subscribers for every abandoned
                sheet. "Leaving is free" is still worth building as persistence of this
                sheet's state rather than a server row, and still owes a `ux-design` pass
                and rule 217. See the component docblock.

                The consequence is stated, not implied. A user choosing "draft" is opting
                the project out of four aggregates, and `DRAFT_EXCLUSION_SENTENCE` is the
                single owner of that phrase (rule 328) — the header line and the commit
                sheet render the same string, so the three cannot drift. */}
            <div className="flex items-start gap-2">
              <input
                id="new-project-start-as-draft"
                type="checkbox"
                checked={startAsDraft}
                onChange={(e) => setStartAsDraft(e.target.checked)}
                disabled={createProject.isPending}
                aria-describedby="new-project-start-as-draft-note"
                className="mt-0.5 h-4 w-4 shrink-0 rounded-chip border-neutral-border
                  accent-brand-primary focus:outline-none focus:ring-2
                  focus:ring-brand-primary focus:ring-offset-1"
              />
              <div className="flex flex-col gap-0.5">
                <label
                  htmlFor="new-project-start-as-draft"
                  className="text-sm text-neutral-text-primary"
                >
                  Create as a draft
                </label>
                <p
                  id="new-project-start-as-draft-note"
                  className="text-xs text-neutral-text-secondary"
                >
                  {DRAFT_EXCLUSION_SENTENCE}
                </p>
              </div>
            </div>

            {!createProject.isPending && (
              <p id={COMMIT_NOTE_ID} className="text-xs text-neutral-text-secondary">
                {commitNote(commitLabel)}
              </p>
            )}

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={requestClose}
                disabled={createProject.isPending}
                className="h-9 px-4 rounded-control text-sm font-medium border border-neutral-border
                  text-neutral-text-secondary hover:text-neutral-text-primary
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="new-project-form"
                disabled={!canSubmit || createProject.isPending}
                // Announced on focus, when the user is about to commit — the note
                // is the answer to "what does this button do?", so it belongs in
                // the description rather than in the accessible name (rule 316).
                aria-describedby={COMMIT_NOTE_ID}
                // not a placeholder (rule 122 scope): disabled while the request is pending, or until the required input is provided
                className="h-9 px-4 rounded-control text-sm font-medium bg-brand-primary text-neutral-text-inverse
                  disabled:opacity-50 disabled:cursor-not-allowed hover:bg-brand-primary-dark
                  focus:outline-none focus:ring-2 focus:ring-white
                  focus:ring-offset-2 focus:ring-offset-brand-primary"
              >
                {createProject.isPending ? 'Creating…' : submitLabel}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/*
        Rendered last so it stacks above the sheet (z-[60] vs z-[51]) and mounts
        after it, which is what lets its own `useFocusTrap` take focus from the
        sheet's. Nothing is written before Create is pressed, so "discard" here
        costs the user only what they typed — hence the shared non-destructive
        copy rather than a bespoke warning.
      */}
      {guardOpen && <UnsavedChangesDialog onKeepEditing={keepEditing} onDiscard={discard} />}
    </>
  );
}
