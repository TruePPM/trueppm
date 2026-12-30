/**
 * Export / Print for the program schedule (issue 1292): the project export's
 * dialog, print surface and PDF pipeline, fed by the program payload the page
 * has already loaded. No new read, so it widens nobody's access.
 */
import { useCallback, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/Button';
import { FilePdfIcon } from '@/components/Icons';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { formatChord } from '@/lib/platform';
import { ScheduleExportDialog } from '@/features/schedule/export/ScheduleExportDialog';
import { SchedulePrintLayout } from '@/features/schedule/export/SchedulePrintLayout';
import { useScheduleExport } from '@/features/schedule/export/useScheduleExport';
import type { ScheduleExportOptions } from '@/features/schedule/export/exportOptions';
import type { Task, TaskLink } from '@/types';
import type { ProgramSchedule } from '../hooks/useProgramSchedule';
import { buildProgramPrintData } from './programPrintData';

const unavailable = () => Promise.reject(new Error('Not offered for programs'));

interface ProgramScheduleExportProps {
  programName: string;
  schedule: ProgramSchedule;
  tasks: Task[];
  links: TaskLink[];
}

export function ProgramScheduleExport({
  programName,
  schedule,
  tasks,
  links,
}: ProgramScheduleExportProps) {
  const { user } = useCurrentUser();
  const userName = user?.display_name ?? null;
  const buildData = useCallback(
    (options: ScheduleExportOptions, generatedAtIso: string) =>
      buildProgramPrintData({
        schedule,
        programName,
        userName,
        workspaceUrl: window.location.origin,
        generatedAtIso,
        includeNonCritical: options.includeNonCritical,
      }),
    [schedule, programName, userName],
  );
  const scheduleExport = useScheduleExport({
    projectName: programName,
    projectKey: null,
    workspaceUrl: window.location.origin,
    userName,
    tasks,
    links,
    forecast: null,
    getVisibleWindow: () => null,
    visibleWindowAvailable: false,
    loadSteering: unavailable,
    buildData,
    initialOptions: { includeNonCritical: true, includeOwnerColumn: false },
  });
  const { openDialog, canExport } = scheduleExport;

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'e')) return;
      const target = e.target as HTMLElement | null;
      if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName ?? '')) {
        return;
      }
      if (!canExport) return;
      e.preventDefault();
      openDialog();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openDialog, canExport]);

  return (
    <>
      <Button
        variant="secondary"
        onClick={openDialog}
        disabled={!canExport}
        aria-keyshortcuts="Shift+Meta+E Shift+Control+E"
        title={`Export or print the program schedule (${formatChord('mod+shift+e')})`}
      >
        <FilePdfIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Export / Print
      </Button>
      {scheduleExport.open &&
        createPortal(
          <ScheduleExportDialog
            scope="program"
            phase={scheduleExport.phase}
            options={scheduleExport.options}
            setOption={scheduleExport.setOption}
            filteredCount={scheduleExport.filteredCount}
            estimateMs={scheduleExport.estimateMs}
            progress={scheduleExport.progress}
            result={scheduleExport.result}
            error={scheduleExport.error}
            visibleWindowAvailable={false}
            onExport={scheduleExport.startExport}
            onCancelGenerating={scheduleExport.cancel}
            onReset={scheduleExport.reset}
            onOpenInViewer={scheduleExport.openInViewer}
            onClose={scheduleExport.closeDialog}
          />,
          document.body,
        )}
      {scheduleExport.printSurfaceMounted &&
        createPortal(
          <div aria-hidden="true" className="pointer-events-none absolute -left-[99999px] top-0">
            <SchedulePrintLayout
              ref={scheduleExport.printRef}
              data={scheduleExport.printData}
              paper={scheduleExport.options.paper}
              dataDate={scheduleExport.printDataDate || undefined}
              includeArrows={scheduleExport.options.includeArrows}
              includeOwnerColumn={false}
              includeCpSummary={scheduleExport.options.includeCpSummary}
              layoutChoice={scheduleExport.options.layout}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
