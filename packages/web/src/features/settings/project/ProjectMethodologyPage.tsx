import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { INHERIT_SOURCE, inheritedFromLead } from '../components/provenance';
import { SettingsPageTitle, SettingsSubHeading, type SettingsBlockProps } from '../SettingsShell';
import { FieldHelp } from '@/components/FieldHelp';
import { QueryErrorState } from '@/components/QueryErrorState';
import { ReadOnlyIndicator } from '../components/ReadOnlyIndicator';
import { InheritableSelectField } from '../components/InheritableSelectField';
import { ESTIMATION_SCALE_HINT, ESTIMATION_SCALE_OPTIONS } from '../estimationScale';
import { MethodologyProvenanceLine } from '../components/MethodologyProvenanceLine';
import { useMethodologyProvenance } from '../hooks/useMethodologyProvenance';
import { useDirtyForm } from '../hooks/useDirtyForm';
import { useWorkspaceSettings } from '../hooks/useWorkspaceSettings';
import {
  MethodologyFlipWarningDialog,
  type FlipImpact,
  type MethodologyFlipTarget,
} from './MethodologyFlipWarningDialog';
import { useMethodologyFlipImpact } from './useMethodologyFlipImpact';
import { useProjectId } from '@/hooks/useProjectId';
import { useProject } from '@/hooks/useProject';
import { useUpdateProject } from '@/hooks/useProjectMutations';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useSprints } from '@/hooks/useSprints';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { ROLE_SCHEDULER } from '@/lib/roles';
import type { Methodology } from '@/types';
import type { EstimationMode, EstimationScale } from '@/api/types';

// Estimate-governance modes (ADR-0041, #2018). Ordered least → most restrictive.
const ESTIMATION_MODE_OPTIONS: Array<{ id: EstimationMode; label: string; hint: string }> = [
  { id: 'open', label: 'Open', hint: 'Any member can write task estimates.' },
  {
    id: 'suggest_approve',
    label: 'Suggest & Approve',
    hint: 'Members propose estimates; a Scheduler approves them.',
  },
  { id: 'pm_only', label: 'PM Only', hint: 'Only Schedulers can write estimates.' },
];

/**
 * Project > Methodology settings page (ADR-0107, issue 955 / issue 1169).
 *
 * Methodology cascades Workspace → Program → Project but is NOT-NULL at every
 * scope — there is no null "inherit" sentinel. Inheritance is therefore
 * POLICY-driven, not override-presence driven: the workspace's
 * `methodologyOverridePolicy` decides whether this picker is editable.
 *
 *  - SUGGEST (or OSS ENFORCE with no enterprise provider) → editable. The
 *    project's own `methodology` wins; "Inherited from the {program|workspace}
 *    default: X" is shown as informational context. The scope noun is not
 *    hard-coded — `inherited_methodology` resolves program → workspace, so a
 *    project inside a program is reading its PROGRAM's value (#3293).
 *  - INHERIT (or active Enterprise ENFORCE) → read-only. The effective
 *    methodology is the workspace default; the picker is locked and explains
 *    why. The server is the source of truth — a PATCH under lock is rejected
 *    403 — so this is a render-gate that spares the user a doomed save, not the
 *    enforcement itself.
 *
 * The page reads the policy from the workspace settings (a global GET) rather
 * than re-deriving it, so the picker's editability and the server's enforcement
 * share one signal.
 */

const METHODS: Array<{
  id: Methodology;
  label: string;
  tagline: string;
  accent: string;
  /** Selected-card wash. Theme-aware: the card's body text is a mode-aware token (#4621). */
  selectedBg: string;
  features: string[];
}> = [
  {
    id: 'AGILE',
    label: 'Agile',
    tagline: 'Sprints, story points, velocity. No baselines, no critical path.',
    accent: '#7C3AED',
    selectedBg: 'rgba(124,58,237,.10)',
    features: ['Sprint planning & retros', 'Story points (Fibonacci)', 'Burndown & velocity'],
  },
  {
    id: 'WATERFALL',
    label: 'Waterfall',
    tagline: 'Phases, gates, baselines, CPM. No sprints.',
    accent: '#3E8C6D',
    selectedBg: 'var(--sem-on-track-bg)',
    features: [
      'WBS → Schedule → Baseline',
      'CPM with all 4 dependency types',
      'Earned value metrics',
    ],
  },
  {
    id: 'HYBRID',
    label: 'Hybrid',
    tagline: 'Phases & gates at top; sprints inside delivery phases.',
    accent: '#C17A10',
    selectedBg: 'var(--sem-warning-bg)',
    features: [
      'Phase gates at program level',
      '2-week sprints in delivery',
      'Gantt outer · Board inner',
    ],
  },
];

/**
 * Drop the impacts there is nothing to warn about.
 *
 * A zero count goes; a `null` stays. A failed read is "cannot rule it out", not
 * "none" (#3313) — dropping it would let an unrelated outage suppress the one
 * warning this flip has.
 */
function keepWarnable(impacts: FlipImpact[]): FlipImpact[] {
  return impacts.filter((i) => i.count === null || i.count > 0);
}

/** Stable empty list for "no flip pending", so `handleSave`'s identity is stable. */
const NO_IMPACTS: FlipImpact[] = [];

/**
 * Which flip-warning dialog (if any) a pending methodology change should trigger.
 *
 * HYBRID hides nothing, so a flip to it never warns; nor does any flip whose
 * destination hides only things this project does not have (#2619, #3294).
 */
function resolveFlipTarget(
  methodology: Methodology,
  initial: Methodology,
  waterfallImpacts: FlipImpact[],
  agileImpacts: FlipImpact[],
): MethodologyFlipTarget | null {
  if (methodology === 'WATERFALL' && initial !== 'WATERFALL' && waterfallImpacts.length > 0) {
    return 'WATERFALL';
  }
  if (methodology === 'AGILE' && initial !== 'AGILE' && agileImpacts.length > 0) {
    return 'AGILE';
  }
  return null;
}

const PROVENANCE_ID = 'project-methodology-provenance';

const METHOD_LABEL: Record<Methodology, string> = {
  AGILE: 'Agile',
  WATERFALL: 'Waterfall',
  HYBRID: 'Hybrid',
};

export function ProjectMethodologyPage({ embedded, docsHref }: SettingsBlockProps = {}) {
  const projectId = useProjectId();
  const {
    data: project,
    isLoading: projectLoading,
    isError: projectFailed,
    error: projectError,
    refetch: refetchProject,
  } = useProject(projectId);
  const updateProject = useUpdateProject(projectId);
  const { role } = useCurrentUserRole(projectId);
  const {
    data: ws,
    isError: wsFailed,
    error: wsError,
    refetch: refetchWs,
  } = useWorkspaceSettings();
  const itl = useIterationLabel(projectId);
  // Keyed on this project's own saved value, never the pending pick and never the value a
  // workspace lock puts in force: the line reports this project's own record.
  const provenance = useMethodologyProvenance(
    projectId ? `/projects/${projectId}` : undefined,
    project?.methodology,
  );
  const provenanceId = provenance.status === 'unknown' ? undefined : PROVENANCE_ID;
  // Existing sprints (any state) this project already carries — the flip-warning
  // check below (issue #2619) needs the count regardless of methodology, so this
  // is unconditional rather than gated on the pending selection.
  // `totalCount` is the server's `count`, NOT `sprints.length`: the list is
  // page-1 only, and this number is rendered to the user in the dialog, so a
  // project with more sprints than one page would understate its own risk in
  // the one sentence written to convey it (#3313).
  const {
    totalCount: sprintCount,
    isLoading: sprintsLoading,
    error: sprintsError,
  } = useSprints(projectId);
  const [methodology, setMethodology] = useState<Methodology>('HYBRID');
  const [estimationMode, setEstimationMode] = useState<EstimationMode>('open');
  // Estimation-scale override (ADR-0510, #2027). null = inherit program/workspace.
  const [estimationScale, setEstimationScale] = useState<EstimationScale | null>(null);
  const seededProjectIdRef = useRef<string | null>(null);
  const [initial, setInitial] = useState<Methodology>('HYBRID');
  const [initialEstimationMode, setInitialEstimationMode] = useState<EstimationMode>('open');
  const [initialEstimationScale, setInitialEstimationScale] = useState<EstimationScale | null>(
    null,
  );
  // The other three things a flip hides (#3294): the product backlog, which
  // WATERFALL hides alongside sprints, and the task/dependency population behind
  // Schedule + Calendar, which AGILE hides.
  //
  // Read only while a methodology change is actually pending, unlike the sprints
  // query above. The consolidated settings page mounts every section at once, so
  // an unconditional read fires three counts on every project settings route —
  // `/settings/team` included — and `GET /tasks/?project=…` is not free on a
  // large project. Starting them on the card click is safe because they are also
  // readiness inputs: `apiReady` below withholds the save until they settle, so
  // the trigger is still never evaluated against a count nobody knows yet
  // (#3313). It also stops the estimation controls being held behind three reads
  // that have nothing to do with them.
  const flipImpact = useMethodologyFlipImpact(projectId, methodology !== initial);
  // Consent gate on a flip that would hide data this project already has (#2619,
  // widened to every hidden view by #3294) — resolved by
  // MethodologyFlipWarningDialog; `handleSave` awaits it before the PATCH ever
  // fires. `null` when no dialog is open.
  //
  // The target and its counts are SNAPSHOT here rather than re-derived on each
  // render. The counts behind them are live queries: a window-focus refetch
  // while the dialog is open could drop the trigger to zero, unmount the dialog
  // mid-decision, and leave `handleSave` awaiting a promise nothing will ever
  // resolve — a permanently stuck save bar. What the user is answering is the
  // question they were asked.
  const [pendingFlip, setPendingFlip] = useState<{
    target: MethodologyFlipTarget;
    impacts: FlipImpact[];
    resolve: (ok: boolean) => void;
  } | null>(null);
  // True from the instant the user confirms the flip until the PATCH settles
  // (#3298). The dialog is held mounted across that whole window — see the
  // `onConfirm` note at its call site — so its `Switching…` state is reachable.
  // This flag brackets the mutation rather than reading `updateProject.isPending`
  // because that value is still false in the turn between resolving the confirm
  // promise and `mutateAsync` being called, which would flash an enabled,
  // un-labelled confirm button, and it is also true for saves that never opened
  // this dialog.
  const [flipPending, setFlipPending] = useState(false);

  useEffect(() => {
    if (!project || seededProjectIdRef.current === project.id) return;
    seededProjectIdRef.current = project.id;
    setMethodology(project.methodology);
    setInitial(project.methodology);
    setEstimationMode(project.estimation_mode as EstimationMode);
    setInitialEstimationMode(project.estimation_mode as EstimationMode);
    setEstimationScale(project.estimation_scale);
    setInitialEstimationScale(project.estimation_scale);
  }, [project]);

  // A failed sprints read is "cannot rule out sprints", not "no sprints" (#3313).
  // The count defaults to 0 on error, and treating that as an all-clear silently
  // suppresses the one warning that exists for this flip — so the safe direction
  // is to warn, and the dialog says the count is unknown rather than claiming 0.
  // (Loading needs no equivalent branch: `apiReady` below withholds the save
  // until the query settles, so by the time `handleSave` can run this is either
  // a real count or a real error — never a not-yet-known 0.)
  const sprintCountUnknown = sprintsError !== null;

  // What each destination would hide, in the order the dialog names it (#3294).
  //
  // WATERFALL hides `sprints` AND `product-backlog` (methodologyTabs.ts); #2619
  // counted only the first, so a groomed-but-sprintless project flipped in
  // silence — the case a Product Owner most needs the gate for. AGILE is the
  // mirror that issue never wrote: it hides `schedule` and `calendar`, so a PM's
  // dates, dependency network and critical path leave the nav. HYBRID→AGILE
  // counts too — a Hybrid project's outer plan IS a Gantt.
  //
  // Memoized because `handleSave` closes over the chosen list: a fresh array
  // each render would give the callback a new identity on every render, and
  // `useDirtyForm` holds it.
  const waterfallImpacts = useMemo(
    () =>
      keepWarnable([
        { kind: 'sprints', count: sprintCountUnknown ? null : sprintCount },
        { kind: 'backlog', count: flipImpact.backlogCount },
      ]),
    [sprintCountUnknown, sprintCount, flipImpact.backlogCount],
  );
  const agileImpacts = useMemo(
    () =>
      keepWarnable([
        { kind: 'tasks', count: flipImpact.taskCount },
        { kind: 'dependencies', count: flipImpact.dependencyCount },
      ]),
    [flipImpact.taskCount, flipImpact.dependencyCount],
  );
  const flipTarget = resolveFlipTarget(methodology, initial, waterfallImpacts, agileImpacts);
  const flipImpacts =
    flipTarget === 'AGILE'
      ? agileImpacts
      : flipTarget === 'WATERFALL'
        ? waterfallImpacts
        : NO_IMPACTS;

  const handleSave = useCallback(async () => {
    if (flipTarget !== null) {
      const target = flipTarget;
      const impacts = flipImpacts;
      const confirmed = await new Promise<boolean>((resolve) =>
        setPendingFlip({ target, impacts, resolve }),
      );
      if (!confirmed) return; // Leaves the form dirty — the save bar stays armed.
    }
    // Send only what actually changed. `methodology` is 403'd under a workspace
    // override lock, so bundling an unchanged methodology with an estimation_mode
    // change would sink the whole PATCH — estimation is independent of that lock.
    const payload: Parameters<typeof updateProject.mutateAsync>[0] = {};
    if (methodology !== initial) payload.methodology = methodology;
    if (estimationMode !== initialEstimationMode) payload.estimation_mode = estimationMode;
    if (estimationScale !== initialEstimationScale) payload.estimation_scale = estimationScale;
    try {
      await updateProject.mutateAsync(payload);
    } finally {
      // Dismiss the flip dialog only once the write has settled — success OR
      // failure. Holding it open until here is what makes `Switching…` reachable;
      // closing it in `onConfirm` (as this did before #3298) unmounted the dialog
      // before the request had even started, so a slow PATCH showed nothing.
      // No-ops when no dialog was opened.
      setPendingFlip(null);
      setFlipPending(false);
    }
    setInitial(methodology);
    setInitialEstimationMode(estimationMode);
    setInitialEstimationScale(estimationScale);
  }, [
    flipTarget,
    flipImpacts,
    updateProject,
    methodology,
    initial,
    estimationMode,
    initialEstimationMode,
    estimationScale,
    initialEstimationScale,
  ]);

  const handleReset = useCallback(() => {
    setMethodology(initial);
    setEstimationMode(initialEstimationMode);
    setEstimationScale(initialEstimationScale);
  }, [initial, initialEstimationMode, initialEstimationScale]);

  // The workspace locks overrides under INHERIT (always) or active Enterprise
  // ENFORCE. OSS never has an active ENFORCE provider, so ENFORCE behaves like
  // SUGGEST here and the picker stays editable. The effective methodology then
  // equals the workspace default regardless of the project's own value.
  const lockedByPolicy = ws?.methodologyOverridePolicy === 'inherit';
  // Below Scheduler the picker is read-only (writes are gated server-side); gate
  // pessimistically while the role query loads. `methodology` is in the
  // serializer's `_SCHEDULER_WRITABLE_FIELDS`, so Scheduler+ may change it under
  // the ADR-0041 role model — the UI must not be stricter than the API (#2019).
  const canEdit = !lockedByPolicy && role !== null && role >= ROLE_SCHEDULER;
  // Estimate governance is Scheduler+ but is NOT subject to the methodology
  // override lock (that policy governs methodology inheritance only, #2018).
  const canEditEstimation = role !== null && role >= ROLE_SCHEDULER;

  useDirtyForm({
    values: { methodology, estimation_mode: estimationMode, estimation_scale: estimationScale },
    initialValues: {
      methodology: initial,
      estimation_mode: initialEstimationMode,
      estimation_scale: initialEstimationScale,
    },
    onSave: handleSave,
    onReset: handleReset,
    // Arm the save bar when EITHER control is editable — estimation stays editable
    // even when methodology is locked by the workspace policy.
    //
    // Every flip-impact read is a readiness input too (#3313, widened by #3294).
    // `flipTarget` is evaluated inside `handleSave`, and each count reads 0 until
    // its query settles — so a save that lands in that window checks the trigger
    // against counts nobody knows yet, finds nothing, and skips the consent
    // dialog on timing alone. `apiReady: false` is the hard stop, not just a
    // hidden button: `useDirtyForm` folds it into `dirty`, and `triggerSave` runs
    // only dirty sections — so the keyboard shortcut and a stale bar are covered
    // as well. This holds the estimation controls with it, which is the honest
    // trade: the section registers as one unit, and the wait is a handful of
    // already-in-flight count-only GETs.
    apiReady:
      !!project && !sprintsLoading && !flipImpact.isLoading && (canEdit || canEditEstimation),
  });

  // Gate on BOTH the project and the workspace settings: until both resolve,
  // `effective`/`inherited` and `lockedByPolicy` would fall back to defaults
  // (HYBRID selected, unlocked) and momentarily render a wrong, concrete-looking
  // selection — the opposite of an INHERIT lock. The skeleton avoids that flash.
  // A failed GET must read as broken, not as a stuck skeleton (rule 246, #3298).
  // Both reads are checked because the skeleton below waits on BOTH: a dead
  // GET /workspace/ leaves `ws === undefined` and stalls this page just as surely
  // as a dead project GET, and neither previously surfaced anything at all.
  // `inline` (polite) for the same reason as the workspace page — this is one
  // block inside "How this team works", whose sibling blocks still work.
  if (projectFailed || wsFailed) {
    return (
      <div>
        <SettingsPageTitle embedded={embedded} docsHref={docsHref} title="Methodology" />
        <div className="px-6 py-8">
          <QueryErrorState
            variant="inline"
            message="Couldn't load this project's methodology."
            // Retry only what actually failed — re-running a request that
            // succeeded would evict a warm cache entry for no reason.
            onRetry={() => {
              if (projectFailed) void refetchProject();
              if (wsFailed) void refetchWs();
            }}
            error={projectFailed ? projectError : wsError}
          />
        </div>
      </div>
    );
  }

  // Deliberately NOT gated on the sprints read. That query is a readiness input
  // for the SAVE (see `apiReady` above), not for anything rendered here — and
  // holding the whole block on a skeleton for it would drop the block heading
  // that the settings jump strip scrolls to and focuses.
  if (projectLoading || !project || ws === undefined) {
    return (
      <div className="px-6 py-8 space-y-3">
        <div className="h-16 rounded-card bg-neutral-surface-raised motion-safe:animate-pulse" />
        <div className="grid grid-cols-3 gap-3.5">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-40 rounded-card bg-neutral-surface-raised motion-safe:animate-pulse"
            />
          ))}
        </div>
      </div>
    );
  }

  const effective = project.effective_methodology;
  const inherited = project.inherited_methodology;
  // Which scope `inherited_methodology` actually resolved from (#3293).
  // `resolve_inherited_methodology` skips this project's own value and takes its
  // program's when it has one — and a program's methodology is NOT-NULL, so it
  // always answers. Membership alone therefore decides the scope; comparing the
  // values instead would misname it whenever a program happens to agree with the
  // workspace. Under an active workspace lock the inherited value IS the
  // workspace default, but that branch renders the locked sentence instead, so
  // this only reads on the unlocked path. Truthiness, not `!== null`: a payload
  // from an older cache can omit `program`, and "workspace" is the claim that is
  // safe to make without it.
  const inheritedScope = project.program ? 'program' : 'workspace';

  return (
    <div>
      <SettingsPageTitle
        embedded={embedded}
        docsHref={docsHref}
        title="Methodology"
        subtitle="The planning methodology (delivery model) for this project. It drives which planning surfaces — Board, Schedule, Sprints — appear."
      />

      <div className="px-6 pb-8 max-w-[920px] space-y-6">
        {/* Inheritance context banner */}
        <div className="rounded-card border border-neutral-border bg-neutral-surface-sunken px-4 py-3">
          {lockedByPolicy ? (
            <p className="text-[13px] text-neutral-text-primary">
              This workspace requires every project to use its default methodology —{' '}
              <span className="font-semibold">{METHOD_LABEL[effective]}</span>. The picker below is
              read-only. A workspace admin can relax this on the workspace Methodology page.
            </p>
          ) : (
            <p className="text-[13px] text-neutral-text-secondary">
              {inheritedFromLead(INHERIT_SOURCE[inheritedScope])}{' '}
              <span className="font-semibold text-neutral-text-primary">
                {METHOD_LABEL[inherited]}
              </span>
              . Choose a method below to override it for this project only.
            </p>
          )}
        </div>

        {/* Method cards */}
        <section aria-labelledby="method-heading" data-settings-field="Methodology">
          {/* This page has no ReadOnlyFieldset, so the ⓘ renders unconditionally and stays
              clickable for every role — purely informational, never a disabled-fieldset
              dead affordance (web-rule 122). */}
          <div className="mb-3 flex items-center gap-1.5">
            <SettingsSubHeading
              id="method-heading"
              className="text-[11px] font-semibold tracking-[.08em] uppercase text-neutral-text-secondary"
            >
              {lockedByPolicy ? 'Workspace methodology' : 'Methodology for this project'}
            </SettingsSubHeading>
            <FieldHelp
              label="Methodology"
              body="The planning model that drives which surfaces this project shows. Waterfall gives you phases, gates, baselines, and the critical path. Agile gives you sprints, story points, and velocity. Hybrid nests sprints inside phase gates. Every project carries its own methodology: it starts from the program or workspace default when the project is created, and changing that default afterward does not change this project — unless the workspace requires its default, in which case this picker is read-only."
              docHref="features/methodology-preset/#the-matrix"
            />
          </div>
          {!canEdit ? (
            <ReadOnlyIndicator
              label="Methodology"
              value={METHOD_LABEL[lockedByPolicy ? effective : methodology]}
              provenance={
                lockedByPolicy ? 'locked by workspace policy' : 'managed by the project scheduler'
              }
              describedBy={provenanceId}
            />
          ) : (
            <div
              className="grid grid-cols-3 gap-3.5"
              role="radiogroup"
              aria-labelledby="method-heading"
              aria-describedby={provenanceId}
            >
              {METHODS.map((m) => {
                const isSelected = (lockedByPolicy ? effective : methodology) === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      if (canEdit) setMethodology(m.id);
                    }}
                    disabled={!canEdit}
                    role="radio"
                    aria-checked={isSelected}
                    className={[
                      'text-left rounded-card border p-4 transition-colors',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
                      !canEdit ? 'cursor-not-allowed' : '',
                      isSelected
                        ? 'border-2'
                        : 'border border-neutral-border bg-neutral-surface-raised hover:bg-neutral-surface-sunken',
                      !canEdit && !isSelected ? 'opacity-60' : '',
                    ].join(' ')}
                    style={
                      isSelected
                        ? { borderColor: m.accent, background: m.selectedBg, color: m.accent }
                        : {}
                    }
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span
                        data-testid="method-chip"
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-chip text-[11px] font-semibold text-neutral-text-primary"
                        style={{ background: m.selectedBg }}
                      >
                        <span
                          className="w-1.5 h-1.5 rounded-full"
                          style={{ background: m.accent }}
                          aria-hidden="true"
                        />
                        {m.label}
                      </span>
                      {isSelected && (
                        <span
                          className="w-4 h-4 rounded-full flex items-center justify-center shrink-0 text-white"
                          style={{ background: m.accent }}
                        >
                          <svg
                            width="10"
                            height="10"
                            viewBox="0 0 16 16"
                            fill="none"
                            aria-hidden="true"
                          >
                            <path
                              d="M3 8l4 4 6-7"
                              stroke="currentColor"
                              strokeWidth="2.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </span>
                      )}
                    </div>
                    <p className="text-[12px] text-neutral-text-secondary mb-3 leading-snug">
                      {m.tagline}
                    </p>
                    <ul className="space-y-1">
                      {m.features.map((f) => (
                        <li
                          key={f}
                          className="text-[11px] text-neutral-text-secondary flex items-start gap-1.5"
                        >
                          <span
                            className="w-1 h-1 rounded-full bg-neutral-text-disabled mt-[5px] shrink-0"
                            aria-hidden="true"
                          />
                          {f}
                        </li>
                      ))}
                    </ul>
                  </button>
                );
              })}
            </div>
          )}
          <MethodologyProvenanceLine
            id={PROVENANCE_ID}
            scope="project"
            value={project.methodology}
            provenance={provenance}
          />
        </section>

        {/* Estimate governance (ADR-0041, #2018). Scheduler+-writable, independent of
            the methodology override lock. Disabled below Scheduler to match this page's
            methodology picker; #2057 migrates both to the ADR-0133 read-only pattern. */}
        <section aria-labelledby="estimation-heading">
          <div className="mb-3 flex items-center gap-1.5">
            <SettingsSubHeading
              id="estimation-heading"
              className="text-[11px] font-semibold tracking-[.08em] uppercase text-neutral-text-secondary"
            >
              Estimate governance
            </SettingsSubHeading>
            <FieldHelp
              label="Estimate governance"
              body="Who may write task estimates, and whether they need approval. Open lets any member write estimates directly. Suggest & Approve lets members propose estimates that a Scheduler approves. PM Only limits writing estimates to Schedulers. This is independent of the methodology lock — Scheduler+ can always change it."
              docHref="features/methodology-preset/"
            />
          </div>
          <div className="relative inline-block w-[240px]">
            <select data-settings-field="Estimate governance"
              value={estimationMode}
              onChange={(e) => setEstimationMode(e.target.value as EstimationMode)}
              disabled={!canEditEstimation}
              aria-label="Estimate governance"
              className="w-full h-8 pl-2.5 pr-8 rounded-control border border-neutral-border bg-neutral-surface-raised text-[13px] text-neutral-text-primary appearance-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary disabled:cursor-not-allowed disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary"
            >
              {ESTIMATION_MODE_OPTIONS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
            <svg
              className="pointer-events-none absolute right-2.5 top-2.5 text-neutral-text-secondary"
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </div>
          <p className="mt-1.5 text-[12px] text-neutral-text-secondary max-w-[440px]">
            {ESTIMATION_MODE_OPTIONS.find((o) => o.id === estimationMode)?.hint} Consumed by the
            estimate-approval flow on tasks.
          </p>
        </section>

        {/* Estimation scale (ADR-0510, #2027). Scheduler+-writable (PO/team territory),
            inheritable Workspace → Program → Project. Display/input-only — it governs the
            point picker/labels, never the stored story_points integer. */}
        <section aria-labelledby="estimation-scale-heading" data-settings-field="Estimation scale">
          <div className="mb-3 flex items-center gap-1.5">
            <SettingsSubHeading
              id="estimation-scale-heading"
              className="text-[11px] font-semibold tracking-[.08em] uppercase text-neutral-text-secondary"
            >
              Estimation scale
            </SettingsSubHeading>
            <FieldHelp
              label="Estimation scale"
              body="The scale this project sizes backlog items in — Fibonacci points, a linear 1–10 scale, or T-shirt sizes. It governs the point picker and labels only; T-shirt sizes map to points behind the scenes, so velocity and rollups are unaffected. Inherits the program or workspace default unless you override it here."
              docHref="features/methodology-preset/"
            />
          </div>
          <InheritableSelectField
            value={estimationScale}
            onChange={setEstimationScale}
            inherited={project.inherited_estimation_scale}
            options={ESTIMATION_SCALE_OPTIONS}
            inheritFromLabel="the program or workspace default"
            ariaLabel="Estimation scale"
            scopeNoun="project"
            canEdit={canEditEstimation}
          />
          <p className="mt-1.5 text-[12px] text-neutral-text-secondary max-w-[440px]">
            {ESTIMATION_SCALE_HINT}
          </p>
        </section>
      </div>

      {pendingFlip && (
        <MethodologyFlipWarningDialog
          // Target and counts as they were when the question was asked — see the
          // snapshot note on `pendingFlip`. Only the non-zero (or unknown) counts
          // reach here; a `null` count means that read failed, so the dialog says
          // the number is unknown rather than printing a 0 it cannot stand behind.
          target={pendingFlip.target}
          impacts={pendingFlip.impacts}
          itl={itl}
          pending={flipPending}
          onCancel={() => {
            pendingFlip.resolve(false);
            setPendingFlip(null);
          }}
          onConfirm={() => {
            // Switch the dialog to its pending state and leave it mounted;
            // `handleSave`'s finally closes it once the PATCH settles. Resolving
            // and unmounting here made `pending` unobservable by construction.
            setFlipPending(true);
            pendingFlip.resolve(true);
          }}
        />
      )}
    </div>
  );
}
