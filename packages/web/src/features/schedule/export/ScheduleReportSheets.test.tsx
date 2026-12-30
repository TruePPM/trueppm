import { render } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { apiClient } from '@/api/client';
import { collectPrintTextRuns } from '@/features/export/pdfTextLayer';
import type { Task, TaskLink } from '@/types';
import { SchedulePrintLayout } from './SchedulePrintLayout';
import { buildSchedulePrintData } from './schedulePrintData';
import { loadReportFacts, toReportFacts } from './reportFacts';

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

function renderReport(tasks: Task[], risksRead = true) {
  const data = buildSchedulePrintData({
    projectName: 'Harbor',
    tasks,
    links,
    userName: null,
    generatedAtLabel: 'now',
  });
  const facts = toReportFacts({
    overview: {
      spi: 0.96,
      high_risk_count: 4,
      critical_task_count: 2,
      total_tasks: tasks.length,
      complete_tasks: 0,
    },
    project: { start_date: '2026-03-02' },
    risks: risksRead
      ? [
          { status: 'OPEN', severity: 16, tasks: ['1'] },
          { status: 'CLOSED', severity: 25, tasks: ['2'] },
          { status: 'OPEN', severity: 4, tasks: ['2'] },
        ]
      : null,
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
    expect(pages[0].textContent).toContain('4 critical/high risks');
    expect(pages[0].textContent).toContain('2 critical activities');
    // The header prints the data date it was given.
    expect(pages[0].textContent).toContain('Data date Mar 6');
    expect(pages[0].textContent).not.toContain('finish-to-start');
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

  it('draws a chain arrow only between linked activities', () => {
    const later = { start: '2026-03-23', finish: '2026-03-27' };
    const el = renderReport([
      task('1'),
      task('2', { start: '2026-03-16', finish: '2026-03-20' }),
      task('3', later),
    ]);
    const register = el.querySelector('[data-print-section="register"]');
    // 1 -> 2 is linked; 2 and 3 are only adjacent in start order.
    expect(register?.textContent?.match(/→/g)).toHaveLength(1);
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
      toReportFacts({ overview: null, project: null, risks: null, forecast: null, tasks: [] }),
    ).toMatchObject({
      openRiskCount: null,
      criticalTaskCount: null,
      totalTasks: null,
      riskTaskIds: null,
    });
  });

  it("states progress from the server's counts alone", () => {
    const el = renderReport([task('1', { progress: 90 }), task('2')]);
    const cell = [...el.querySelectorAll('[data-print-text="kpi"]')].find((c) =>
      c.textContent?.startsWith('Overall progress'),
    );
    expect(cell?.textContent).toBe('Overall progress0 / 2tasks complete · planned —');
  });

  it('says so when the risk links could not be read', () => {
    const note = 'Risk links could not be read';
    expect(renderReport([task('1')], false).textContent).toContain(note);
    expect(renderReport([task('1')]).textContent).not.toContain(note);
  });

  it('collects every project fact as selectable text', () => {
    // A `display: contents` box has no rect in a browser, so the collector skips it.
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const size = this.classList.contains('contents') ? 0 : 10;
        return new DOMRect(0, 0, size, size);
      });
    const facts = collectPrintTextRuns(renderReport([task('1')]))
      .filter((r) => r.role === 'facts')
      .map((r) => r.text);
    rect.mockRestore();
    expect(facts).toEqual(expect.arrayContaining(['Start', 'Method', 'CPM']));
  });
});

describe('loadReportFacts (a failed read is unknown, never zero)', () => {
  afterEach(() => vi.restoreAllMocks());

  const bodies: Record<string, unknown> = {
    '/projects/p/overview/': {
      spi: 1,
      high_risk_count: 1,
      critical_task_count: 1,
      total_tasks: 2,
      complete_tasks: 1,
    },
    '/projects/p/': { start_date: '2026-03-02' },
    '/projects/p/risks/': {
      next: null,
      results: [{ status: 'OPEN', severity: 25, tasks: ['1'] }],
    },
  };
  const loadWithout = (failed: string) => {
    vi.spyOn(apiClient, 'get').mockImplementation((url: string) =>
      url === failed ? Promise.reject(new Error('503')) : Promise.resolve({ data: bodies[url] }),
    );
    return loadReportFacts('p', null, []);
  };

  it.each([
    [
      '/projects/p/overview/',
      { spi: null, openRiskCount: null, totalTasks: null, riskTaskIds: ['1'] },
    ],
    ['/projects/p/', { projectStart: null, openRiskCount: 1, riskTaskIds: ['1'] }],
    ['/projects/p/risks/', { projectStart: '2026-03-02', openRiskCount: 1, riskTaskIds: null }],
  ])('keeps the other reads when %s fails', async (url, expected) => {
    expect(await loadWithout(url)).toMatchObject(expected);
  });
});
