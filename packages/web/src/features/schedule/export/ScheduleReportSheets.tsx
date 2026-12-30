/**
 * Layout B, the three-section report (issue 1439): cover + summary, the Gantt
 * with its activity table, and the critical-path register. Rendered BY
 * `SchedulePrintLayout` from the same print model and the same timeline block as
 * Layout A — this file only arranges them onto page-sized sheets, each with a
 * running header and a "Page X of N" footer.
 */
import { forwardRef, type ReactNode } from 'react';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { roleBgClass } from './schedulePrintTheme';
import { planSheetColumns } from './scheduleSheetPlan';
import {
  HEADER_H,
  REPORT_PAGE_H_PX,
  ROW_H,
  pageSlices,
  registerSlices,
  reportRowsPerPage,
} from './scheduleReportPlan';
import type { SchedulePrintData, SchedulePrintKpi } from './schedulePrintData';
import type { ReportFacts } from './reportFacts';
import type { SchedulePaper } from './exportSchedulePdf';

/** Width of the activity table beside the Gantt. */
export const REPORT_TABLE_PX = 420;
const CHAIN_STRIP_MAX = 12;

const DASH = '—';
const date = (iso: string | null | undefined) => (iso ? fmtUtcShort(iso) : DASH);
const floatLabel = (days: number | null) => (days === null ? DASH : `${days}d`);

/** The 5 cover cells. Program exports carry their own (no progress or SPI served). */
function coverKpis(data: SchedulePrintData, facts: ReportFacts | null): SchedulePrintKpi[] {
  if (data.program) return data.program.kpiCells;
  const slip = facts?.slipDays;
  const risks = facts?.openRiskCount;
  return [
    {
      label: 'Schedule health',
      value: facts?.spi == null ? DASH : `SPI ${facts.spi.toFixed(2)}`,
      sub: slip == null ? null : `${slip > 0 ? '+' : ''}${slip}d P80 vs CPM`,
    },
    data.kpis.criticalPath,
    {
      label: 'Overall progress',
      value: data.kpis.progress.value,
      sub: `${data.kpis.progress.sub ?? ''} · planned ${DASH}`,
    },
    {
      label: 'Forecast finish',
      value: facts?.p80 ? `P80 ${fmtUtcShort(facts.p80)}` : DASH,
      sub: facts?.p50 ? `P50 ${fmtUtcShort(facts.p50)}` : null,
    },
    {
      label: 'Open risks',
      value: risks == null ? DASH : `${risks}`,
      sub: 'critical / high',
    },
  ];
}

/** Calendar weeks the critical chain covers, or null when it has no dates. */
function chainWeeks(data: SchedulePrintData): string | null {
  const starts = data.cpChain.flatMap((t) => (t.start ? [Date.parse(t.start)] : []));
  const finishes = data.cpChain.flatMap((t) => (t.finish ? [Date.parse(t.finish)] : []));
  if (starts.length === 0 || finishes.length === 0) return null;
  const days = (Math.max(...finishes) - Math.min(...starts)) / 86_400_000 + 1;
  return `${(days / 7).toFixed(1)} weeks`;
}

interface ScheduleReportSheetsProps {
  data: SchedulePrintData;
  paper: SchedulePaper;
  width: number;
  dataDate?: string;
  includeOwnerColumn: boolean;
  facts: ReportFacts | null;
  /** Layout A's timeline block (scale header over rows); null with no dated rows. */
  chart: ReactNode;
  chartContentPx: number;
  weekPx: number;
  watermark: ReactNode;
}

interface Section {
  key: string;
  body: ReactNode;
}

export const ScheduleReportSheets = forwardRef<HTMLDivElement, ScheduleReportSheetsProps>(
  function ScheduleReportSheets(
    {
      data,
      paper,
      width,
      dataDate,
      includeOwnerColumn,
      facts,
      chart,
      chartContentPx,
      weekPx,
      watermark,
    },
    ref,
  ) {
    const { rows, cpChain, masthead, footer, unscheduled, kpis } = data;
    const subtitle = data.program ? 'Program Master Schedule' : 'Master Schedule';
    const dataDateLabel = dataDate ? fmtUtcShort(dataDate) : masthead.exportDateLabel;
    const riskIds = new Set(facts?.riskTaskIds ?? []);
    const perPage = reportRowsPerPage(paper);
    const criticalCount = cpChain.length;
    const { activities: activityCount, milestones: milestoneCount } = data.totals;

    const chips = [
      `${criticalCount} critical ${criticalCount === 1 ? 'activity' : 'activities'}`,
      ...(facts?.openRiskCount == null ? [] : [`${facts.openRiskCount} critical/high risks`]),
      `${activityCount} ${activityCount === 1 ? 'activity' : 'activities'}`,
      `${milestoneCount} ${milestoneCount === 1 ? 'milestone' : 'milestones'}`,
    ];
    const projectFacts: [string, string][] = [
      ...(masthead.projectKey ? [['Project №', masthead.projectKey] as [string, string]] : []),
      ...(data.program ? [] : [['Start', date(facts?.projectStart)] as [string, string]]),
      ['Schedule window', kpis.window.value],
      ['Method', 'CPM · finish-to-start'],
    ];

    const cover: Section = {
      key: 'cover',
      body: (
        <div data-print-section="cover">
          <h1 data-print-text="masthead" className="text-3xl font-semibold leading-tight">
            {masthead.projectName}
          </h1>
          <p data-print-text="masthead" className="text-sm text-neutral-text-secondary">
            {subtitle} · Data date {dataDateLabel}
          </p>
          <dl className="mt-6 grid max-w-xl grid-cols-[10rem_1fr] gap-y-1 rounded-card border border-neutral-border p-4 text-sm">
            {projectFacts.map(([term, value]) => (
              <div key={term} data-print-text="facts" className="contents">
                <dt className="text-neutral-text-secondary">{term}</dt>
                <dd className="font-medium">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-6 grid grid-cols-5 gap-2">
            {coverKpis(data, facts).map((kpi) => (
              <div
                key={kpi.label}
                data-print-text="kpi"
                className="rounded-card border border-neutral-border px-2 py-2"
              >
                <div className="text-xs uppercase tracking-wide text-neutral-text-secondary">
                  {kpi.label}
                </div>
                <div className="text-base font-semibold">{kpi.value}</div>
                {kpi.sub && <div className="text-xs text-neutral-text-secondary">{kpi.sub}</div>}
              </div>
            ))}
          </div>
          <ul className="mt-4 flex flex-wrap gap-2">
            {chips.map((chip) => (
              <li
                key={chip}
                data-print-text="chips"
                className="rounded-chip border border-neutral-border px-2 py-0.5 text-xs"
              >
                {chip}
              </li>
            ))}
          </ul>
        </div>
      ),
    };

    // A long timeline is split on week boundaries, the table repeating beside each
    // band (issue 1440), rather than squeezed or clipped.
    const chartViewportW = width - 48 - REPORT_TABLE_PX;
    const columns = planSheetColumns({
      imageWidthPx: chartContentPx,
      chartLeftPx: 0,
      pageWidthPx: chartViewportW,
      weekPx,
    }).columns;
    const bands = columns.length > 0 ? columns : [{ index: 0, chartSx: 0, sliceW: chartViewportW }];

    const nameCols = includeOwnerColumn
      ? 'grid-cols-[2rem_1fr_3.5rem_2.5rem_2.5rem]'
      : 'grid-cols-[2rem_1fr_3.5rem_2.5rem]';
    const ganttSections: Section[] = pageSlices(rows.length, perPage).flatMap(([from, to]) =>
      bands.map((band) => ({
        key: `gantt-${from}-${band.index}`,
        body:
          rows.length === 0 ? (
            <div data-print-section="gantt" className="py-10 text-center text-sm">
              No activities to plot
            </div>
          ) : (
            <div data-print-section="gantt" className="flex border border-neutral-border">
              <div
                style={{ width: REPORT_TABLE_PX }}
                className="flex-shrink-0 border-r border-neutral-border"
              >
                <div
                  style={{ height: HEADER_H }}
                  className={`grid ${nameCols} items-end gap-1 border-b border-neutral-border px-2 pb-1 text-xs font-semibold uppercase text-neutral-text-secondary`}
                >
                  <span>#</span>
                  <span>Activity</span>
                  <span>Finish</span>
                  <span>Float</span>
                  {includeOwnerColumn && <span>Owner</span>}
                </div>
                {rows.slice(from, to).map((row, i) => (
                  <div
                    key={row.id}
                    data-print-text="row"
                    style={{ height: ROW_H }}
                    className={`grid ${nameCols} items-center gap-1 px-2 text-xs ${
                      row.isCritical
                        ? 'border-l-2 border-semantic-critical bg-semantic-critical/10'
                        : ''
                    } ${row.kind === 'phase' ? 'font-semibold' : ''}`}
                  >
                    <span className="tppm-mono text-neutral-text-secondary">{from + i + 1}</span>
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="tppm-mono flex-shrink-0 text-neutral-text-secondary">
                        {row.wbsCode}
                      </span>
                      <span
                        className="min-w-0 truncate"
                        style={{ paddingLeft: (row.indentLevel - 1) * 8 }}
                      >
                        {row.name}
                      </span>
                      {row.isCritical && (
                        <span className="flex-shrink-0 rounded-chip border border-semantic-critical px-1 text-semantic-critical">
                          CP
                        </span>
                      )}
                      {riskIds.has(row.id) && (
                        <span className="flex-shrink-0 rounded-chip border border-semantic-at-risk px-1">
                          RISK
                        </span>
                      )}
                    </span>
                    <span className="tppm-mono">{date(row.finish)}</span>
                    <span className="tppm-mono">{floatLabel(row.totalFloat)}</span>
                    {includeOwnerColumn && <span>{row.ownerInitials ?? DASH}</span>}
                  </div>
                ))}
              </div>
              <div style={{ width: chartViewportW }} className="flex-shrink-0">
                <div style={{ height: HEADER_H }} className="relative overflow-hidden">
                  <div style={{ left: -band.chartSx }} className="absolute top-0">
                    {chart}
                  </div>
                </div>
                <div style={{ height: (to - from) * ROW_H }} className="relative overflow-hidden">
                  <div
                    style={{ left: -band.chartSx, top: -(HEADER_H + from * ROW_H) }}
                    className="absolute"
                  >
                    {chart}
                  </div>
                </div>
              </div>
            </div>
          ),
      })),
    );

    const unscheduledRows = unscheduled.groups.flatMap((g) =>
      g.tasks.map((t) => ({ ...t, group: g.sprintName ?? 'No sprint' })),
    );
    const unscheduledSections: Section[] =
      unscheduledRows.length === 0
        ? []
        : pageSlices(unscheduledRows.length, perPage).map(([from, to]) => ({
            key: `unscheduled-${from}`,
            body: (
              <div data-print-section="unscheduled">
                <h2 data-print-text="unscheduled" className="mb-2 text-sm font-semibold">
                  Unscheduled — Planned Work (planned, not a committed date)
                </h2>
                {unscheduledRows.slice(from, to).map((t) => (
                  <div
                    key={t.id}
                    data-print-text="unscheduled"
                    style={{ height: ROW_H }}
                    className="truncate text-xs"
                  >
                    {t.wbsCode} {t.name} · {t.group}
                  </div>
                ))}
              </div>
            ),
          }));

    const registerCols = includeOwnerColumn
      ? 'grid-cols-[4rem_1fr_4.5rem_4.5rem_3rem_7rem_10rem]'
      : 'grid-cols-[4rem_1fr_4.5rem_4.5rem_3rem_10rem]';
    const slices = registerSlices(cpChain.length, paper);
    const registerSections: Section[] = slices.map(([from, to], page) => ({
      key: `register-${from}-${page}`,
      body: (
        <div data-print-section="register">
          <h2 data-print-text="cp" className="mb-2 text-sm font-semibold">
            Critical-path activity register{page > 0 ? ' (continued)' : ''}
          </h2>
          {page === 0 && cpChain.length > 0 && (
            <div data-print-text="cp" className="mb-3 flex flex-wrap items-center gap-1 text-xs">
              <span className="mr-1 font-semibold uppercase">Driving chain</span>
              {cpChain.slice(0, CHAIN_STRIP_MAX).map((t, i) => (
                <span key={t.id} className="inline-flex items-center gap-1">
                  {i > 0 && <span aria-hidden="true">→</span>}
                  <span className="max-w-[10rem] truncate rounded-chip border border-semantic-critical px-1">
                    {t.wbsCode} {t.name}
                  </span>
                </span>
              ))}
              {cpChain.length > CHAIN_STRIP_MAX && (
                <span>+{cpChain.length - CHAIN_STRIP_MAX} more in the register</span>
              )}
            </div>
          )}
          {cpChain.length === 0 ? (
            <p data-print-text="cp" className="text-sm">
              No critical-path activities
            </p>
          ) : (
            <>
              <div
                style={{ height: HEADER_H }}
                className={`grid ${registerCols} items-end gap-2 border-b border-neutral-border pb-1 text-xs font-semibold uppercase text-neutral-text-secondary`}
              >
                <span>WBS</span>
                <span>Critical activity</span>
                <span>Early start</span>
                <span>Early finish</span>
                <span>Float</span>
                {includeOwnerColumn && <span>Owner</span>}
                <span>Critical predecessor</span>
              </div>
              {cpChain.slice(from, to).map((t) => (
                <div
                  key={t.id}
                  data-print-text="cp"
                  data-print-register-row
                  style={{ height: ROW_H }}
                  className={`grid ${registerCols} items-center gap-2 border-b border-neutral-border text-xs`}
                >
                  <span className="tppm-mono">{t.wbsCode || DASH}</span>
                  <span className="truncate">{t.name}</span>
                  <span className="tppm-mono">{date(t.start)}</span>
                  <span className="tppm-mono">{date(t.finish)}</span>
                  <span className="tppm-mono">{floatLabel(t.totalFloat)}</span>
                  {includeOwnerColumn && <span className="truncate">{t.owner ?? DASH}</span>}
                  <span className="truncate">{t.criticalPredecessors.join(', ') || DASH}</span>
                </div>
              ))}
            </>
          )}
          {page === slices.length - 1 && (
            <div className="mt-3 grid grid-cols-3 gap-2">
              {[
                ['Total float on chain', cpChain.length ? (kpis.criticalPath.sub ?? DASH) : DASH],
                ['Critical chain span (calendar)', chainWeeks(data) ?? DASH],
                ['Top schedule-risk driver', facts?.topDriverName ?? DASH],
              ].map(([label, value]) => (
                <div
                  key={label}
                  data-print-text="cp"
                  className="rounded-card border border-neutral-border px-2 py-2"
                >
                  <div className="text-xs uppercase text-neutral-text-secondary">{label}</div>
                  <div className="truncate text-sm font-semibold">{value}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      ),
    }));

    const sections = [cover, ...ganttSections, ...unscheduledSections, ...registerSections];

    return (
      <div ref={ref} style={{ width }} data-print-report-pages={sections.length}>
        {sections.map((section, i) => (
          <div
            key={section.key}
            data-print-report-page={i + 1}
            style={{ width, height: REPORT_PAGE_H_PX[paper] }}
            className={`theme-light ${roleBgClass('sheetSurface')} flex flex-col overflow-hidden p-6 font-sans text-neutral-text-primary`}
          >
            <div
              data-print-text="running-header"
              className="mb-3 flex justify-between gap-4 border-b border-neutral-border pb-1 text-xs text-neutral-text-secondary"
            >
              <span className="truncate">
                {masthead.projectName} · {subtitle}
              </span>
              <span className="flex-shrink-0">Data date {dataDateLabel}</span>
            </div>
            <div className="min-h-0 flex-1">{section.body}</div>
            <div className="border-t border-neutral-border pt-1 text-xs text-neutral-text-secondary">
              <div data-print-text="running-footer" className="flex justify-between gap-4">
                <span>Generated {footer.generatedAtLabel}</span>
                <span>
                  {data.program
                    ? 'Red frame = critical · Diamond = milestone · Vertical line = today'
                    : 'Red frame = critical · Hatch = behind · Green = progress · Red flag = overdue · Diamond = milestone · Vertical line = data date'}
                </span>
                <span>
                  Page {i + 1} of {sections.length}
                </span>
              </div>
              {watermark && <div>{watermark}</div>}
            </div>
          </div>
        ))}
      </div>
    );
  },
);
