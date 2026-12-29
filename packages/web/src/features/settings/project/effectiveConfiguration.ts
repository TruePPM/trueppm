import type {
  DurationChangePercentPolicy,
  EstimationScale,
  MCAttributionAudience,
  ResolvedProjectSettings,
  ResolvedSetting,
  SettingSource,
} from '@/api/types';
import { ATTACHMENT_TYPE_CATALOG } from '@/lib/attachmentTypes';
import { methodologyLabel } from '@/lib/methodologyLabel';
import type { Methodology } from '@/types';
import { DURATION_CHANGE_POLICY_OPTIONS } from '../durationChangePolicy';
import { ESTIMATION_SCALE_OPTIONS } from '../estimationScale';
import { MC_ATTRIBUTION_OPTIONS } from '../forecastHistory';
import { describeWorkingDays } from './calendarDisplay';

/** Where the setting is edited: a project settings section and the control's field anchor. */
export interface SettingOwner {
  section: string;
  /** The `data-settings-field` anchor in that section. */
  field: string;
  /** The control renders only for a project whose Team section is on. */
  teamOnly?: boolean;
}

interface SettingDescriptor {
  key: string;
  label: string;
  format: (value: unknown) => string;
  owner?: SettingOwner;
}

/** One table row, ready to print. */
export interface ConfigurationRow {
  key: string;
  label: string;
  value: string;
  decidedBy: string;
  setting: ResolvedSetting;
  owner?: SettingOwner;
  /** The operator's switch is off, so this value is on and still has no effect. */
  overruledByServer: boolean;
}

const onOff = (value: unknown) => (value ? 'On' : 'Off');
const allowedBlocked = (value: unknown) => (value ? 'Allowed' : 'Blocked');
const shownHidden = (value: unknown) => (value ? 'Shown' : 'Hidden');

/** The option's label, or the raw value when a newer server sends one this build lacks. */
function optionLabel<T extends string>(
  options: ReadonlyArray<{ value: T; label: string }>,
): (value: unknown) => string {
  return (value) => options.find((o) => o.value === value)?.label ?? fallback(value);
}

function fallback(value: unknown): string {
  if (typeof value === 'boolean') return onOff(value);
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (value === null || value === undefined) return 'Not set';
  return JSON.stringify(value);
}

function days(value: unknown): string {
  return typeof value === 'number'
    ? `${value} working ${value === 1 ? 'day' : 'days'}`
    : fallback(value);
}

function calendar(value: unknown): string {
  if (value === null) return 'Monday to Friday, 8 hours a day';
  if (typeof value !== 'object' || value === undefined) return fallback(value);
  const { name, working_days: mask } = value as { name?: unknown; working_days?: unknown };
  if (typeof name !== 'string') return fallback(value);
  return typeof mask === 'number' ? `${name} (${describeWorkingDays(mask)})` : name;
}

function fileTypes(value: unknown): string {
  if (!Array.isArray(value)) return fallback(value);
  if (value.length === 0) return 'No file types';
  return value
    .map((mime) => ATTACHMENT_TYPE_CATALOG.find((t) => t.mime === mime)?.label ?? String(mime))
    .join(', ');
}

const TEAM_WORKFLOW = 'how-this-team-works';

/** Every inherited setting this build can name, in reading order. */
const DESCRIPTORS: readonly SettingDescriptor[] = [
  {
    key: 'methodology',
    label: 'Methodology',
    format: (v) => methodologyLabel(v as Methodology) ?? fallback(v),
    owner: { section: TEAM_WORKFLOW, field: 'Methodology' },
  },
  {
    key: 'iteration_label',
    label: 'Iteration terminology',
    format: fallback,
    owner: { section: 'general', field: 'Iteration terminology', teamOnly: true },
  },
  {
    key: 'estimation_scale',
    label: 'Estimation scale',
    format: optionLabel<EstimationScale>(ESTIMATION_SCALE_OPTIONS),
    owner: { section: TEAM_WORKFLOW, field: 'Estimation scale' },
  },
  {
    key: 'sprint_picker_ready_only_default',
    label: 'Story picker shows Ready stories only',
    format: onOff,
    owner: { section: 'general', field: 'Story picker shows Ready stories only, by default' },
  },
  {
    key: 'calendar',
    label: 'Working calendar',
    format: calendar,
    owner: { section: 'general', field: 'Working calendar' },
  },
  {
    key: 'near_critical_threshold_days',
    label: 'Near-critical threshold',
    format: days,
    owner: { section: 'general', field: 'Near-critical threshold' },
  },
  {
    key: 'task_duration_change_percent_policy',
    label: 'Percent complete when a duration changes',
    format: optionLabel<DurationChangePercentPolicy>(DURATION_CHANGE_POLICY_OPTIONS),
    owner: { section: 'general', field: 'Duration change → percent complete' },
  },
  {
    key: 'mc_history_enabled',
    label: 'Monte Carlo run history',
    format: onOff,
    owner: { section: 'general', field: 'Keep Monte Carlo run history' },
  },
  {
    key: 'mc_history_retention_cap',
    label: 'Run history limit',
    format: (v) => (typeof v === 'number' ? `${v} ${v === 1 ? 'run' : 'runs'}` : fallback(v)),
    owner: { section: 'general', field: 'Run history limit' },
  },
  {
    key: 'mc_history_attribution_audience',
    label: 'Run attribution visible to',
    format: optionLabel<MCAttributionAudience>(MC_ATTRIBUTION_OPTIONS),
    owner: { section: 'general', field: 'Run attribution visible to' },
  },
  {
    key: 'surface_visibility.reporting',
    label: 'Reports view',
    format: shownHidden,
    owner: { section: 'surfaces', field: 'Reports' },
  },
  {
    key: 'surface_visibility.time_tracking',
    label: 'Time tracking view',
    format: shownHidden,
    owner: { section: 'surfaces', field: 'Time tracking' },
  },
  {
    key: 'surface_visibility.baselines',
    label: 'Baseline comparison',
    format: shownHidden,
    owner: { section: 'surfaces', field: 'Baselines' },
  },
  {
    key: 'surface_visibility.monte_carlo',
    label: 'Monte Carlo forecast',
    format: shownHidden,
    owner: { section: 'surfaces', field: 'Monte-Carlo forecast' },
  },
  {
    key: 'attachments_enabled',
    label: 'File attachments',
    format: onOff,
    owner: { section: 'attachments', field: 'File attachments' },
  },
  {
    key: 'allowed_attachment_types',
    label: 'Allowed file types',
    format: fileTypes,
    owner: { section: 'attachments', field: 'Allowed file types' },
  },
  {
    key: 'public_sharing',
    label: 'Public sharing',
    format: onOff,
    owner: { section: 'general', field: 'Public sharing' },
  },
  {
    key: 'allow_guests',
    label: 'Allow guests',
    format: onOff,
    owner: { section: 'general', field: 'Allow guests' },
  },
  {
    key: 'mcp_enabled',
    label: 'Agent read access',
    format: allowedBlocked,
    owner: { section: 'agents', field: 'Agent read access' },
  },
  {
    key: 'instance.public_sharing_enabled',
    label: 'Public links on this server',
    format: onOff,
  },
  { key: 'instance.mcp_enabled', label: 'Agent access on this server', format: onOff },
];

/** Settings the operator can switch off for the whole server, and the row that says so. */
const SERVER_SWITCH: Record<string, string> = {
  public_sharing: 'instance.public_sharing_enabled',
  mcp_enabled: 'instance.mcp_enabled',
};

const SOURCE_LABEL: Record<SettingSource, string> = {
  instance: 'Server',
  workspace: 'Workspace',
  program: 'Program',
  project: 'This project',
  default: 'Built-in default',
};

function decidedBy(key: string, source: SettingSource): string {
  // A surface with no choice of its own follows the methodology in force, which is not
  // the same fact as a value built into the product.
  if (source === 'default' && key.startsWith('surface_visibility.')) return 'Methodology default';
  return SOURCE_LABEL[source] ?? source;
}

/**
 * The table's rows, in reading order. A key this build does not know is still listed, last
 * and under its raw name: the page's claim is that it shows every inherited setting.
 */
export function configurationRows(
  settings: ResolvedProjectSettings['settings'],
): ConfigurationRow[] {
  const known = new Set(DESCRIPTORS.map((d) => d.key));
  const unknown: SettingDescriptor[] = Object.keys(settings)
    .filter((key) => !known.has(key))
    .map((key) => ({ key, label: key, format: fallback }));

  return [...DESCRIPTORS, ...unknown].flatMap((d) => {
    const setting = settings[d.key];
    if (setting === undefined) return [];
    const serverSwitch = settings[SERVER_SWITCH[d.key]];
    return [
      {
        key: d.key,
        label: d.label,
        value: d.format(setting.value),
        decidedBy: decidedBy(d.key, setting.source),
        setting,
        owner: d.owner,
        overruledByServer: setting.value === true && serverSwitch?.value === false,
      },
    ];
  });
}

/** Why the project cannot change a setting. Null when it can. */
export function lockReason({ locked_by: lockedBy, source }: ResolvedSetting): string | null {
  switch (lockedBy) {
    case null:
      return null;
    case 'inherit_policy':
      return 'No. The workspace policy is to inherit.';
    case 'enforce_policy':
      return 'No. The workspace enforces this value.';
    case 'parent_denial':
      return `No. The ${source} blocked it, and a project can’t allow it again.`;
    case 'instance':
      return 'No. The server operator sets this.';
    default:
      return 'No.';
  }
}
