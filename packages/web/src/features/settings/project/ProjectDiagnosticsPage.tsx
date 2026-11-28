import { SettingsPageTitle, LearnMoreLink } from '../SettingsShell';
import { Button } from '@/components/Button';
import { PAGE_BUTTON } from '@/components/page2/classes';
import { useProjectId } from '@/hooks/useProjectId';
import { bugReportExportErrorText, useBugReportExport } from '../hooks/useBugReportExport';

/**
 * Project > Diagnostics settings section (#5197). Scheduler+ only: the parent page mounts
 * it only for that band, and the server is the authority (403 is rendered as copy too).
 *
 * The file is redacted server-side (names and velocity inputs removed) but still carries
 * real dates, so the copy says what it contains before the user attaches it to a public issue.
 */
export function ProjectDiagnosticsPage() {
  const projectId = useProjectId();
  const exportFile = useBugReportExport(projectId ?? '');
  const busy = exportFile.isPending;

  return (
    <div>
      <SettingsPageTitle
        title="Diagnostics"
        subtitle="Export this project's schedule as a file you can attach to a bug report."
      />
      <div className="px-6 pb-8 max-w-[720px]">
        <div className="rounded-card border border-neutral-border bg-neutral-surface-raised p-4">
          <h2 className="text-[13px] font-semibold text-neutral-text-primary mb-1">
            Export schedule for a bug report
          </h2>
          <p className="text-[12px] text-neutral-text-secondary mb-2">
            Downloads the inputs the scheduling engine used, so a maintainer can reproduce a date
            that looks wrong.
          </p>
          <ul className="list-disc pl-4 mb-3 space-y-0.5">
            <li className="text-[11px] text-neutral-text-secondary">
              Task and project names are removed. Dates, durations, dependencies, calendars and
              progress are kept, so review the file before you post it publicly.
            </li>
            <li className="text-[11px] text-neutral-text-secondary">
              Only this project is exported. Dates set by a program-wide schedule may not reproduce.
            </li>
            <li className="text-[11px] text-neutral-text-secondary">
              Requires Scheduler or above. Each export runs a full schedule pass.
            </li>
          </ul>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              onClick={() => exportFile.mutate()}
              disabled={busy}
              aria-busy={busy}
              className={`${PAGE_BUTTON} max-md:w-full`}
            >
              {busy ? 'Preparing…' : 'Download schedule file'}
            </Button>
            {exportFile.isSuccess ? (
              <span className="text-[11px] text-neutral-text-secondary" role="status">
                Downloaded {exportFile.data}
              </span>
            ) : null}
          </div>
          {exportFile.isError ? (
            <p className="mt-2 text-[11px] text-semantic-critical" role="alert">
              {bugReportExportErrorText(exportFile.error)}
            </p>
          ) : null}
          <LearnMoreLink href="overview/known-issues/#how-to-report-a-scheduling-bug" className="mt-3" />
        </div>
      </div>
    </div>
  );
}
