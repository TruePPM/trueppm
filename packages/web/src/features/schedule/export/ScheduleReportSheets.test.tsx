import { render } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import type { Task, TaskLink } from '@/types';
import { SchedulePrintLayout } from './SchedulePrintLayout';
import { buildSchedulePrintData } from './schedulePrintData';
import { toReportFacts } from './reportFacts';

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    wbs: id,
    name: `Task ${id}`,
    start: '2026-03-02',
    finish: '2026-03-13',
    duration: 10,
    progress: 0,
    parentId: null,
    isCritical: true,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'NOT_STARTED',
    assignees: [],
    notes: '',
    totalFloat: 0,
    plannedStart: '2026-03-02',
    ...over,
  };
}

const links: TaskLink[] = [
  { id: 'l', sourceId: '1', targetId: '2', type: 'FS', lag: 0, isCritical: true },
];

function renderReport(tasks: Task[]) {
  const data = buildSchedulePrintData({
    projectName: 'Harbor',
    tasks,
    links,
    userName: null,
    generatedAtLabel: 'now',
  });
  const facts = toReportFacts({
    overview: { spi: 0.96 },
    project: { start_date: '2026-03-02' },
    risks: [
      { status: 'OPEN', severity: 16, tasks: ['1'] },
      { status: 'CLOSED', severity: 25, tasks: ['2'] },
      { status: 'OPEN', severity: 4, tasks: ['2'] },
    ],
    forecast: null,
    tasks,
  });
  return render(
    <SchedulePrintLayout
      data={data}
      dataDate="2026-03-06"
      layoutChoice="report"
      reportFacts={facts}
    />,
  ).container;
}

const sections = (el: HTMLElement) =>
  [...el.querySelectorAll('[data-print-section]')].map((s) => s.getAttribute('data-print-section'));

describe('Layout B report', () => {
  it('prints cover, Gantt and register on three pages with running header and footer', () => {
    const el = renderReport([task('1'), task('2', { start: '2026-03-16', finish: '2026-03-20' })]);
    expect(sections(el)).toEqual(['cover', 'gantt', 'register']);
    const pages = [...el.querySelectorAll('[data-print-report-page]')];
    pages.forEach((page, i) => {
      expect(page.querySelector('[data-print-text="running-header"]')?.textContent).toContain(
        'Harbor · Master Schedule',
      );
      expect(page.textContent).toContain(`Page ${i + 1} of 3`);
    });
    expect(pages[0].textContent).toContain('SPI 0.96');
    expect(pages[0].textContent).toContain('1 critical/high risks');
    // Only the open critical/high risk earns the chip.
    expect(pages[1].textContent?.match(/RISK/g)).toHaveLength(1);
  });

  it('lists the register in start order with each critical predecessor', () => {
    const el = renderReport([task('2', { start: '2026-03-16', finish: '2026-03-20' }), task('1')]);
    const rows = [...el.querySelectorAll('[data-print-register-row]')].map((r) => r.textContent);
    expect(rows[0]).toContain('Task 1');
    expect(rows[1]).toContain('Task 2');
    expect(rows[1]?.endsWith('1')).toBe(true);
  });

  it('adds Gantt pages for a large schedule and numbers them all', () => {
    const el = renderReport(
      Array.from({ length: 60 }, (_, i) => task(String(i + 1), { isCritical: i < 2 })),
    );
    const total = el.querySelectorAll('[data-print-report-page]').length;
    expect(total).toBeGreaterThan(3);
    expect(el.textContent).toContain(`Page ${total} of ${total}`);
  });

  it('prints an em-dash, not zero, when the risk register could not be read', () => {
    expect(
      toReportFacts({ overview: null, project: null, risks: null, forecast: null, tasks: [] })
        .openRiskCount,
    ).toBeNull();
  });
});
