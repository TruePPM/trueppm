import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import type { BaselineComparison, BaselineComparisonRow, ComparedBaseline } from '@/api/types';
import { EmptyState } from '@/components/EmptyState';
import { DataTable, type DataTableColumn } from '@/components/page2/DataTable';
import { NotComputable } from '@/components/page2/NotComputable';
import { PageFrame } from '@/components/page2/PageFrame';
import { PageTitle } from '@/components/page2/PageTitle';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useBaselineComparison } from '@/hooks/useBaselineComparison';
import { DRAWN_BASELINE_PARAM, useBaselines, type ApiBaseline } from '@/hooks/useBaselines';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { useProjectId } from '@/hooks/useProjectId';
import { showBaselineBarsPref } from '@/hooks/useScheduleChartPrefs';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { fmtUtcShort } from '@/lib/formatUtcDate';

const LINK =
  'rounded-control text-sm font-medium text-brand-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

/** A signed working-day move as a sign and a word, never color alone (ADR-1756 U1). */
export function formatMove(delta: number | null): string {
  if (delta === null) return '—';
  if (delta > 0) return `+${delta}d later`;
  if (delta < 0) return `−${-delta}d earlier`;
  return '0d';
}

const day = (iso: string | null) => (iso ? fmtUtcShort(iso) : '—');

/**
 * The pair to compare: the requested ids when they name two different baselines
 * of this project, otherwise the two newest with the older one as `from`.
 * Null with fewer than two baselines. The list arrives oldest first.
 */
export function resolvePair(
  baselines: readonly ApiBaseline[],
  from: string | null,
  to: string | null,
): [ApiBaseline, ApiBaseline] | null {
  if (baselines.length < 2) return null;
  const a = baselines.find((b) => b.id === from);
  const b = baselines.find((x) => x.id === to);
  if (a && b && a.id !== b.id) return [a, b];
  return [baselines[baselines.length - 2], baselines[baselines.length - 1]];
}

/** Project › Compare baselines (`/projects/:projectId/baselines/compare`, ADR-1756 U1). */
export function BaselineComparisonPage() {
  const projectId = useProjectId();
  const phone = useBreakpoint() === 'sm';
  const [params, setParams] = usePageSearchParams();
  const list = useBaselines(projectId);
  const [includeUnmoved, setIncludeUnmoved] = useState(false);
  const [deletedNotice, setDeletedNotice] = useState(false);

  const fromParam = params.get('from');
  const toParam = params.get('to');
  const pair = list.data ? resolvePair(list.data, fromParam, toParam) : null;
  const fromId = pair?.[0].id ?? null;
  const toId = pair?.[1].id ?? null;

  // A new choice by the reader retires the "was deleted" notice.
  function pick(from: string, to: string) {
    setDeletedNotice(false);
    choose(from, to);
  }

  // Both ids are written in one updater (web rule 310).
  function choose(from: string, to: string, replace = false) {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('from', from);
        next.set('to', to);
        return next;
      },
      { replace },
    );
  }

  useEffect(() => {
    if (fromId && toId && (fromId !== fromParam || toId !== toParam)) choose(fromId, toId, true);
    // `choose` closes over the stable setter only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromId, toId, fromParam, toParam]);

  const comparison = useBaselineComparison(projectId, fromId, toId, includeUnmoved ? 0 : 1);
  const status = (comparison.error as { response?: { status?: number } } | null)?.response?.status;
  const refetchList = list.refetch;
  useEffect(() => {
    // Deleted meanwhile: refetching the list drops it, and the pair falls back.
    if (status !== 404) return;
    setDeletedNotice(true);
    void refetchList();
  }, [status, comparison.errorUpdatedAt, refetchList]);

  const first = comparison.data?.pages[0];
  const rows = comparison.data?.pages.flatMap((p) => p.results) ?? [];
  const failed = (list.isError && !list.data) || (comparison.isError && !first);

  return (
    <PageFrame width="contained" header={<PageTitle>Compare baselines</PageTitle>}>
      <div className="flex flex-col gap-4">
        {/* Mounted while empty, so the message is announced when it arrives. */}
        <p
          role="status"
          className={deletedNotice ? 'text-sm text-neutral-text-secondary' : 'sr-only'}
        >
          {deletedNotice
            ? 'A baseline in this comparison was deleted. Showing the two newest.'
            : ''}
        </p>
        {pair && list.data && (
          <div className="flex flex-col gap-2 md:flex-row md:items-end">
            <BaselinePicker
              label="From"
              value={pair[0].id}
              other={pair[1].id}
              baselines={list.data}
              onChange={(id) => pick(id, pair[1].id)}
            />
            <BaselinePicker
              label="To"
              value={pair[1].id}
              other={pair[0].id}
              baselines={list.data}
              onChange={(id) => pick(pair[0].id, id)}
            />
            <button
              type="button"
              onClick={() => pick(pair[1].id, pair[0].id)}
              className="h-11 rounded-control border border-neutral-border px-3 text-sm text-neutral-text-primary hover:bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 md:h-9"
            >
              Swap
            </button>
          </div>
        )}

        {failed ? (
          <QueryErrorState
            variant="inline"
            message="Couldn't load the comparison."
            error={list.error ?? comparison.error}
            onRetry={() => {
              void list.refetch();
              if (fromId && toId) void comparison.refetch();
            }}
          />
        ) : list.data && !pair ? (
          <EmptyState
            variant="page"
            title="Capture a second baseline to compare."
            description="A comparison needs two snapshots of the plan."
            actions={[
              <Link
                key="schedule"
                to={`/projects/${projectId}/schedule`}
                className={`inline-flex min-h-11 items-center ${LINK}`}
              >
                Open the Schedule
              </Link>,
            ]}
          />
        ) : !first || !projectId ? (
          <div role="status" aria-label="Loading comparison…" className="flex flex-col gap-1">
            {[0, 1, 2, 3, 4].map((i) => (
              <div
                key={i}
                aria-hidden="true"
                className="h-11 rounded bg-neutral-surface-sunken motion-safe:animate-pulse md:h-9"
              />
            ))}
          </div>
        ) : (
          <>
            <SummaryTiles data={first} projectId={projectId} />
            <CalendarNotes data={first} />
            <label className="flex min-h-11 items-center gap-2 text-sm text-neutral-text-primary md:min-h-0">
              <input
                type="checkbox"
                checked={includeUnmoved}
                onChange={(e) => setIncludeUnmoved(e.target.checked)}
              />
              Include tasks that did not move
            </label>
            <div aria-busy={comparison.isPlaceholderData}>
              {rows.length === 0 ? (
                <p className="text-sm text-neutral-text-secondary">
                  {includeUnmoved
                    ? 'Neither baseline holds a task.'
                    : 'No task moved between these baselines.'}
                </p>
              ) : phone ? (
                <ComparisonList rows={rows} data={first} />
              ) : (
                <DataTable
                  caption="Tasks compared"
                  columns={columns(first.from_baseline, first.to_baseline)}
                  rows={rows}
                  rowKey={(r) => r.task_id}
                />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-4">
              {comparison.isFetchNextPageError && (
                <p role="alert" className="text-sm text-neutral-text-primary">
                  Couldn&apos;t load more.{' '}
                  <button
                    type="button"
                    className={`inline-flex min-h-11 items-center ${LINK}`}
                    onClick={() => void comparison.fetchNextPage()}
                  >
                    Retry
                  </button>
                </p>
              )}
              {comparison.hasNextPage && !comparison.isFetchNextPageError && (
                <button
                  type="button"
                  disabled={comparison.isFetchingNextPage || comparison.isPlaceholderData}
                  onClick={() => void comparison.fetchNextPage()}
                  className="h-11 rounded-control border border-neutral-border px-3 text-sm text-neutral-text-primary hover:bg-neutral-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 md:h-9"
                >
                  {comparison.isFetchingNextPage ? 'Loading…' : 'Show 50 more'}
                </button>
              )}
              {/* A phone draws no ghost bars, so there is nothing to link to. */}
              {!phone && (
                <Link
                  className={`inline-flex min-h-11 items-center ${LINK}`}
                  // Named even when active, so the Schedule draws this one.
                  to={`/projects/${projectId}/schedule?${DRAWN_BASELINE_PARAM}=${first.from_baseline.id}`}
                  // Following the link is a choice to see it, even a second time.
                  onClick={showBaselineBarsPref}
                >
                  Show {first.from_baseline.name} on the Gantt
                </Link>
              )}
            </div>
          </>
        )}
      </div>
    </PageFrame>
  );
}

function BaselinePicker({
  label,
  value,
  other,
  baselines,
  onChange,
}: {
  label: string;
  value: string;
  other: string;
  baselines: readonly ApiBaseline[];
  onChange: (id: string) => void;
}) {
  const { formatInstantDate } = useUserDateFormat();
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs text-neutral-text-secondary md:flex-1">
      {/* Linked by id, not wrapped: a wrapping label folds every option into the name. */}
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-11 w-full min-w-0 rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary md:h-9"
      >
        {baselines.map((b) => (
          <option key={b.id} value={b.id} disabled={b.id === other}>
            {b.name} · {formatInstantDate(b.created_at, 'medium')}
            {b.is_active ? ' · active' : ''}
          </option>
        ))}
      </select>
    </div>
  );
}

function Tile({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="min-w-0 rounded-card border border-neutral-border bg-neutral-surface p-3">
      <dt className="text-xs text-neutral-text-secondary">{label}</dt>
      <dd className="m-0 break-words text-sm font-semibold tabular-nums text-neutral-text-primary">
        {value}
      </dd>
      {detail && <dd className="m-0 text-xs text-neutral-text-secondary">{detail}</dd>}
    </div>
  );
}

function SummaryTiles({ data, projectId }: { data: BaselineComparison; projectId: string }) {
  const { summary, from_baseline, to_baseline } = data;
  const finish = summary.project_finish;
  const undated = [from_baseline, to_baseline].find((b) => !b.has_cpm_dates);
  const slip = summary.finish_slip_working_days_total;
  return (
    <div className="flex flex-col gap-3">
      <dl aria-label="Comparison summary" className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile label="Tasks moved" value={`${summary.tasks_moved} of ${summary.tasks_compared}`} />
        <Tile label="Total finish slip" value={`${slip} working ${slip === 1 ? 'day' : 'days'}`} />
        {!undated && (
          <Tile
            label="Project finish"
            value={`${day(finish.from_finish)} → ${day(finish.to_finish)}`}
            detail={
              finish.delta_working_days === null
                ? undefined
                : `${formatMove(finish.delta_working_days)} (working days)`
            }
          />
        )}
        <Tile label="Added / removed" value={`${data.only_in_to} / ${data.only_in_from}`} />
      </dl>
      {/* Outside the list: a <dl> holds only term and description pairs. */}
      {undated && (
        <NotComputable
          label="Project finish"
          missing={`${undated.name} was captured before dates were computed`}
          fix={
            <Link to={`/projects/${projectId}/schedule`} className={LINK}>
              Open the Schedule
            </Link>
          }
        />
      )}
    </div>
  );
}

function CalendarNotes({ data }: { data: BaselineComparison }) {
  const names = data.calendar.calendars.map((c) => c.name).join(' + ') || 'Monday to Friday';
  return (
    <div className="flex flex-col gap-1 text-xs text-neutral-text-secondary">
      <p>
        Working days on: {names}. + is later in {data.to_baseline.name}.
      </p>
      {[data.from_baseline, data.to_baseline]
        .filter((b) => b.calendar_matches_capture === false)
        .map((b) => (
          <p key={b.id}>
            The working calendar changed after {b.name} was captured, so these counts use
            today&apos;s calendar.
          </p>
        ))}
    </div>
  );
}

/** A one-sided row says which baseline it is missing from, in place of that side's date. */
function sideDate(
  row: BaselineComparisonRow,
  side: 'from' | 'to',
  iso: string | null,
  name: string,
) {
  const missing = row.presence === (side === 'from' ? 'only_in_to' : 'only_in_from');
  return missing ? `not in ${name}` : day(iso);
}

function columns(
  from: ComparedBaseline,
  to: ComparedBaseline,
): DataTableColumn<BaselineComparisonRow>[] {
  return [
    {
      key: 'task',
      header: 'Task',
      width: '14rem',
      cell: (r) => (
        <>
          {r.task_qualified_id && (
            <span className="tppm-mono mr-2 text-xs text-neutral-text-secondary">
              {r.task_qualified_id}
            </span>
          )}
          {r.task_name}
          {r.is_summary && <span className="sr-only"> (summary task)</span>}
        </>
      ),
    },
    {
      key: 'from_start',
      header: 'Start: from',
      numeric: true,
      cell: (r) => sideDate(r, 'from', r.from_start, from.name),
    },
    {
      key: 'to_start',
      header: 'Start: to',
      numeric: true,
      cell: (r) => sideDate(r, 'to', r.to_start, to.name),
    },
    {
      key: 'start_move',
      header: 'Start move',
      numeric: true,
      cell: (r) => formatMove(r.start_delta_working_days),
    },
    {
      key: 'from_finish',
      header: 'Finish: from',
      numeric: true,
      cell: (r) => sideDate(r, 'from', r.from_finish, from.name),
    },
    {
      key: 'to_finish',
      header: 'Finish: to',
      numeric: true,
      cell: (r) => sideDate(r, 'to', r.to_finish, to.name),
    },
    {
      key: 'finish_move',
      header: 'Finish move',
      numeric: true,
      cell: (r) => formatMove(r.finish_delta_working_days),
    },
  ];
}

function ComparisonList({
  rows,
  data,
}: {
  rows: readonly BaselineComparisonRow[];
  data: BaselineComparison;
}) {
  return (
    <ul aria-label="Tasks compared" className="flex flex-col">
      {rows.map((r) => (
        <li key={r.task_id} className="border-b border-neutral-border py-3 last:border-b-0">
          <p className="break-words text-sm font-medium text-neutral-text-primary">{r.task_name}</p>
          {r.task_qualified_id && (
            <p className="tppm-mono text-xs text-neutral-text-secondary">{r.task_qualified_id}</p>
          )}
          {!!r.start_delta_working_days && (
            <p className="text-xs tabular-nums text-neutral-text-secondary">
              Start {sideDate(r, 'from', r.from_start, data.from_baseline.name)} →{' '}
              {sideDate(r, 'to', r.to_start, data.to_baseline.name)} ·{' '}
              {formatMove(r.start_delta_working_days)}
            </p>
          )}
          <p className="text-xs tabular-nums text-neutral-text-secondary">
            Finish {sideDate(r, 'from', r.from_finish, data.from_baseline.name)} →{' '}
            {sideDate(r, 'to', r.to_finish, data.to_baseline.name)}
          </p>
          <p className="text-xs tabular-nums text-neutral-text-primary">
            {formatMove(r.finish_delta_working_days)}
          </p>
        </li>
      ))}
    </ul>
  );
}
