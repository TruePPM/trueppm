import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ExportEncryptionFields } from '../ExportEncryptionFields';
import {
  EMPTY_ENCRYPTION_DRAFT,
  type EncryptionDraft,
  encryptionLabel,
  encryptionProblem,
  exportStartBody,
} from '../exportEncryption';
import { SettingsPageTitle, FieldRow } from '../SettingsShell';
import { FieldHelp } from '@/components/FieldHelp';
import { DateFormatEcho } from '@/components/DateFormatEcho';
import { MemberPicker } from '../components/MemberPicker';
import { ReadOnlyFieldset } from '../components/ReadOnlyFieldset';
import { DangerZoneLink } from '../components/DangerZoneLink';
import { MethodologyProvenanceLine } from '../components/MethodologyProvenanceLine';
import { useMethodologyProvenance } from '../hooks/useMethodologyProvenance';
import { useDirtyForm } from '../hooks/useDirtyForm';
import { useProgram } from '@/hooks/useProgram';
import { useUpdateProgram } from '@/hooks/useProgramMutations';
import { useWorkspaceSettings } from '../hooks/useWorkspaceSettings';
import { InheritableIterationLabelField } from '../components/InheritableIterationLabelField';
import { InheritableToggleField } from '../components/InheritableToggleField';
import { InheritableNumberField } from '../components/InheritableNumberField';
import { InheritableSelectField } from '../components/InheritableSelectField';
import { MC_ATTRIBUTION_OPTIONS, MC_ATTRIBUTION_HINT, MC_HISTORY_HINT } from '../forecastHistory';
import { bundleButtonLabel, exportErrorText, exportStatusLabel } from '../exportJobDisplay';
import {
  DURATION_CHANGE_POLICY_OPTIONS,
  DURATION_CHANGE_POLICY_HINT,
} from '../durationChangePolicy';
import { ESTIMATION_SCALE_OPTIONS, ESTIMATION_SCALE_HINT } from '../estimationScale';
import { DEFAULT_ITERATION_LABEL } from '@/lib/iterationLabel';
import { useExportProgramSeed } from '@/hooks/useProgramSeedIo';
import {
  downloadProgramExport,
  useProgramExportJob,
  useStartProgramExport,
} from '../hooks/useProgramExport';
import { ROLE_ADMIN } from '@/lib/roles';
import { MethodologyAlignOffer } from './MethodologyAlignOffer';
import type {
  DurationChangePercentPolicy,
  EstimationScale,
  MCAttributionAudience,
  ProgramHealth,
  ProgramMethodology,
  ProgramVisibility,
} from '@/api/types';
import {
  MC_HISTORY_RETENTION_MAX,
  MC_HISTORY_RETENTION_MIN,
  NEAR_CRITICAL_THRESHOLD_MAX,
  NEAR_CRITICAL_THRESHOLD_MIN,
} from '@/api/types';
import { PROGRAM_ACCENT_SWATCHES, contrastText } from '@/features/programs/programColor';
import { HEALTH_BAND_LABEL } from '@/lib/healthBand';
import { useProgramId } from '@/hooks/useProgramId';
import { KeySettingsRow } from '@/features/keys/KeySettingsRow';
import { extractFieldErrors } from '@/lib/apiError';
import { RadioDot } from '../components/RadioDot';

// The three band words come from the one health vocabulary (lib/healthBand,
// #3502), mapped onto this SCREAMING-case override enum at the edge. `Auto`
// is not a band — it is a choice in this override editor — so it stays local.
const HEALTH_OPTIONS: Array<{ id: ProgramHealth; label: string }> = [
  { id: 'ON_TRACK', label: HEALTH_BAND_LABEL.on_track },
  { id: 'AT_RISK', label: HEALTH_BAND_LABEL.at_risk },
  { id: 'CRITICAL', label: HEALTH_BAND_LABEL.critical },
  { id: 'AUTO', label: 'Auto' },
];

const HEALTH_ACTIVE: Record<ProgramHealth, string> = {
  ON_TRACK: 'bg-semantic-on-track-bg text-semantic-on-track border-semantic-on-track/40',
  AT_RISK: 'bg-semantic-at-risk-bg text-semantic-at-risk border-semantic-at-risk/40',
  CRITICAL: 'bg-semantic-critical-bg text-semantic-critical border-semantic-critical/40',
  AUTO: 'bg-brand-primary-light text-brand-primary border-brand-primary/40',
};

/**
 * Stable id for the post-save align offer (#3293), so the radiogroup the admin just
 * moved points `aria-describedby` at it.
 *
 * This attribute is the mechanism, not the redundancy. `role="status"` announces
 * *mutations* of a region already in the accessibility tree (web-rule 335) and this
 * offer MOUNTS — with the projects list often already in cache, its whole sentence
 * lands in the same commit as the region, which AT announces inconsistently. The live
 * region still earns its place (it fires when the partition resolves after the mount),
 * but the describedby is what makes the counts reachable either way, and it is the
 * half a test can watch fail.
 */
const ALIGN_OFFER_ID = 'program-methodology-align-offer';

const METHODOLOGY_PROVENANCE_ID = 'program-methodology-provenance';

const METHODOLOGY_OPTIONS: Array<{ id: ProgramMethodology; label: string }> = [
  { id: 'WATERFALL', label: 'Waterfall' },
  { id: 'AGILE', label: 'Agile' },
  { id: 'HYBRID', label: 'Hybrid' },
];

const VISIBILITY_OPTIONS: Array<{ id: ProgramVisibility; label: string; hint: string }> = [
  {
    id: 'WORKSPACE',
    label: 'Workspace',
    hint: 'Anyone in the workspace can find this program and read its summary. Its projects and rollups stay members-only.',
  },
  { id: 'PRIVATE', label: 'Private', hint: 'Only program members can find this program.' },
];

/**
 * Async program export bundle control (issue 1958, ADR-0219). The program-grain
 * sibling of the project ExportBundleCard: queue a richer .tar.gz (the program
 * seed + per-project MS Project XML, attachments, time entries, and audit
 * history), poll queued → building → ready-to-download / failed, then download
 * through the authenticated endpoint. Admin-gated and assembled off the request
 * thread — distinct from the synchronous JSON-seed "Export program" control.
 */
function ExportProgramBundle({ programId, code }: { programId: string; code?: string | null }) {
  const [jobId, setJobId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const start = useStartProgramExport(programId);
  const { data: job } = useProgramExportJob(programId, jobId);

  const startError = start.error instanceof Error ? start.error.message : null;
  const building = job?.status === 'pending' || job?.status === 'running';
  const ready = job?.status === 'success' && job.downloadUrl != null;
  const failed = job?.status === 'failed';
  const busy = start.isPending || building;

  const statusLabel = exportStatusLabel(start.isPending, job?.status);
  const errorText = exportErrorText({
    downloadError,
    failed,
    errorDetail: job?.errorDetail,
    startError,
  });

  // Opt-in encryption (issue 2400). The passphrase is cleared once the job is
  // queued: the server keeps only a derived public key, and so does this card.
  const [encryption, setEncryption] = useState<EncryptionDraft>(EMPTY_ENCRYPTION_DRAFT);
  const blocked = encryptionProblem(encryption) != null;
  const encrypted = encryptionLabel(job?.encryptionMode);

  const onStart = () => {
    setDownloadError(null);
    start.mutate(exportStartBody(encryption), {
      onSuccess: (j) => {
        setJobId(j.id);
        setEncryption((d) => ({ ...d, passphrase: '', confirm: '' }));
      },
    });
  };

  const onDownload = () => {
    if (!job) return;
    setDownloadError(null);
    downloadProgramExport(programId, job, code).catch(() => {
      setDownloadError('Download failed — the link may have expired. Build a new bundle.');
    });
  };

  return (
    <div>
      <ExportEncryptionFields draft={encryption} onChange={setEncryption} disabled={busy} />
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={ready ? onDownload : onStart}
          disabled={busy || (!ready && blocked)}
          // not a placeholder (rule 122 scope): disabled while the request is pending
          className="h-9 rounded-control border border-neutral-border px-4 text-[13px] font-medium text-neutral-text-primary
          hover:bg-neutral-surface-raised
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
          disabled:opacity-60"
        >
          {bundleButtonLabel(busy, ready, 'Export program bundle…')}
        </button>
        {statusLabel ? (
          <span className="text-[12px] text-neutral-text-secondary" role="status">
            {statusLabel}
          </span>
        ) : null}
        {encrypted && job ? (
          <span
            className="text-[12px] text-neutral-text-secondary"
            data-testid="export-encryption-state"
          >
            {encrypted}
          </span>
        ) : null}
        {ready ? (
          <button
            type="button"
            onClick={onStart}
            disabled={blocked}
            className="text-[12px] text-neutral-text-secondary underline hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary rounded-control"
          >
            Rebuild
          </button>
        ) : null}
      </div>
      {errorText ? (
        <p className="mt-2 text-[12px] text-semantic-critical" role="alert">
          {errorText}
        </p>
      ) : null}
    </div>
  );
}

/** `Program.lead` (integer user PK) → the string the member-picker control keys on. */
function leadToControl(lead: number | null | undefined): string | null {
  return lead == null ? null : String(lead);
}

/**
 * Program > General settings page (issue #523).
 *
 * Wired fields: name, description, code, health, visibility, methodology, lead
 * (read-only display — the user picker is out of scope for #523; the Change
 * button is disabled and tracked in #966, which will swap in the picker).
 *
 * Save contract: publishes (dirty, save, reset) up to ``SettingsShell`` via
 * ``useDirtyForm``. Initial values re-seed whenever the routed program changes
 * (keyed on ``program.id``) so switching programs refreshes the form, while a
 * same-program refetch (e.g. cache invalidation after another page's mutation)
 * does not blow away the user's in-progress edits.
 */
export function ProgramGeneralPage() {
  const programId = useProgramId();
  const { data: program } = useProgram(programId);
  const { data: ws } = useWorkspaceSettings();
  const exportSeed = useExportProgramSeed();
  const updateProgram = useUpdateProgram();
  // Focused on a `code` rejection from handleSave (ADR-1237 UX §2), mirroring
  // NewProjectModal's key field: a keyboard/AT user lands on the field the error
  // is about, not on whatever control they last used before Save.
  const keyInputRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [code, setCode] = useState('');
  const [health, setHealth] = useState<ProgramHealth>('AUTO');
  // '' = no target date (open-ended program). Stored as an ISO `YYYY-MM-DD`
  // string to match the native date input; normalized to null on save (issue 560).
  const [targetDate, setTargetDate] = useState('');
  const [methodology, setMethodology] = useState<ProgramMethodology>('HYBRID');
  // null = inherit the workspace default (ADR-0116, #1106).
  const [iterationLabel, setIterationLabel] = useState<string | null>(null);
  // null = inherit the workspace value (ADR-0135).
  const [publicSharing, setPublicSharing] = useState<boolean | null>(null);
  const [allowGuests, setAllowGuests] = useState<boolean | null>(null);
  // null = inherit the workspace value (ADR-0144, issue 1232).
  const [mcHistoryEnabled, setMcHistoryEnabled] = useState<boolean | null>(null);
  const [mcHistoryRetentionCap, setMcHistoryRetentionCap] = useState<number | null>(null);
  const [nearCriticalThresholdDays, setNearCriticalThresholdDays] = useState<number | null>(null);
  const [mcHistoryAttributionAudience, setMcHistoryAttributionAudience] =
    useState<MCAttributionAudience | null>(null);
  // null = inherit the program/workspace value (ADR-0151, issue 1254).
  const [taskDurationChangePercentPolicy, setTaskDurationChangePercentPolicy] =
    useState<DurationChangePercentPolicy | null>(null);
  // null = inherit the workspace estimation scale (ADR-0510, #2027).
  const [estimationScale, setEstimationScale] = useState<EstimationScale | null>(null);
  // null = inherit the workspace default (ADR-0758, #2670).
  const [sprintPickerReadyOnlyDefault, setSprintPickerReadyOnlyDefault] = useState<boolean | null>(
    null,
  );
  const [visibility, setVisibility] = useState<ProgramVisibility>('PRIVATE');
  // null = no accent chosen (renders as a health-tinted neutral on the card).
  const [color, setColor] = useState<string | null>(null);
  // null = Unassigned. User id of the program lead (#966) — the display field,
  // not the ordinal-300 "Program Manager" role, which is set under Access (#3513).
  // Held as a STRING because it is a form-control value: MemberPicker /
  // EntitySelectCombobox key options by string. `Program.lead` is the integer
  // user PK, so it is stringified on seed and converted back on save (#2633).
  const [lead, setLead] = useState<string | null>(null);

  // Re-seed whenever the loaded program's identity changes. React Router reuses
  // this component across `:programId` changes (no `key` → no remount), so a
  // one-shot boolean guard would strand the form on the first program's values
  // when the user switches programs in Settings (#750). Keying on the id — rather
  // than on every `program` reference — still prevents a same-program background
  // refetch from clobbering in-progress edits, which was the original guard's intent.
  // The initial-* setters double as the "last-saved snapshot" used by the discard
  // handler and the useDirtyForm dirty-compare.
  const seededProgramIdRef = useRef<string | null>(null);
  const [initialName, setInitialName] = useState('');
  const [initialDescription, setInitialDescription] = useState('');
  const [initialCode, setInitialCode] = useState('');
  // The server's `400` on `code` from the last save, shown verbatim in the key
  // row's status line (ADR-1237 UX §2); cleared as soon as the key is edited.
  const [codeError, setCodeError] = useState<string | null>(null);
  const [initialHealth, setInitialHealth] = useState<ProgramHealth>('AUTO');
  const [initialTargetDate, setInitialTargetDate] = useState('');
  const [initialMethodology, setInitialMethodology] = useState<ProgramMethodology>('HYBRID');
  /**
   * The methodology a save just committed, or null for "no offer" (#3293, D17).
   * Set only on the success path of `handleSave`, and only when methodology was the
   * field that moved — a save of the health chip or the program code has nothing to
   * report about the projects in the program.
   */
  const [alignOffer, setAlignOffer] = useState<ProgramMethodology | null>(null);
  const [initialIterationLabel, setInitialIterationLabel] = useState<string | null>(null);
  const [initialPublicSharing, setInitialPublicSharing] = useState<boolean | null>(null);
  const [initialAllowGuests, setInitialAllowGuests] = useState<boolean | null>(null);
  const [initialMcHistoryEnabled, setInitialMcHistoryEnabled] = useState<boolean | null>(null);
  const [initialMcHistoryRetentionCap, setInitialMcHistoryRetentionCap] = useState<number | null>(
    null,
  );
  const [initialNearCriticalThresholdDays, setInitialNearCriticalThresholdDays] = useState<
    number | null
  >(null);
  const [initialMcHistoryAttributionAudience, setInitialMcHistoryAttributionAudience] =
    useState<MCAttributionAudience | null>(null);
  const [initialTaskDurationChangePercentPolicy, setInitialTaskDurationChangePercentPolicy] =
    useState<DurationChangePercentPolicy | null>(null);
  const [initialEstimationScale, setInitialEstimationScale] = useState<EstimationScale | null>(
    null,
  );
  const [initialSprintPickerReadyOnlyDefault, setInitialSprintPickerReadyOnlyDefault] = useState<
    boolean | null
  >(null);
  const [initialVisibility, setInitialVisibility] = useState<ProgramVisibility>('PRIVATE');
  const [initialColor, setInitialColor] = useState<string | null>(null);
  const [initialLead, setInitialLead] = useState<string | null>(null);

  useEffect(() => {
    if (!program || seededProgramIdRef.current === program.id) return;
    seededProgramIdRef.current = program.id;
    setName(program.name);
    setDescription(program.description ?? '');
    setCode(program.code ?? '');
    setHealth(program.health);
    setTargetDate(program.target_date ?? '');
    setMethodology(program.methodology);
    setIterationLabel(program.iteration_label ?? null);
    setPublicSharing(program.public_sharing ?? null);
    setAllowGuests(program.allow_guests ?? null);
    setMcHistoryEnabled(program.mc_history_enabled ?? null);
    setMcHistoryRetentionCap(program.mc_history_retention_cap ?? null);
    setNearCriticalThresholdDays(program.near_critical_threshold_days ?? null);
    setMcHistoryAttributionAudience(program.mc_history_attribution_audience ?? null);
    setTaskDurationChangePercentPolicy(program.task_duration_change_percent_policy ?? null);
    setEstimationScale(program.estimation_scale ?? null);
    setSprintPickerReadyOnlyDefault(program.sprint_picker_ready_only_default ?? null);
    setVisibility(program.visibility);
    setColor(program.color ?? null);
    setLead(leadToControl(program.lead));
    setInitialName(program.name);
    setInitialDescription(program.description ?? '');
    setInitialCode(program.code ?? '');
    setInitialHealth(program.health);
    setInitialTargetDate(program.target_date ?? '');
    setInitialMethodology(program.methodology);
    setInitialIterationLabel(program.iteration_label ?? null);
    setInitialPublicSharing(program.public_sharing ?? null);
    setInitialAllowGuests(program.allow_guests ?? null);
    setInitialMcHistoryEnabled(program.mc_history_enabled ?? null);
    setInitialMcHistoryRetentionCap(program.mc_history_retention_cap ?? null);
    setInitialNearCriticalThresholdDays(program.near_critical_threshold_days ?? null);
    setInitialMcHistoryAttributionAudience(program.mc_history_attribution_audience ?? null);
    setInitialTaskDurationChangePercentPolicy(program.task_duration_change_percent_policy ?? null);
    setInitialEstimationScale(program.estimation_scale ?? null);
    setInitialSprintPickerReadyOnlyDefault(program.sprint_picker_ready_only_default ?? null);
    setInitialVisibility(program.visibility);
    setInitialColor(program.color ?? null);
    setInitialLead(leadToControl(program.lead));
  }, [program]);

  const values = useMemo(
    () => ({
      name,
      description,
      code,
      health,
      targetDate,
      methodology,
      iterationLabel,
      publicSharing,
      allowGuests,
      mcHistoryEnabled,
      mcHistoryRetentionCap,
      nearCriticalThresholdDays,
      mcHistoryAttributionAudience,
      taskDurationChangePercentPolicy,
      estimationScale,
      sprintPickerReadyOnlyDefault,
      visibility,
      color,
      lead,
    }),
    [
      name,
      description,
      code,
      health,
      targetDate,
      methodology,
      iterationLabel,
      publicSharing,
      allowGuests,
      mcHistoryEnabled,
      mcHistoryRetentionCap,
      nearCriticalThresholdDays,
      mcHistoryAttributionAudience,
      taskDurationChangePercentPolicy,
      estimationScale,
      sprintPickerReadyOnlyDefault,
      visibility,
      color,
      lead,
    ],
  );
  const initialValues = useMemo(
    () => ({
      name: initialName,
      description: initialDescription,
      code: initialCode,
      health: initialHealth,
      targetDate: initialTargetDate,
      methodology: initialMethodology,
      iterationLabel: initialIterationLabel,
      publicSharing: initialPublicSharing,
      allowGuests: initialAllowGuests,
      mcHistoryEnabled: initialMcHistoryEnabled,
      mcHistoryRetentionCap: initialMcHistoryRetentionCap,
      nearCriticalThresholdDays: initialNearCriticalThresholdDays,
      mcHistoryAttributionAudience: initialMcHistoryAttributionAudience,
      taskDurationChangePercentPolicy: initialTaskDurationChangePercentPolicy,
      estimationScale: initialEstimationScale,
      sprintPickerReadyOnlyDefault: initialSprintPickerReadyOnlyDefault,
      visibility: initialVisibility,
      color: initialColor,
      lead: initialLead,
    }),
    [
      initialName,
      initialDescription,
      initialCode,
      initialHealth,
      initialTargetDate,
      initialMethodology,
      initialIterationLabel,
      initialPublicSharing,
      initialAllowGuests,
      initialMcHistoryEnabled,
      initialMcHistoryRetentionCap,
      initialNearCriticalThresholdDays,
      initialMcHistoryAttributionAudience,
      initialTaskDurationChangePercentPolicy,
      initialEstimationScale,
      initialSprintPickerReadyOnlyDefault,
      initialVisibility,
      initialColor,
      initialLead,
    ],
  );

  const handleSave = useCallback(async () => {
    if (!programId) return;
    try {
      await updateProgram.mutateAsync({
        programId,
        patch: {
          name,
          description,
          code,
          health,
          // '' clears the target date — the program becomes open-ended (issue 560).
          target_date: targetDate || null,
          // Only when it was moved: saving another field must not record this person
          // as having set the methodology (ADR-1721).
          ...(methodology !== initialMethodology ? { methodology } : {}),
          // null clears the override (inherit); blank custom normalizes to null (ADR-0116).
          iteration_label: iterationLabel === null ? null : iterationLabel.trim() || null,
          // null clears the sharing override so the program inherits the workspace value (ADR-0135).
          public_sharing: publicSharing,
          allow_guests: allowGuests,
          // null clears the forecast-history override so the program inherits the workspace value (ADR-0144).
          mc_history_enabled: mcHistoryEnabled,
          mc_history_retention_cap: mcHistoryRetentionCap,
          near_critical_threshold_days: nearCriticalThresholdDays,
          mc_history_attribution_audience: mcHistoryAttributionAudience,
          // null clears the duration-change override so the program inherits the workspace value (ADR-0151).
          task_duration_change_percent_policy: taskDurationChangePercentPolicy,
          // null clears the estimation-scale override so the program inherits the workspace value (ADR-0510).
          estimation_scale: estimationScale,
          // null clears the sprint-picker override so the program inherits the workspace value (ADR-0758).
          sprint_picker_ready_only_default: sprintPickerReadyOnlyDefault,
          visibility,
          color,
          lead: lead == null ? null : Number(lead),
        },
      });
    } catch (err) {
      // A key rejection belongs in the key row's status line; the save bar still
      // reports the failed save. Focus follows the error to the key field only
      // when the rejection was actually about `code` — an unrelated 400 must not
      // steal focus from the field the user was on.
      const nextCodeError = extractFieldErrors(err).code ?? null;
      setCodeError(nextCodeError);
      if (nextCodeError) keyInputRef.current?.focus();
      throw err;
    }
    setCodeError(null);
    // Bump the snapshot — dirty flips back to false and the save bar collapses.
    setInitialName(name);
    setInitialDescription(description);
    setInitialCode(code);
    setInitialHealth(health);
    setInitialTargetDate(targetDate);
    setInitialMethodology(methodology);
    setInitialIterationLabel(iterationLabel);
    setInitialPublicSharing(publicSharing);
    setInitialAllowGuests(allowGuests);
    setInitialMcHistoryEnabled(mcHistoryEnabled);
    setInitialMcHistoryRetentionCap(mcHistoryRetentionCap);
    setInitialNearCriticalThresholdDays(nearCriticalThresholdDays);
    setInitialMcHistoryAttributionAudience(mcHistoryAttributionAudience);
    setInitialTaskDurationChangePercentPolicy(taskDurationChangePercentPolicy);
    setInitialEstimationScale(estimationScale);
    setInitialSprintPickerReadyOnlyDefault(sprintPickerReadyOnlyDefault);
    setInitialVisibility(visibility);
    setInitialColor(color);
    setInitialLead(lead);
    // D17 — report on a methodology save and nothing else. `mutateAsync` throws on a
    // failed save, so this line is unreachable on the failure path and the offer can
    // never claim "Saved." for a write that did not land. `initialMethodology` is the
    // pre-save snapshot: the setter above does not change the value this closure
    // captured.
    setAlignOffer(methodology !== initialMethodology ? methodology : null);
  }, [
    programId,
    updateProgram,
    initialMethodology,
    name,
    description,
    code,
    health,
    targetDate,
    methodology,
    iterationLabel,
    publicSharing,
    allowGuests,
    mcHistoryEnabled,
    mcHistoryRetentionCap,
    nearCriticalThresholdDays,
    mcHistoryAttributionAudience,
    taskDurationChangePercentPolicy,
    estimationScale,
    sprintPickerReadyOnlyDefault,
    visibility,
    color,
    lead,
  ]);

  const handleReset = useCallback(() => {
    setCodeError(null);
    setName(initialName);
    setDescription(initialDescription);
    setCode(initialCode);
    setHealth(initialHealth);
    setTargetDate(initialTargetDate);
    setMethodology(initialMethodology);
    setIterationLabel(initialIterationLabel);
    setPublicSharing(initialPublicSharing);
    setAllowGuests(initialAllowGuests);
    setMcHistoryEnabled(initialMcHistoryEnabled);
    setMcHistoryRetentionCap(initialMcHistoryRetentionCap);
    setNearCriticalThresholdDays(initialNearCriticalThresholdDays);
    setMcHistoryAttributionAudience(initialMcHistoryAttributionAudience);
    setTaskDurationChangePercentPolicy(initialTaskDurationChangePercentPolicy);
    setEstimationScale(initialEstimationScale);
    setSprintPickerReadyOnlyDefault(initialSprintPickerReadyOnlyDefault);
    setVisibility(initialVisibility);
    setColor(initialColor);
    setLead(initialLead);
  }, [
    initialName,
    initialDescription,
    initialCode,
    initialHealth,
    initialTargetDate,
    initialMethodology,
    initialIterationLabel,
    initialPublicSharing,
    initialAllowGuests,
    initialMcHistoryEnabled,
    initialMcHistoryRetentionCap,
    initialNearCriticalThresholdDays,
    initialMcHistoryAttributionAudience,
    initialTaskDurationChangePercentPolicy,
    initialEstimationScale,
    initialSprintPickerReadyOnlyDefault,
    initialVisibility,
    initialColor,
    initialLead,
  ]);

  const { dirty } = useDirtyForm({
    values,
    initialValues,
    onSave: handleSave,
    onReset: handleReset,
    apiReady: !!program,
  });

  // "Never while dirty" (D17). Once the form has a pending edit again, "Saved." and its
  // counts describe a state the page is no longer in — a stale partition beside a live
  // save bar reads as a claim about what is on screen. Dropping the offer is honest;
  // the next save re-earns it.
  useEffect(() => {
    if (dirty) setAlignOffer(null);
  }, [dirty]);

  /**
   * The offer's announcement channel (web-rule 335). The region below is mounted
   * unconditionally and empty; the offer writes its settled sentence into it, so the
   * text is a mutation of a node already in the accessibility tree rather than arriving
   * with the node.
   *
   * `useCallback` with no deps on purpose — the offer effects on this identity, and a
   * new function each render would re-announce the same sentence on every keystroke
   * elsewhere on the form.
   */
  const alignLiveRef = useRef<HTMLDivElement>(null);
  const announceAlign = useCallback((sentence: string) => {
    if (alignLiveRef.current) alignLiveRef.current.textContent = sentence;
  }, []);

  // The whole General page is editable only at Admin+ (issue 1084). Reads are open;
  // writes are gated server-side, so this render-gate only spares a sub-Admin the
  // arm-save-bar → 400 round-trip. `my_role` is undefined until the program loads,
  // so we gate pessimistically (read-only until proven Admin). The ADR-0135 sharing
  // toggles already used this exact gate; it now governs every field.
  // `!is_closed` is folded in per #2549: ProgramViewSet.update/partial_update is
  // also gated by IsProgramNotClosed, so an Admin on a closed program would
  // otherwise still see a live form that 403s on save.
  const isAdmin = program?.my_role != null && program.my_role >= ROLE_ADMIN;
  const canEdit = isAdmin && !program?.is_closed;
  const closedToAdmin = isAdmin && program?.is_closed === true;

  // Contextual-help ⓘ (web-rule 263) for a jargon/policy/cascade field. Gated on
  // `canEdit` because the whole form is wrapped in `<ReadOnlyFieldset disabled={!canEdit}>`
  // below (#1084): a `<fieldset disabled>` disables every descendant <button> — the
  // FieldHelp trigger included — so a read-only viewer would get a dimmed, unclickable
  // ⓘ (a dead affordance; ux-review §8 / web-rule 122). Read-only users still get each
  // field's always-visible inline `hint`; only the richer popover + docs deep-link is
  // an editor aid, so we render no trigger at all rather than a disabled one. (Making
  // the popover reachable read-only needs the write-gate to stop blanket-disabling the
  // labels — a FieldRow/ReadOnlyFieldset follow-up, tracked for the Workspace/Project slices.)
  const fieldHelp = (props: { label: string; body: string; docHref: string }) =>
    canEdit ? <FieldHelp {...props} /> : undefined;

  // The workspace locks methodology overrides under INHERIT (ADR-0107, issue 955).
  // OSS never has an active Enterprise ENFORCE provider, so ENFORCE behaves like
  // SUGGEST here; only INHERIT makes the program picker read-only. The server is
  // the source of truth (a PATCH under lock is rejected 403) — this just spares a
  // doomed save. Under the lock the displayed value is the workspace default
  // (`effective_methodology`), not the program's stored override.
  // Keyed on this program's own saved value, whatever a workspace lock puts in force.
  const methodologyProvenance = useMethodologyProvenance(
    programId ? `/programs/${programId}` : undefined,
    program?.methodology,
  );
  const methodologyLocked = ws?.methodologyOverridePolicy === 'inherit';
  const methodologyEditable = canEdit && !methodologyLocked;
  const methodologyShown = methodologyLocked
    ? (program?.effective_methodology ?? methodology)
    : methodology;
  // No offer under a workspace `inherit` lock: the picker is read-only, so the control
  // cannot go dirty and there is no methodology save to report on. `alignOffer` is
  // already unreachable there — this states the invariant rather than relying on it.
  const showAlignOffer = alignOffer != null && !methodologyLocked;

  return (
    <div>
      <SettingsPageTitle
        title="General"
        subtitle="Program identity and delivery model. Settings here affect all projects within this program."
        action={
          closedToAdmin ? (
            <span
              className="inline-flex items-center px-2 py-0.5 rounded-chip text-xs font-medium bg-neutral-surface-sunken text-neutral-text-secondary"
              title="This program is closed and cannot be modified. Reopen it first."
            >
              Read-only — program closed
            </span>
          ) : undefined
        }
      />

      {/* Below Admin the whole form is read-only (issue 1084): ReadOnlyFieldset disables
          every native control with the rule-122 recipe, and the custom pickers /
          toggles get canEdit={canEdit} so they render their own read-only view. */}
      <div className="px-6 pb-8 max-w-[720px]">
        <ReadOnlyFieldset disabled={!canEdit}>
          <FieldRow label="Program name">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-label="Program name"
              className="w-full max-w-[420px] h-8 px-2.5 rounded-control border border-neutral-border bg-neutral-surface-raised text-[13px] text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
            />
          </FieldRow>
        </ReadOnlyFieldset>

        {/* Outside the fieldset on purpose: read-only callers get a copy-link
            button here, and a disabled <fieldset> would disable it (ADR-1237 UX §2). */}
        <KeySettingsRow
          kind="program"
          objectId={programId}
          value={code}
          onChange={(next) => {
            setCodeError(null);
            setCode(next);
          }}
          savedKey={initialCode}
          retiredKeyCount={program?.retired_key_count}
          canEdit={canEdit}
          serverError={codeError}
          inputRef={keyInputRef}
        />

        <ReadOnlyFieldset disabled={!canEdit}>
          <FieldRow
            label="Accent color"
            hint="Tints this program's identity square in lists and its rollup-chart accents. Optional."
          >
            <div className="flex items-center gap-2">
              {PROGRAM_ACCENT_SWATCHES.map((swatch) => {
                const selected = color === swatch;
                return (
                  <button
                    key={swatch}
                    type="button"
                    // Clicking the active swatch clears the accent (back to null).
                    onClick={() => setColor(selected ? null : swatch)}
                    aria-pressed={selected}
                    aria-label={`Accent color ${swatch}${selected ? ', selected — activate to clear' : ''}`}
                    title={selected ? `${swatch} — click to clear` : swatch}
                    style={{ backgroundColor: swatch }}
                    className={[
                      'w-7 h-7 rounded-full inline-flex items-center justify-center transition-transform',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-2',
                      selected ? 'ring-2 ring-brand-primary ring-offset-2' : 'hover:scale-110',
                    ].join(' ')}
                  >
                    {selected && (
                      <svg
                        viewBox="0 0 16 16"
                        className="w-3.5 h-3.5"
                        aria-hidden="true"
                        style={{ color: contrastText(swatch) }}
                      >
                        <path fill="currentColor" d="M6.4 11.3 3.5 8.4l1-1 1.9 1.9 4.1-4.1 1 1z" />
                      </svg>
                    )}
                  </button>
                );
              })}
              {color && (
                <button
                  type="button"
                  onClick={() => setColor(null)}
                  className="ml-1 text-[12px] text-brand-primary font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary rounded-control"
                >
                  Clear
                </button>
              )}
            </div>
          </FieldRow>

          <FieldRow
            label="Description"
            hint="Shown on the program overview and in rollup dashboards."
          >
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              aria-label="Description"
              className="w-full max-w-[540px] px-2.5 py-2 rounded-control border border-neutral-border bg-neutral-surface-raised text-[13px] text-neutral-text-primary leading-relaxed resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
            />
          </FieldRow>

          {/* Headline target finish date (issue 560) — a program spans projects with
              independent CPM schedules, so there is no computed end date; the PM
              sets one. Native date input → ReadOnlyFieldset disables it below Admin
              (rule 122). Empty clears it (open-ended). */}
          <FieldRow
            label="Target date"
            hint="The program's headline finish date — shows on its card and Projects tab. Optional."
          >
            <div className="flex items-center gap-2.5">
              <input
                type="date"
                value={targetDate}
                onChange={(e) => setTargetDate(e.target.value)}
                aria-label="Program target date"
                className="w-[160px] h-8 px-2.5 rounded-control border border-neutral-border bg-neutral-surface-raised text-[13px] tppm-mono text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
              />
              <DateFormatEcho value={targetDate} />
            </div>
          </FieldRow>

          {/* "Program lead", not "Program manager" (#3513). The program-scoped role
              vocabulary the server emits — `_PROGRAM_ROLE_LABELS`, ordinal 300 →
              "Program Manager", 400 → "Program Admin" — reaches the user as the role
              badge on Program › Members and Settings › Access (#3476 brings the role
              *selects* onto it too). This FK grants nothing, so it must not share a
              phrase with a permission tier — the two appeared together in the
              Transfer sponsorship dialog. Mirrors "Project lead" on the project
              General page. */}
          <FieldRow
            label="Program lead"
            // The load-bearing sentence lives in `hint`, not `help`: `fieldHelp`
            // returns undefined below Admin (the ⓘ would render dead inside the
            // page's ReadOnlyFieldset), so a `help`-only row explains itself to
            // editors and to nobody else — and a Viewer is exactly the reader
            // most likely to read this as the Program Manager role.
            hint="A display field — it grants no access. Roles are set under Access."
            help={fieldHelp({
              label: 'Program lead',
              body: "The one person named as accountable for this program. It is a display field only and grants no access — permissions come from a member's program role (Program Admin, Program Manager, Resource Manager, Team Member, Viewer), which is set under Access.",
              docHref: 'administration/program-settings/#general',
            })}
          >
            {/* Real lead from the program record (Unassigned when null), set
              via the member picker (#966). Selection updates page state → the
              save bar commits; the server enforces Admin + member-of-scope.
              `describedBy` associates the hint above with the trigger — the hint
              is an adjacent div with no implicit association (web-rule 269). */}
            {({ describedBy }) => (
              <MemberPicker
                scope="program"
                scopeId={programId}
                value={lead}
                onChange={setLead}
                label="program lead"
                canEdit={canEdit}
                selectedDetail={
                  program?.lead_detail
                    ? { ...program.lead_detail, id: String(program.lead_detail.id) }
                    : null
                }
                describedBy={describedBy}
              />
            )}
          </FieldRow>

          <FieldRow
            label="Health"
            hint="Drives the health dot in program lists and portfolio rollups."
            help={fieldHelp({
              label: 'Health',
              body: "Set a manual status — On track, At risk, or Critical — or choose Auto to let the rollup compute the program's health from its projects.",
              docHref: 'administration/program-settings/#general',
            })}
          >
            <div className="flex gap-2">
              {HEALTH_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setHealth(opt.id)}
                  aria-pressed={health === opt.id}
                  className={[
                    'px-3 py-1 rounded-control border text-[12px] font-medium transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
                    health === opt.id
                      ? HEALTH_ACTIVE[opt.id]
                      : 'border-neutral-border text-neutral-text-secondary hover:bg-neutral-surface-sunken',
                  ].join(' ')}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </FieldRow>

          <FieldRow
            label="Methodology"
            hint={
              methodologyLocked
                ? 'The workspace requires every program to use its default methodology. A workspace admin can relax this on the workspace Methodology page.'
                : // Methodology is NOT-NULL at every scope, so a program's value never
                  // reaches a project that already exists (methodology.py; #3293) — it is
                  // what a NEW project starts from. Wording deliberately mirrors the
                  // workspace scope's shipped register ("start with" / "pre-fill",
                  // WorkspaceMethodologyPage) rather than inventing a third one, and the
                  // destination is qualified because a program has two surfaces named
                  // "Projects" and only the settings one can change an existing project.
                  'New projects created in this program start with this methodology. Existing projects keep their own — change those under Settings → Projects.'
            }
            help={fieldHelp({
              label: 'Methodology',
              body: "The planning model — Waterfall, Agile, or Hybrid — that new projects created in this program start with. Changing it does not re-shape projects already in the program: they keep the methodology they have, and a project started from a template starts with the template's. To change existing projects, use the bulk matrix under Settings → Projects.",
              docHref: 'features/methodology-preset/',
            })}
          >
            {({ describedBy }) => (
              <>
                <div
                  className="flex gap-2"
                  role="radiogroup"
                  aria-label="Methodology"
                  // The hint is the whole payload of #3293 — it says what setting this
                  // does and does not do. Adjacent text is not enough: without this the
                  // radiogroup announces only "Methodology, radio group". The align offer
                  // joins it while it is mounted (web-rule 335(a)) so the resolved counts
                  // are reachable from the control that produced them.
                  aria-describedby={
                    [
                      describedBy,
                      program && methodologyProvenance.status !== 'unknown'
                        ? METHODOLOGY_PROVENANCE_ID
                        : null,
                      showAlignOffer ? ALIGN_OFFER_ID : null,
                    ]
                      .filter(Boolean)
                      .join(' ') || undefined
                  }
                >
                  {METHODOLOGY_OPTIONS.map((opt) => {
                    const isSelected = methodologyShown === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          if (methodologyEditable) setMethodology(opt.id);
                        }}
                        disabled={!methodologyEditable}
                        role="radio"
                        aria-checked={isSelected}
                        className={[
                          'px-3 py-1 rounded-control border text-[12px] font-medium transition-colors',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
                          !methodologyEditable ? 'cursor-not-allowed' : '',
                          isSelected
                            ? 'bg-brand-primary-light text-brand-primary border-brand-primary/40'
                            : 'border-neutral-border text-neutral-text-secondary hover:bg-neutral-surface-sunken',
                          !methodologyEditable && !isSelected ? 'opacity-60' : '',
                        ].join(' ')}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {program && (
                  <MethodologyProvenanceLine
                    id={METHODOLOGY_PROVENANCE_ID}
                    scope="program"
                    value={program.methodology}
                    provenance={methodologyProvenance}
                  />
                )}
                {/* #3293 — the hint says a program's methodology does not reach existing
                    projects; this says which ones that leaves, and links to the one
                    surface that can change them. It navigates and never writes (D19). */}
                {showAlignOffer && programId && alignOffer && (
                  <MethodologyAlignOffer
                    id={ALIGN_OFFER_ID}
                    programId={programId}
                    methodology={alignOffer}
                    onAnnounce={announceAlign}
                  />
                )}
                {/* The offer's live region, mounted ALWAYS and ALWAYS empty (web-rule
                    335). The offer itself appears only after a save, so a `role="status"`
                    on its own container would enter the accessibility tree carrying its
                    whole sentence — the shape AT announces inconsistently. Keeping the
                    region here, outside the conditional, is what makes the sentence a
                    mutation of an existing node. It is deliberately NOT the panel: the
                    visible copy and the spoken copy differ (the spoken one names the
                    link, which a sighted reader can simply see). */}
                <div
                  ref={alignLiveRef}
                  aria-live="polite"
                  role="status"
                  className="sr-only"
                  data-testid="methodology-align-live"
                />
              </>
            )}
          </FieldRow>

          <FieldRow
            label="Iteration terminology"
            hint="The word projects in this program use for their iteration container — unless a project sets its own."
            help={fieldHelp({
              label: 'Iteration terminology',
              body: "The word this program's projects use for their iteration container — Sprint, Iteration, or Cycle. Inherits the workspace default unless a project sets its own.",
              docHref: 'administration/program-settings/#general',
            })}
          >
            <InheritableIterationLabelField
              value={iterationLabel}
              onChange={setIterationLabel}
              inheritedLabel={program?.inherited_iteration_label ?? DEFAULT_ITERATION_LABEL}
              inheritFromLabel="the workspace default"
            />
          </FieldRow>

          <FieldRow
            label="Allow guests"
            hint="Guests are external collaborators (vendors, auditors), limited to what they're invited to. Inherits the workspace setting unless you override it here."
            help={fieldHelp({
              label: 'Allow guests',
              body: "Guests are external collaborators — vendors, auditors — limited to just what they're invited to. Inherits the workspace setting unless you override it here.",
              docHref: 'administration/sharing-and-access/',
            })}
          >
            <InheritableToggleField
              value={allowGuests}
              onChange={setAllowGuests}
              inherited={program?.inherited_allow_guests ?? false}
              inheritFromLabel="the workspace default"
              scopeNoun="program"
              onLabel="On"
              offLabel="Off"
              ariaLabel="Allow guest access"
              canEdit={canEdit}
            />
          </FieldRow>

          <FieldRow
            label="Public sharing"
            hint="Anyone with the link can view selected reports — no sign-in required. Inherits the workspace setting unless you override it here."
            help={fieldHelp({
              label: 'Public sharing',
              body: 'Lets anyone with the link view selected reports without signing in. Inherits the workspace setting unless you override it here.',
              docHref: 'administration/sharing-and-access/',
            })}
          >
            <InheritableToggleField
              value={publicSharing}
              onChange={setPublicSharing}
              inherited={program?.inherited_public_sharing ?? false}
              inheritFromLabel="the workspace default"
              scopeNoun="program"
              onLabel="On"
              offLabel="Off"
              ariaLabel="Allow public link sharing"
              canEdit={canEdit}
            />
          </FieldRow>

          {/* Sprint planning (ADR-0758, #2670). Inherits the workspace default unless
              this program overrides; projects inherit from here in turn. */}
          <h3 className="mt-8 mb-1 text-[13px] font-semibold text-neutral-text-primary">
            Sprint planning
          </h3>

          <FieldRow
            label="Story picker shows Ready stories only, by default"
            hint="The sprint story picker starts filtered to Definition-of-Ready stories. Anyone can still reveal and pull a not-ready story — this only sets the picker's starting view. Inherits the workspace setting unless you override it here."
            help={fieldHelp({
              label: 'Story picker shows Ready stories only, by default',
              body: "When on, the Sprints page's story picker opens showing only stories marked Ready (estimated, with all acceptance criteria met). A `Show all` toggle inside the picker always reveals the rest, dimmed, with the reason each is blocked — this setting never prevents pulling a not-ready story into a sprint, it only sets what the picker shows first. Inherits the workspace setting unless you override it here.",
              docHref: 'features/sprint-backlog/#story-picker',
            })}
          >
            <InheritableToggleField
              value={sprintPickerReadyOnlyDefault}
              onChange={setSprintPickerReadyOnlyDefault}
              inherited={program?.inherited_sprint_picker_ready_only_default ?? true}
              inheritFromLabel="the workspace default"
              scopeNoun="program"
              onLabel="Ready only"
              offLabel="Show all"
              ariaLabel="Story picker shows Ready stories only, by default"
              canEdit={canEdit}
            />
          </FieldRow>

          {/* Forecast history (ADR-0144, issue 1232). Inherits the workspace settings
              unless this program overrides; projects inherit from here in turn. */}
          <h3 className="mt-8 mb-1 text-[13px] font-semibold text-neutral-text-primary">
            Forecast history
          </h3>

          <FieldRow
            label="Keep Monte Carlo run history"
            hint={`${MC_HISTORY_HINT} Inherits the workspace setting unless you override it here.`}
            help={fieldHelp({
              label: 'Keep Monte Carlo run history',
              body: "Whether this program keeps past Monte Carlo forecast runs, so you can compare how a project's forecast moved over time. Inherits the workspace setting unless you override it here.",
              docHref: 'features/monte-carlo/',
            })}
          >
            <InheritableToggleField
              value={mcHistoryEnabled}
              onChange={setMcHistoryEnabled}
              inherited={program?.inherited_mc_history_enabled ?? true}
              inheritFromLabel="the workspace default"
              scopeNoun="program"
              onLabel="On"
              offLabel="Off"
              ariaLabel="Keep Monte Carlo run history"
              canEdit={canEdit}
            />
          </FieldRow>

          <FieldRow
            label="Run history limit"
            hint="The most recent runs kept per project. Older runs are pruned. Inherits the workspace setting unless you override it here."
          >
            <InheritableNumberField
              value={mcHistoryRetentionCap}
              onChange={setMcHistoryRetentionCap}
              inherited={program?.inherited_mc_history_retention_cap ?? 100}
              inheritFromLabel="the workspace default"
              min={MC_HISTORY_RETENTION_MIN}
              max={MC_HISTORY_RETENTION_MAX}
              ariaLabel="Run history limit"
              overrideHint={`Between ${MC_HISTORY_RETENTION_MIN} and ${MC_HISTORY_RETENTION_MAX} runs.`}
              scopeNoun="program"
              canEdit={canEdit}
            />
          </FieldRow>

          <FieldRow
            label="Near-critical threshold"
            hint="Tasks with this much float or less are marked near-critical."
          >
            <InheritableNumberField
              value={nearCriticalThresholdDays}
              onChange={setNearCriticalThresholdDays}
              inherited={program?.inherited_near_critical_threshold_days ?? 10}
              inheritFromLabel="the workspace default"
              min={NEAR_CRITICAL_THRESHOLD_MIN}
              max={NEAR_CRITICAL_THRESHOLD_MAX}
              ariaLabel="Near-critical threshold in working days"
              unit="wd"
              inheritPhrasing="default"
              overrideHint={`${NEAR_CRITICAL_THRESHOLD_MIN}–${NEAR_CRITICAL_THRESHOLD_MAX} working days.`}
              scopeNoun="program"
              canEdit={canEdit}
            />
          </FieldRow>

          <FieldRow
            label="Run attribution visible to"
            hint={`${MC_ATTRIBUTION_HINT} Inherits the workspace setting unless you override it here.`}
            help={fieldHelp({
              label: 'Run attribution visible to',
              body: 'Controls who can see which member ran each Monte Carlo forecast. Inherits the workspace setting unless you override it here.',
              docHref: 'features/monte-carlo/',
            })}
          >
            <InheritableSelectField
              value={mcHistoryAttributionAudience}
              onChange={setMcHistoryAttributionAudience}
              inherited={program?.inherited_mc_history_attribution_audience ?? 'admin_owner'}
              options={MC_ATTRIBUTION_OPTIONS}
              inheritFromLabel="the workspace default"
              ariaLabel="Run attribution visible to"
              scopeNoun="program"
              canEdit={canEdit}
            />
          </FieldRow>

          <FieldRow
            label="Duration change &rarr; percent complete"
            hint={`${DURATION_CHANGE_POLICY_HINT} Inherits the workspace setting unless you override it here.`}
            help={fieldHelp({
              label: 'Duration change to percent complete',
              body: "Whether editing a task's duration re-derives its percent complete, and how that recalculation is applied. Inherits the workspace setting unless you override it here.",
              docHref: 'administration/program-settings/#general',
            })}
          >
            <InheritableSelectField
              value={taskDurationChangePercentPolicy}
              onChange={setTaskDurationChangePercentPolicy}
              inherited={program?.inherited_task_duration_change_percent_policy ?? 'keep'}
              options={DURATION_CHANGE_POLICY_OPTIONS}
              inheritFromLabel="the workspace default"
              ariaLabel="Duration change percent policy"
              scopeNoun="program"
              canEdit={canEdit}
            />
          </FieldRow>

          <FieldRow
            label="Estimation scale"
            hint={`${ESTIMATION_SCALE_HINT} Inherits the workspace setting unless you override it here.`}
            help={fieldHelp({
              label: 'Estimation scale',
              body: "The scale this program's projects use to size work — story points, hours, or T-shirt sizes. Inherits the workspace setting unless you override it here.",
              docHref: 'administration/program-settings/#general',
            })}
          >
            <InheritableSelectField
              value={estimationScale}
              onChange={setEstimationScale}
              inherited={program?.inherited_estimation_scale ?? 'fibonacci'}
              options={ESTIMATION_SCALE_OPTIONS}
              inheritFromLabel="the workspace default"
              ariaLabel="Estimation scale"
              scopeNoun="program"
              canEdit={canEdit}
            />
          </FieldRow>

          {/* Visibility is enforced on the program record (ADR-1434): WORKSPACE lets any
              active workspace member find and read this program's summary; PRIVATE keeps
              it members-only. Child data stays members-only either way, so the option
              hints say so. The enclosing ReadOnlyFieldset disables the radios below Admin. */}
          <FieldRow
            label="Visibility"
            hint="Who can find this program. Editing always follows program role."
          >
            <div className="flex flex-col gap-3">
              {VISIBILITY_OPTIONS.map((opt) => (
                <label key={opt.id} className="flex items-center gap-3 cursor-pointer">
                  <RadioDot checked={visibility === opt.id} />
                  <input
                    type="radio"
                    name="program-visibility"
                    value={opt.id}
                    checked={visibility === opt.id}
                    onChange={() => setVisibility(opt.id)}
                    className="sr-only"
                  />
                  <span className="text-[13px] font-medium text-neutral-text-primary">
                    {opt.label}
                  </span>
                  <span className="text-[12px] text-neutral-text-secondary">· {opt.hint}</span>
                </label>
              ))}
            </div>
          </FieldRow>

          <FieldRow
            label="Export program"
            hint="Download this program as a canonical JSON seed file. It includes the member projects where you are Project Manager or above."
          >
            <button
              type="button"
              onClick={() => programId && exportSeed.mutate({ programId, code: program?.code })}
              disabled={!programId || exportSeed.isPending}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="h-9 rounded-control border border-neutral-border px-4 text-[13px] font-medium text-neutral-text-primary
              hover:bg-neutral-surface-raised
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
              disabled:opacity-60"
            >
              {exportSeed.isPending ? 'Exporting…' : 'Export to JSON'}
            </button>
            {exportSeed.isError && (
              <p role="alert" className="mt-2 text-[12px] text-semantic-critical">
                Export failed — please try again.
              </p>
            )}
          </FieldRow>

          <FieldRow
            label="Export program bundle"
            hint="Download a .tar.gz archive of this program: the JSON seed plus, per member project where you are Project Manager or above, MS Project XML, attachments, time entries, and change history. Other member projects are omitted. Program Manager or above only; built in the background and the download link expires after a few days."
          >
            {programId ? <ExportProgramBundle programId={programId} code={program?.code} /> : null}
          </FieldRow>
        </ReadOnlyFieldset>
      </div>

      {/* Destructive actions live on the Archive / Delete page (#977). */}
      <DangerZoneLink to="#lifecycle" />
    </div>
  );
}
