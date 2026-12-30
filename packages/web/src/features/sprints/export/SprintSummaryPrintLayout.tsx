import { SignalPrivacyNote } from '@/components/SignalPrivacyNote';
import { boardExportFooterWatermark } from '@/features/board/export/boardExportEdition';
import type { NormPoint } from '@/features/reports/burnChartData';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import type { SprintSummaryData } from './sprintSummaryData';

/** ≈ A4 landscape at 96 dpi, the same canvas the board export uses. */
const PRINT_WIDTH_PX = 1123;
const W = 1000;
const H = 220;

/**
 * A static burndown: the chart on screen is interactive, animated and themed, none
 * of which survives a snapshot, so this plots the same server series as two lines.
 */
function PrintBurndown({ points, metric }: { points: NormPoint[]; metric: string }) {
  const max = Math.max(1, ...points.flatMap((p) => [p.remaining ?? 0, p.ideal ?? 0]));
  const x = (i: number) => (points.length > 1 ? (i / (points.length - 1)) * W : 0);
  const line = (pick: (p: NormPoint) => number | null) =>
    points
      .flatMap((p, i) => {
        const v = pick(p);
        return v == null ? [] : [`${x(i)},${H - (v / max) * H}`];
      })
      .join(' ');
  return (
    <div data-print-keep>
      <p data-print-text="legend" className="mb-1 text-xs text-neutral-text-secondary">
        Remaining {metric} (solid) against the ideal line (dashed) · peak {max} ·{' '}
        {fmtUtcMedium(points[0].date)} to {fmtUtcMedium(points[points.length - 1].date)}
      </p>
      <svg viewBox={`-4 -4 ${W + 8} ${H + 8}`} width="100%" height={H}>
        <line x1="0" y1={H} x2={W} y2={H} stroke="currentColor" strokeWidth="1" opacity="0.3" />
        <polyline
          points={line((p) => p.ideal)}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="6 4"
          opacity="0.6"
        />
        <polyline
          data-testid="print-burndown-actual"
          points={line((p) => p.remaining)}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
        />
      </svg>
    </div>
  );
}

interface Props {
  data: SprintSummaryData;
  burndown: NormPoint[] | null;
  metric: string;
  /** When the export was made, pre-formatted. */
  generatedOn: string;
}

export function SprintSummaryPrintLayout({ data, burndown, metric, generatedOn }: Props) {
  const watermark = boardExportFooterWatermark();
  return (
    <div
      style={{ width: PRINT_WIDTH_PX }}
      className="theme-light bg-white p-6 font-sans text-neutral-text-primary"
    >
      <header data-print-text="masthead" className="mb-4 border-b border-neutral-border pb-3">
        <h1 className="text-lg font-semibold">{data.title}</h1>
        <p className="mt-0.5 text-xs text-neutral-text-secondary">{data.window}</p>
        {data.goal && <p className="mt-1 text-sm">{data.goal}</p>}
      </header>
      <div className="grid grid-cols-5 gap-3">
        {data.cards.map((card) => (
          <div
            key={card.label}
            data-print-text="card"
            className="rounded-card border border-neutral-border p-3"
          >
            <div className="text-xs uppercase tracking-wide text-neutral-text-secondary">
              {card.label}{' '}
            </div>
            <div className="mt-1 text-sm font-semibold">{card.value}</div>
          </div>
        ))}
      </div>
      {data.velocitySuppressed && (
        <div data-print-text="note" className="mt-2">
          <SignalPrivacyNote subject="velocity" testId="print-velocity-private" />
        </div>
      )}
      <h2 data-print-text="heading" className="mb-1 mt-4 text-sm font-semibold">
        What didn&apos;t ship
      </h2>
      {data.didntShipNote ? (
        <p data-print-text="row" className="text-xs">
          {data.didntShipNote}
        </p>
      ) : (
        <ul className="divide-y divide-neutral-border text-xs">
          {data.didntShip.map((row) => (
            <li key={`${row.id}-${row.title}`} data-print-text="row" className="flex gap-3 py-1">
              <span className="tppm-mono w-28 shrink-0">{row.id} </span>
              <span className="flex-1">{row.title} </span>
              <span className="tppm-mono shrink-0">{row.points} </span>
              <span className="w-24 shrink-0 text-right">{row.disposition}</span>
            </li>
          ))}
        </ul>
      )}
      <h2 data-print-text="heading" className="mb-1 mt-4 text-sm font-semibold">
        Burndown
      </h2>
      {burndown && burndown.length > 0 ? (
        <PrintBurndown points={burndown} metric={metric} />
      ) : (
        <p data-print-text="row" className="text-xs">
          No burndown data is available.
        </p>
      )}
      <footer data-print-text="footer" className="mt-4 text-xs text-neutral-text-secondary">
        Generated {generatedOn}
        {watermark && ` · ${watermark}`}
      </footer>
    </div>
  );
}
