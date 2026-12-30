/**
 * Program schedule → the shared print model (issue 1292). Projects the payload of
 * `GET /programs/{id}/schedule/` through the same transform the live view uses,
 * so the ADR-0120 D5 redaction boundary holds by construction: a limited-view
 * row only ever carries the title and dates the server sent.
 *
 * The payload serves no progress, status, assignee or forecast, so the program
 * sheet prints none of them — a "0%" or "overdue" here would be invented.
 */
import { fmtUtcLong } from '@/lib/formatUtcDate';
import {
  buildSchedulePrintData,
  scheduleContentSha,
  type SchedulePrintData,
  type SchedulePrintKpi,
} from '@/features/schedule/export/schedulePrintData';
import type { ProgramSchedule } from '../hooks/useProgramSchedule';
import { isLaneId, transformProgramSchedule } from './transformProgramSchedule';

export interface BuildProgramPrintArgs {
  schedule: ProgramSchedule;
  programName: string;
  userName: string | null;
  workspaceUrl: string | null;
  generatedAtIso: string;
  /** Off ⇒ chart only critical rows; project lane headings always stay. */
  includeNonCritical: boolean;
}

export function buildProgramPrintData(args: BuildProgramPrintArgs): SchedulePrintData {
  const { schedule } = args;
  const { tasks, links } = transformProgramSchedule(schedule);
  const base = buildSchedulePrintData({
    projectName: args.programName,
    methodSubtitle: 'Program schedule · cross-project critical path',
    tasks,
    links,
    forecast: null,
    userName: args.userName,
    workspaceUrl: args.workspaceUrl,
    generatedAtLabel: fmtUtcLong(args.generatedAtIso),
  });

  // Server float; a limited-view card carries none.
  const floats = new Map(
    schedule.tasks.map((t) => [t.id, t.is_external ? null : t.total_float_days]),
  );
  const rows = base.rows
    .filter((r) => args.includeNonCritical || r.isCritical || isLaneId(r.id))
    .map((r) => ({
      ...r,
      progressUnknown: true,
      indentLevel: isLaneId(r.id) ? 1 : 2,
      totalFloat: floats.get(r.id) ?? null,
    }));
  const shown = new Set(rows.map((r) => r.id));
  const shownLinks = base.links.filter((l) => shown.has(l.fromId) && shown.has(l.toId));
  const cpChain = base.cpChain.map((t) => ({ ...t, totalFloat: floats.get(t.id) ?? null }));

  const chainFloats = cpChain.flatMap((t) => (t.totalFloat === null ? [] : [t.totalFloat]));
  const crossLinks = schedule.cross_project_edge_count;
  const kpiCells: SchedulePrintKpi[] = [
    base.kpis.window,
    {
      label: 'Critical path',
      value: base.kpis.criticalPath.value,
      sub: chainFloats.length ? `${Math.min(...chainFloats)}d float` : null,
    },
    { label: 'Projects', value: `${schedule.projects.length}`, sub: null },
    { label: 'Cross-project links', value: `${crossLinks}`, sub: null },
    {
      label: 'Milestones',
      value: `${base.rows.filter((r) => r.isMilestone).length}`,
      sub: null,
    },
  ];

  return {
    ...base,
    rows,
    links: shownLinks,
    cpChain,
    kpis: { ...base.kpis, criticalPath: kpiCells[1] },
    program: { kpiCells },
    footer: { ...base.footer, contentSha: scheduleContentSha(rows, shownLinks, base.kpis) },
  };
}
