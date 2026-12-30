import { boardExportFooterWatermark } from '@/features/board/export/boardExportEdition';
import { PdfExportButton } from '@/features/export/PdfExportButton';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { localTodayIso } from '@/lib/localDate';
import type { SprintTargetMilestone } from '@/types';
import { buildMilestoneForecastData, type MilestoneForecastPage } from './milestoneForecastData';
import { exportPdfFileName } from './pdfFileName';

export function MilestoneForecastPrintLayout({
  data,
  generatedOn,
}: {
  data: MilestoneForecastPage;
  generatedOn: string;
}) {
  const watermark = boardExportFooterWatermark();
  return (
    <div
      style={{ width: 1123 }}
      className="theme-light bg-white p-8 font-sans text-neutral-text-primary"
    >
      <header data-print-text="masthead" className="mb-6 border-b border-neutral-border pb-3">
        <p className="text-xs uppercase tracking-wide text-neutral-text-secondary">
          Milestone forecast{' '}
        </p>
        <h1 className="text-2xl font-semibold">{data.title}</h1>
      </header>
      <dl className="grid grid-cols-2 gap-6">
        <div data-print-text="card" className="rounded-card border border-neutral-border p-4">
          <dt className="text-xs uppercase tracking-wide text-neutral-text-secondary">
            Milestone date (scheduled){' '}
          </dt>
          <dd className="tppm-mono mt-1 text-lg font-semibold">{data.milestoneDate}</dd>
        </div>
        <div data-print-text="card" className="rounded-card border border-neutral-border p-4">
          <dt className="text-xs uppercase tracking-wide text-neutral-text-secondary">
            Projected finish{' '}
          </dt>
          <dd className="mt-1 text-lg font-semibold">{data.projection}</dd>
        </div>
      </dl>
      {data.delta && (
        <p data-print-text="delta" className="mt-4 text-sm font-medium">
          {data.delta}
        </p>
      )}
      {data.notes.map((note) => (
        <p key={note} data-print-text="note" className="mt-2 text-xs text-neutral-text-secondary">
          {note}
        </p>
      ))}
      <footer data-print-text="footer" className="mt-8 text-xs text-neutral-text-secondary">
        Generated {generatedOn}
        {watermark && ` · ${watermark}`}
      </footer>
    </div>
  );
}

interface Props {
  milestone: SprintTargetMilestone;
  iteration: string;
  scopeDrifted: boolean;
}

/** "Export forecast PDF" for a sprint's bound milestone (#1102). */
export function MilestoneForecastExport({ milestone, iteration, scopeDrifted }: Props) {
  const forecast = milestone.forecast;
  return (
    <PdfExportButton
      label="Export forecast PDF"
      fileName={exportPdfFileName('milestone-forecast', milestone.name, localTodayIso())}
      disabledReason={
        forecast?.status === 'computed' ? null : 'There is no forecast for this milestone yet'
      }
    >
      <MilestoneForecastPrintLayout
        data={buildMilestoneForecastData(milestone, iteration, scopeDrifted)}
        generatedOn={fmtUtcMedium(localTodayIso())}
      />
    </PdfExportButton>
  );
}
