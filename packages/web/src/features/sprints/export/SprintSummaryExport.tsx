import { PdfExportButton } from '@/features/export/PdfExportButton';
import { useBurnChartData } from '@/features/reports/useBurnChartData';
import type { SprintOutcome } from '@/hooks/useSprints';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { localTodayIso } from '@/lib/localDate';
import { exportPdfFileName } from './pdfFileName';
import { SprintSummaryPrintLayout } from './SprintSummaryPrintLayout';
import { buildSprintSummaryData } from './sprintSummaryData';

/** "Export summary PDF" for a closed sprint (#1102). */
export function SprintSummaryExport({ outcome }: { outcome: SprintOutcome }) {
  // Same arguments as the page's BurnChart, so this reads its cached series.
  const burn = useBurnChartData({
    sprintId: outcome.sprint_id,
    variant: 'burndown',
    metric: 'tasks',
  });
  return (
    <PdfExportButton
      label="Export summary PDF"
      fileName={exportPdfFileName('sprint-summary', outcome.name, localTodayIso())}
      disabledReason={
        burn.isLoading
          ? 'The burndown is still loading'
          : burn.isError
            ? "The burndown couldn't be loaded"
            : null
      }
    >
      <SprintSummaryPrintLayout
        data={buildSprintSummaryData(outcome)}
        burndown={burn.showEmpty ? null : burn.points}
        metric={burn.effectiveMetric === 'points' ? 'story points' : 'tasks'}
        generatedOn={fmtUtcMedium(localTodayIso())}
      />
    </PdfExportButton>
  );
}
