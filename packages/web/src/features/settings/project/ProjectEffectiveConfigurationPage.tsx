import { Link } from 'react-router';
import { DataTable, type DataTableColumn } from '@/components/page2/DataTable';
import { FOCUS_RING, HIT_44 } from '@/components/page2/classes';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useProject } from '@/hooks/useProject';
import { useProjectId } from '@/hooks/useProjectId';
import { useResolvedProjectSettings } from '@/hooks/useResolvedProjectSettings';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import {
  useMethodologyProvenance,
  type MethodologyProvenance,
} from '../hooks/useMethodologyProvenance';
import { settingsFieldHref } from '../settingsFields';
import { SettingsPageTitle } from '../SettingsShell';
import { configurationRows, lockReason, type ConfigurationRow } from './effectiveConfiguration';

const TITLE = 'Effective configuration';
/** The table's rows carry no vertical padding, so a cell that can wrap brings its own. */
const CELL = 'py-1.5';
const NOTE = 'mt-0.5 block max-w-[440px] text-xs text-p1-text-2';

/**
 * When this project's own methodology last changed (ADR-1721).
 *
 * Every project stores a methodology, so "This project" decides it even where nobody ever
 * picked one. "Not changed since the project was created" is as far as the record goes: the
 * value may have been chosen in the create form, so this never says nobody chose it.
 */
function MethodologyNote({ provenance }: { provenance: MethodologyProvenance }) {
  const { formatInstantDate } = useUserDateFormat();
  switch (provenance.status) {
    case 'changed':
      return (
        <span className={NOTE}>
          Last changed on {formatInstantDate(provenance.setAt, 'medium')}
          {provenance.setBy && ` by ${provenance.setBy}`}
        </span>
      );
    case 'never':
      return <span className={NOTE}>Not changed since the project was created</span>;
    case 'failed':
      return (
        <span className={NOTE}>
          When it last changed could not be loaded.{' '}
          <button
            type="button"
            onClick={provenance.retry}
            aria-label="Retry loading when the methodology last changed"
            className={`rounded font-medium text-p1-text-1 underline ${HIT_44} ${FOCUS_RING}`}
          >
            Retry
          </button>
        </span>
      );
    // Unknown is a server that cannot tell. Saying nothing is the only true thing to say.
    default:
      return null;
  }
}

function ValueCell({ row }: { row: ConfigurationRow }) {
  return (
    <div className={CELL}>
      <span className="block max-w-[320px]">{row.value}</span>
      {!row.setting.has_consumer && (
        <span className={NOTE}>Not enforced. Nothing in TruePPM reads this setting.</span>
      )}
      {row.overruledByServer && (
        <span className={NOTE}>No effect while it is off for the whole server.</span>
      )}
    </div>
  );
}

function ChangeCell({ row, href }: { row: ConfigurationRow; href: string | null }) {
  const reason = lockReason(row.setting);
  if (reason) return <span className={`block max-w-[260px] ${CELL}`}>{reason}</span>;
  return (
    <>
      {row.setting.has_consumer ? 'Yes' : 'Yes, with no effect'}
      {href && (
        <>
          {' '}
          <Link
            to={href}
            aria-label={`Open the ${row.label} setting`}
            className={`ml-1 rounded font-medium text-p1-text-1 underline underline-offset-2 ${HIT_44} ${FOCUS_RING}`}
          >
            Open
          </Link>
        </>
      )}
    </>
  );
}

interface ProjectEffectiveConfigurationPageProps {
  /** Whether the sections that own these settings are on this page to link to. */
  linkToOwners: boolean;
  /** Whether the controls that render only beside the Team section are present. */
  showsTeamFields?: boolean;
}

/**
 * Project settings, Effective configuration: every inherited setting in one table, with the
 * value in force, the scope that decided it and whether the project may change it (#3717).
 *
 * Read-only for everyone. "Can this project change it?" is about the setting and never the
 * reader's role, so an Admin and a Viewer read the same table; only the links differ.
 * Values, scopes and locks all come resolved from the server (ADR-1762).
 */
export function ProjectEffectiveConfigurationPage({
  linkToOwners,
  showsTeamFields = false,
}: ProjectEffectiveConfigurationPageProps) {
  const projectId = useProjectId();
  const { data: project } = useProject(projectId);
  const { data, isError, error, refetch } = useResolvedProjectSettings(projectId);
  const provenance = useMethodologyProvenance(
    projectId ? `/projects/${projectId}` : undefined,
    project?.methodology,
  );

  const hrefFor = ({ owner }: ConfigurationRow): string | null => {
    if (!linkToOwners || !owner || (owner.teamOnly && !showsTeamFields)) return null;
    return settingsFieldHref(`/projects/${projectId}/settings#${owner.section}`, owner.field);
  };

  const columns: DataTableColumn<ConfigurationRow>[] = [
    {
      key: 'setting',
      header: 'Setting',
      width: '200px',
      cell: (row) => <span className="font-medium">{row.label}</span>,
    },
    { key: 'value', header: 'Value', width: '150px', cell: (row) => <ValueCell row={row} /> },
    {
      key: 'source',
      header: 'Decided by',
      width: '180px',
      cell: (row) => (
        <div className={CELL}>
          <span className="block">{row.decidedBy}</span>
          {row.key === 'methodology' && row.setting.source === 'project' && (
            <>
              {row.setting.value === row.setting.inherited_value && (
                <span className={NOTE}>Same as the value a new project here would get</span>
              )}
              <MethodologyNote provenance={provenance} />
            </>
          )}
        </div>
      ),
    },
    {
      key: 'overridable',
      header: 'Can this project change it?',
      width: '190px',
      cell: (row) => <ChangeCell row={row} href={hrefFor(row)} />,
    },
  ];

  return (
    <div>
      <SettingsPageTitle
        title={TITLE}
        subtitle="Every setting this project can inherit: the value in force, and which scope decided it. Read-only."
      />
      <div className="max-w-[960px] px-6 pb-8 pt-4">
        {data ? (
          <DataTable
            caption="Inherited settings and what decided them"
            columns={columns}
            rows={configurationRows(data.settings)}
            rowKey={(row) => row.key}
          />
        ) : isError ? (
          <QueryErrorState
            variant="inline"
            message="Couldn't load the effective configuration."
            onRetry={() => void refetch()}
            error={error}
          />
        ) : (
          <LoadingSkeleton
            variant="table"
            label="Loading the effective configuration"
            columns={columns}
            rows={8}
          />
        )}
      </div>
    </div>
  );
}
