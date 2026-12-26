import { useQuery, queryOptions } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type {
  AttachmentsOverridePolicy,
  CalendarOverridePolicy,
  DurationChangePercentPolicy,
  EstimationScale,
  IterationLabelOverridePolicy,
  MCAttributionAudience,
  MCHistoryOverridePolicy,
  MethodologyOverridePolicy,
  ProgramMethodology,
  PublicSharingOverridePolicy,
  TaskDurationChangePercentOverridePolicy,
  WorkspaceCapability,
  WorkspaceSettings,
} from '@/api/types';

// Re-export the type so existing call sites that import from this module keep
// working without changing their import path.
export type { WorkspaceSettings };

/** snake_case shape returned by GET /workspace/ */
interface WorkspaceSettingsRaw {
  name: string;
  subdomain: string;
  timezone: string;
  fiscal_year_start_month: number;
  fiscal_year_start_day: number;
  fiscal_year_start_display: string;
  work_week: boolean[];
  default_project_view: string;
  allow_guests: boolean;
  guest_count?: number;
  public_sharing: boolean;
  public_sharing_override_policy: PublicSharingOverridePolicy;
  iteration_label: string;
  iteration_label_override_policy: IterationLabelOverridePolicy;
  mc_history_enabled: boolean;
  mc_history_retention_cap: number;
  mc_history_attribution_audience: MCAttributionAudience;
  mc_history_override_policy: MCHistoryOverridePolicy;
  task_duration_change_percent_policy: DurationChangePercentPolicy;
  near_critical_threshold_days: number;
  task_duration_change_percent_override_policy: TaskDurationChangePercentOverridePolicy;
  estimation_scale: EstimationScale;
  sprint_picker_ready_only_default: boolean;
  methodology: ProgramMethodology;
  methodology_override_policy: MethodologyOverridePolicy;
  attachments_enabled: boolean;
  feedback_enabled?: boolean;
  feedback_url?: string;
  allowed_attachment_types: string[];
  attachments_override_policy: AttachmentsOverridePolicy;
  mcp_enabled?: boolean;
  /** Workspace area switches (ADR-1460). Absent on a pre-0.5 server. */
  capabilities?: WorkspaceCapability[];
  calendar: string | null;
  calendar_override_policy: CalendarOverridePolicy;
  logo_url: string | null;
}

/** Maps snake_case wire shape to the camelCase interface consumed by pages. */
function mapSettings(raw: WorkspaceSettingsRaw): WorkspaceSettings {
  return {
    name: raw.name,
    subdomain: raw.subdomain,
    timezone: raw.timezone,
    fiscalYearStartMonth: raw.fiscal_year_start_month,
    fiscalYearStartDay: raw.fiscal_year_start_day,
    fiscalYearStartDisplay: raw.fiscal_year_start_display,
    workWeek: raw.work_week,
    defaultProjectView: raw.default_project_view,
    allowGuests: raw.allow_guests,
    guestCount: raw.guest_count,
    publicSharing: raw.public_sharing,
    publicSharingOverridePolicy: raw.public_sharing_override_policy,
    iterationLabel: raw.iteration_label,
    iterationLabelOverridePolicy: raw.iteration_label_override_policy,
    mcHistoryEnabled: raw.mc_history_enabled,
    mcHistoryRetentionCap: raw.mc_history_retention_cap,
    mcHistoryAttributionAudience: raw.mc_history_attribution_audience,
    mcHistoryOverridePolicy: raw.mc_history_override_policy,
    taskDurationChangePercentPolicy: raw.task_duration_change_percent_policy,
    nearCriticalThresholdDays: raw.near_critical_threshold_days,
    taskDurationChangePercentOverridePolicy: raw.task_duration_change_percent_override_policy,
    estimationScale: raw.estimation_scale,
    sprintPickerReadyOnlyDefault: raw.sprint_picker_ready_only_default,
    methodology: raw.methodology,
    methodologyOverridePolicy: raw.methodology_override_policy,
    attachmentsEnabled: raw.attachments_enabled,
    // ADR-1460 §4: fail open. A server that sends no switches has every area on.
    capabilities: raw.capabilities ?? [],
    // #2392. Optional on the wire so a pre-0.4 server does not break the page;
    // absent reads as "enabled with the built-in tracker", which is the default.
    feedbackEnabled: raw.feedback_enabled ?? true,
    feedbackUrl: raw.feedback_url ?? '',
    allowedAttachmentTypes: raw.allowed_attachment_types,
    attachmentsOverridePolicy: raw.attachments_override_policy,
    // Optional on the wire so a pre-0.5 server reads as the default (open).
    mcpEnabled: raw.mcp_enabled ?? true,
    calendar: raw.calendar,
    calendarOverridePolicy: raw.calendar_override_policy,
    logoUrl: raw.logo_url,
  };
}

/**
 * The read behind {@link useWorkspaceSettings}.
 * Shared by the page's hook and the intent prefetch so the key and params cannot
 * drift apart: a prefetch under another key adds a request and saves nothing.
 */
export function workspaceSettingsQueryOptions() {
  return queryOptions({
    queryKey: ['workspace-settings'],
    queryFn: async () => {
      const res = await apiClient.get<WorkspaceSettingsRaw>('/workspace/');
      return mapSettings(res.data);
    },
  });
}

export function useWorkspaceSettings() {
  return useQuery(workspaceSettingsQueryOptions());
}
