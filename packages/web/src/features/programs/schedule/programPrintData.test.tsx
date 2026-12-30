import { render } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { SchedulePrintLayout } from '@/features/schedule/export/SchedulePrintLayout';
import type { ProgramSchedule } from '../hooks/useProgramSchedule';
import { buildProgramPrintData } from './programPrintData';

const schedule = {
  program_id: 'pg',
  start_date: '2026-03-02',
  finish_date: '2026-03-20',
  projects: [
    { id: 'a', name: 'Alpha', accessible: true, duration: 10 },
    { id: 'b', name: 'Bravo', accessible: false, duration: 5 },
  ],
  tasks: [
    {
      id: 't1',
      name: 'Pour slab',
      hex_id: '1',
      project_id: 'a',
      is_milestone: false,
      is_external: false,
      wbs_path: '1',
      early_start: '2026-03-02',
      early_finish: '2026-03-13',
      late_start: null,
      late_finish: null,
      total_float_days: 0,
      is_critical: true,
      duration: 10,
    },
    {
      id: 't2',
      title: 'Vendor handoff',
      hex_id: '2',
      project_id: 'b',
      project_name: 'Bravo',
      is_milestone: false,
      is_external: true,
      early_start: '2026-03-16',
      early_finish: '2026-03-20',
      is_critical: false,
      // Never part of the D5 card: if it ever arrived, the sheet must ignore it.
      description: 'SECRET-DESCRIPTION',
      assignee: 'Secret Person',
      status: 'IN_PROGRESS',
      total_float_days: 7,
      percent_complete: 55,
    },
  ],
  links: [
    {
      predecessor_id: 't1',
      successor_id: 't2',
      dep_type: 'FS',
      lag_days: 0,
      is_cross_project: true,
    },
  ],
  critical_path: ['t1'],
  cross_project_edge_count: 1,
} as unknown as ProgramSchedule;

const build = (includeNonCritical = true) =>
  buildProgramPrintData({
    schedule,
    programName: 'Harbor Program',
    userName: null,
    workspaceUrl: null,
    generatedAtIso: '2026-04-01T00:00:00Z',
    includeNonCritical,
  });

describe('program print projection (issue 1292)', () => {
  it('prints project lanes, the cross-project link and server float', () => {
    const data = build();
    expect(data.rows.map((r) => r.name)).toEqual(['Alpha', 'Pour slab', 'Bravo', 'Vendor handoff']);
    expect(data.links).toHaveLength(1);
    expect(data.rows[1].totalFloat).toBe(0);
    expect(data.program?.kpiCells.map((k) => k.value)).toContain('2');
  });

  it('gives a limited-view bar its title and dates and nothing else', () => {
    const row = build().rows[3];
    expect(row).toMatchObject({
      name: 'Vendor handoff',
      start: '2026-03-16',
      finish: '2026-03-20',
      owner: null,
      totalFloat: null,
      pctComplete: 0,
    });
    for (const layout of ['gantt', 'report'] as const) {
      const { container } = render(
        <SchedulePrintLayout data={build()} dataDate="2026-04-01" layoutChoice={layout} />,
      );
      expect(container.textContent).toContain('Vendor handoff');
      expect(container.innerHTML).not.toMatch(/SECRET|Secret Person|IN_PROGRESS|55%|7d/);
      // No progress is served, so a past-dated bar is never called overdue.
      expect(container.innerHTML).not.toContain('overdue');
    }
  });

  it('marks a critical limited-view task critical, and still prints none of its values', () => {
    const critical = {
      ...schedule,
      tasks: schedule.tasks.map((t) => (t.id === 't2' ? { ...t, is_critical: true } : t)),
      critical_path: ['t1', 't2'],
    } as ProgramSchedule;
    const data = buildProgramPrintData({
      schedule: critical,
      programName: 'Harbor Program',
      userName: null,
      workspaceUrl: null,
      generatedAtIso: '2026-04-01T00:00:00Z',
      includeNonCritical: false,
    });
    expect(data.rows[3]).toMatchObject({ isCritical: true, totalFloat: null, owner: null });
    const { container } = render(<SchedulePrintLayout data={data} layoutChoice="report" />);
    const register = [...container.querySelectorAll('[data-print-register-row]')].map(
      (r) => r.textContent,
    );
    expect(register.join()).toContain('Vendor handoff');
    expect(container.textContent).toContain('CP');
    expect(container.innerHTML).not.toMatch(/SECRET|Secret Person|IN_PROGRESS|55%|7d/);
  });

  it('claims no data date, sprint, plan status or link type the payload lacks', () => {
    const undated = {
      ...schedule,
      tasks: [
        ...schedule.tasks,
        { ...schedule.tasks[0], id: 't3', name: 'Undated', early_start: null, early_finish: null },
      ],
    } as ProgramSchedule;
    const data = buildProgramPrintData({
      schedule: undated,
      programName: 'Harbor Program',
      userName: null,
      workspaceUrl: null,
      generatedAtIso: '2026-03-06T00:00:00Z',
      includeNonCritical: true,
    });
    expect(data.unscheduled.count).toBe(1);
    for (const layout of ['gantt', 'report'] as const) {
      const { container } = render(
        <SchedulePrintLayout data={data} dataDate="2026-03-06" layoutChoice={layout} />,
      );
      expect(container.textContent).toContain('No scheduled dates');
      expect(container.innerHTML).not.toMatch(
        /data date|Planned Work|committed date|CPM · finish-to-start/i,
      );
      expect(container.textContent).not.toContain('No sprint');
    }
  });

  it('keeps the project lanes when only the critical path is charted', () => {
    expect(build(false).rows.map((r) => r.name)).toEqual(['Alpha', 'Pour slab', 'Bravo']);
  });
});
