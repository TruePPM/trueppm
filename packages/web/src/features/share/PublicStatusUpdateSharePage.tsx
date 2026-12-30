import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { FOCUS_RING } from '@/components/page2/classes';
import { SnapshotPanel } from '@/components/page2/SnapshotPanel';
import { HealthBandChip, StatusChip, BAND_TONE } from '@/components/page2/StatusChip';
import { useMinWidth } from '@/features/shell2/useMinWidth';
import { fmtSlip, snapshotRows } from '@/features/project/statusUpdates/statusUpdateModel';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { formatMoney, formatMoneyWhole } from '@/lib/formatMoney';
import { RAG_BAND, asHealthBand, ragLabel } from '@/lib/ragBand';
import { FORECAST_RATES, RatesNote } from '@/features/project/cost/RatesNote';
import {
  classifyStatusUpdateShareError,
  fetchPublicStatusUpdate,
  narrativeParagraphs,
  type PublicStatusUpdate,
  type StatusUpdateShareErrorKind,
} from './statusUpdateShareApi';
import { StatusSharePhases } from './StatusSharePhases';
import { useNoReferrer } from './useNoReferrer';

/** Wide enough for the desktop frame: the narrative shows in full. */
const WIDE_PX = 768;

function StatePage({ title, body }: { title: string; body: string }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-p1-surface-0 px-4">
      <div className="w-full max-w-sm rounded-lg border border-p1-hairline bg-p1-surface-1 p-6 text-center">
        <h1 className="mb-1 text-sm font-semibold text-p1-text-1">{title}</h1>
        <p className="text-sm text-p1-text-2">{body}</p>
      </div>
      {/* The brand mark on every state, so a recipient can tell the page is real. */}
      <p className="mt-4 text-xs font-medium text-p1-text-3">TruePPM</p>
    </div>
  );
}

const ERROR_COPY: Record<StatusUpdateShareErrorKind, { title: string; body: string }> = {
  unavailable: {
    title: 'This link isn’t available',
    body: 'It may have expired or been turned off. Ask the person who shared it for a new link.',
  },
  rate_limited: {
    title: 'Too many requests',
    body: 'This link was opened too often in a short time. Wait a minute and reload.',
  },
  error: {
    title: 'This update didn’t load',
    body: 'Something went wrong on our side. Reload the page to try again.',
  },
};

function Narrative({ text }: { text: string }) {
  const wide = useMinWidth(WIDE_PX);
  const [expanded, setExpanded] = useState(false);
  const paragraphs = narrativeParagraphs(text);
  if (paragraphs.length === 0) {
    return <p className="text-sm text-p1-text-2">No narrative was written for this update.</p>;
  }
  // Phone frame: the first paragraph, then a control that reveals the rest.
  const truncated = !wide && !expanded && paragraphs.length > 1;
  const shown = truncated ? paragraphs.slice(0, 1) : paragraphs;
  return (
    <div className="flex flex-col gap-2" data-testid="share-narrative">
      {shown.map((p, i) => (
        <p key={i} className="whitespace-pre-line text-sm leading-6 text-p1-text-1">
          {p}
        </p>
      ))}
      {truncated && (
        <button
          type="button"
          className={`inline-flex min-h-[44px] items-center self-start text-sm font-medium text-p1-brand underline ${FOCUS_RING}`}
          onClick={() => setExpanded(true)}
          data-testid="share-narrative-expand"
        >
          Read all {paragraphs.length} paragraphs
        </button>
      )}
    </div>
  );
}

function variance(days: number | null, unit: PublicStatusUpdate['slip_unit']): string {
  if (days === 0) return 'On commitment';
  return fmtSlip(days, unit) ?? '—';
}

/** A total the server rounded: no cents, which would claim precision it does not have. */
function rounded(amount: string, currency: string): string {
  return `About ${Number(amount) >= 100 ? formatMoneyWhole(amount, currency) : formatMoney(amount, currency)}`;
}

/** The snapshot's labor was priced when the link was made, not today (#5592). */
const SNAPSHOT_RATES = 'Actual cost is priced at the rates set when this link was made.';

/**
 * Project totals, apart from the snapshot panel because they were taken at another time:
 * when the link was made, not when the update was posted.
 */
function CostSection({ cost }: { cost: NonNullable<PublicStatusUpdate['cost']> }) {
  const rows = [
    ['Budget', cost.budget === null ? 'Not set' : formatMoney(cost.budget, cost.currency)],
    ['Actual cost', rounded(cost.actual_cost, cost.currency)],
    // "Not shown", never "Not computed": the server also withholds a P80 it did compute,
    // and does not say which, because the reason is itself a fact about the project.
    ['P80 cost', cost.p80_cost === null ? 'Not shown' : rounded(cost.p80_cost, cost.currency)],
  ];
  const p80Note =
    cost.p80_cost === null
      ? 'Actual cost is rounded.'
      : `Actual and P80 cost are rounded. The P80 cost has an 80% chance of not being exceeded${
          cost.p80_as_of ? `, from the forecast of ${fmtUtcMedium(cost.p80_as_of)}` : ''
        }.`;
  return (
    <section
      aria-labelledby="share-cost-h"
      className="flex flex-col gap-2 rounded-lg border border-p1-hairline bg-p1-surface-1 p-4"
      data-testid="share-cost"
    >
      <h2 id="share-cost-h" className="text-sm font-semibold text-p1-text-1">
        Cost
      </h2>
      <dl className="flex flex-col gap-1">
        {rows.map(([label, value]) => (
          <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-4">
            <dt className="text-sm text-p1-text-2">{label}</dt>
            <dd className="font-mono text-sm tabular-nums text-p1-text-1">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-p1-text-2">
        Taken on {fmtUtcMedium(cost.as_of)}, when this link was made. {p80Note}
      </p>
      <RatesNote
        text={cost.p80_cost === null ? SNAPSHOT_RATES : `${SNAPSHOT_RATES} ${FORECAST_RATES}`}
      />
    </section>
  );
}

function ShareBody({ data }: { data: PublicStatusUpdate }) {
  const band = asHealthBand(data.computed_health);
  const posted = fmtUtcMedium(data.posted_at);
  return (
    <div className="min-h-screen bg-p1-surface-0" data-testid="status-update-public-page">
      {/* A bare header, not app chrome: no navigation and no link into the workspace. */}
      <header className="border-b border-p1-hairline bg-p1-surface-1">
        <div className="mx-auto flex min-h-[44px] max-w-3xl items-center justify-between gap-2 px-4">
          <span className="text-sm font-semibold text-p1-text-1">TruePPM</span>
          <span
            className="rounded-full border border-p1-hairline px-2 py-0.5 text-xs text-p1-text-2"
            data-testid="share-read-only-chip"
          >
            Read-only
          </span>
        </div>
      </header>
      <main className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-6">
        <div className="flex flex-col gap-1">
          <p className="text-xs text-p1-text-2">Status update {data.seq}</p>
          <h1 className="text-xl font-semibold text-p1-text-1">{data.project.name}</h1>
          <p className="text-sm text-p1-text-2">
            Posted {posted}
            {data.author ? ` by ${data.author}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <span className="flex items-center gap-2 text-sm text-p1-text-2">
            The call
            <StatusChip
              tone={BAND_TONE[RAG_BAND[data.rag]]}
              label={ragLabel(data.rag)}
              data-testid="share-call"
            />
          </span>
          {band && (
            <span className="flex items-center gap-2 text-sm text-p1-text-2">
              Computed health
              <HealthBandChip band={band} data-testid="share-health" />
            </span>
          )}
        </div>
        <section aria-labelledby="share-narrative-h" className="flex flex-col gap-2">
          <h2 id="share-narrative-h" className="text-sm font-semibold text-p1-text-1">
            Narrative
          </h2>
          <Narrative text={data.narrative} />
        </section>
        <SnapshotPanel
          mode="frozen"
          heading={`Snapshot of update ${data.seq}`}
          asOf={fmtUtcMedium(data.as_of)}
          rows={snapshotRows(data)}
        >
          <p className="text-xs text-p1-text-2">
            Commitment:{' '}
            {data.forecast.baseline_finish
              ? fmtUtcMedium(data.forecast.baseline_finish)
              : 'not computable (no baseline is set)'}
          </p>
          {data.phases && <StatusSharePhases phases={data.phases} />}
          {data.milestones && data.milestones.length > 0 && (
            <div>
              <h4 className="text-xs text-p1-text-2">Milestones</h4>
              <ul className="flex flex-col gap-1" data-testid="share-milestones">
                {data.milestones.map((m, i) => (
                  <li
                    key={i}
                    className="flex flex-wrap items-baseline gap-x-2 text-sm text-p1-text-1"
                  >
                    <span aria-hidden="true">◆</span>
                    <span>{m.name}</span>
                    <span className="font-mono text-xs">
                      {m.cpm_finish ? fmtUtcMedium(m.cpm_finish) : 'no finish'}
                    </span>
                    <span className="text-xs text-p1-text-2">
                      vs. commitment {variance(m.variance_days, data.slip_unit)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {data.risks && (
            <div>
              <h4 className="text-xs text-p1-text-2">Top risks</h4>
              {data.risks.length === 0 ? (
                <p className="text-sm text-p1-text-2">No open risks.</p>
              ) : (
                <ul className="flex flex-col gap-1" data-testid="share-risks">
                  {data.risks.map((r, i) => (
                    <li key={i} className="text-sm text-p1-text-1">
                      {r.title}{' '}
                      <span className="text-xs text-p1-text-2">
                        probability {r.probability} × impact {r.impact} = {r.severity}
                        {r.owner ? ` · ${r.owner}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {data.decisions && (
            <div>
              <h4 className="text-xs text-p1-text-2">Open decisions</h4>
              {data.decisions.length === 0 ? (
                <p className="text-sm text-p1-text-2">No open decisions.</p>
              ) : (
                <ul className="flex flex-col gap-1" data-testid="share-decisions">
                  {data.decisions.map((d, i) => (
                    <li key={i} className="text-sm text-p1-text-1">
                      {d.title}{' '}
                      <span className="text-xs text-p1-text-2">
                        {d.due_date ? `due ${fmtUtcMedium(d.due_date)}` : 'no due date'}
                        {d.owner ? ` · ${d.owner}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </SnapshotPanel>
        {data.cost && <CostSection cost={data.cost} />}
        <p className="text-xs text-p1-text-2" data-testid="share-frozen-note">
          {data.cost ? 'Apart from cost, these facts were' : 'These facts were'} frozen when update{' '}
          {data.seq} was posted and do not change when the plan moves.
        </p>
      </main>
    </div>
  );
}

/**
 * Public, read-only render of one posted status update (#4805). Standalone, outside
 * the app shell: no sign-in, no workspace chrome, no link into the workspace. Its only
 * request is the anonymous share read; every value it prints comes from that frozen
 * projection, never the live plan. Theme tokens (`p1-*`) follow the viewer's light or
 * dark preference, and the phone layout truncates the narrative.
 */
export function PublicStatusUpdateSharePage() {
  const { token = '' } = useParams<{ token: string }>();
  const [data, setData] = useState<PublicStatusUpdate | null>(null);
  const [error, setError] = useState<StatusUpdateShareErrorKind | null>(null);
  useNoReferrer();

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    fetchPublicStatusUpdate(token)
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(classifyStatusUpdateShareError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  useEffect(() => {
    if (data) document.title = `${data.project.name} · Status update ${data.seq}`;
  }, [data]);

  if (error) return <StatePage {...ERROR_COPY[error]} />;
  if (!data) {
    return (
      <div
        className="min-h-screen bg-p1-surface-0 p-6"
        role="status"
        aria-label="Loading status update"
        data-testid="status-update-share-loading"
      >
        <div className="mx-auto h-48 max-w-3xl animate-pulse rounded-lg border border-p1-hairline bg-p1-surface-1" />
      </div>
    );
  }
  return <ShareBody data={data} />;
}
