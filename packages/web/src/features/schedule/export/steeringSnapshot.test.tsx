import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import type { ApiBaselineVariance, ApiBaselineVarianceRow } from '@/hooks/useBaselines';
import type { MonteCarloResult, Task } from '@/types';
import { buildSchedulePrintData } from './schedulePrintData';
import { SchedulePrintLayout } from './SchedulePrintLayout';
import {
  buildSteeringModel,
  loadSteeringSnapshot,
  type SteeringSnapshot,
} from './steeringSnapshot';

const get = vi.hoisted(() => vi.fn<(url: string) => Promise<unknown>>());
vi.mock('@/api', () => ({ apiClient: { get } }));

function row(n: number, days = n): ApiBaselineVarianceRow {
  return {
    task_id: `t${n}`,
    task_qualified_id: `P-T-${n}`,
    task_name: `Slip ${n}`,
    baseline_finish: '2026-04-01',
    current_finish: '2026-04-10',
    finish_delta_working_days: days,
    cause: `Driven by 'Design' (FS link): ${n}.`,
  };
}

function variance(overrides: Partial<ApiBaselineVariance> = {}): ApiBaselineVariance {
  return {
    count: 0,
    baseline_id: 'b1',
    baseline_name: 'Contract',
    has_cpm_dates: true,
    min_days: 1,
    added: 0,
    removed: 0,
    summary: {
      tasks_moved: 7,
      tasks_finishing_later: 7,
      tasks_finishing_earlier: 0,
      finish_slip_working_days_total: 28,
      top_slip: null,
      project_finish: {
        baseline_finish: '2026-04-20',
        current_finish: '2026-04-28',
        delta_working_days: 6,
      },
    },
    as_of: '2026-04-02T00:00:00Z',
    ...overrides,
  };
}

const snapshot: SteeringSnapshot = {
  headlineKind: 'cpm_monte_carlo',
  velocity: null,
  variance: variance(),
  slipped: [row(7), row(6), row(5), row(4), row(3), row(2), row(1)],
  truncated: false,
  unsavedCount: 0,
};

const tasks = [1, 2, 3, 4, 5, 6, 7].map(
  (n) => ({ id: `t${n}`, isCritical: n === 1, isSummary: n === 7 }) as Partial<Task> as Task,
);

const forecast = {
  p50: '2026-05-01',
  p80: '2026-05-08',
  p95: '2026-05-20',
} as MonteCarloResult;

describe('buildSteeringModel (#2417)', () => {
  it('lists critical slips first, five on page one, the rest on the appendix', () => {
    const model = buildSteeringModel(snapshot, tasks, forecast);
    // Slip 7 is a summary row: its children already carry the slip.
    expect(model.top.map((s) => s.name)).toEqual([
      'Slip 1',
      'Slip 6',
      'Slip 5',
      'Slip 4',
      'Slip 3',
    ]);
    expect(model.appendix.map((s) => s.name)).toEqual(['Slip 2']);
    expect(model.top[0].cause).toBe("Driven by 'Design' (FS link): 1.");
  });

  it('names the forecast kind and the baseline delta in working days', () => {
    const model = buildSteeringModel(snapshot, tasks, forecast);
    expect(model.forecastSentence).toMatch(/^Schedule forecast · 80% likely to finish by /);
    expect(model.deltaSentence).toContain('6 working days later than baseline “Contract”');
    expect(model.percentiles).toMatch(/^P50 .* · P80 .* · P95 /);

    const team = buildSteeringModel(
      {
        ...snapshot,
        headlineKind: 'team_velocity',
        velocity: { p50: '2026-06-01', p80: '2026-06-15', p95: null },
      },
      tasks,
      forecast,
    );
    expect(team.forecastSentence).toMatch(/^Team velocity forecast · /);
    expect(team.percentiles).toBeNull();
  });

  it('omits every baseline section when there is no comparable baseline', () => {
    for (const v of [null, variance({ has_cpm_dates: false })]) {
      const model = buildSteeringModel({ ...snapshot, variance: v }, tasks, null);
      expect(model.top).toEqual([]);
      expect(model.appendix).toEqual([]);
      expect(model.deltaSentence).toBeNull();
      expect(model.forecastSentence).toBeNull();
    }
  });
});

describe('loadSteeringSnapshot (#2417)', () => {
  beforeEach(() => {
    get.mockReset();
  });

  function serve(active: boolean, pages: Record<string, unknown>[]) {
    let page = 0;
    get.mockImplementation((url: string) => {
      if (url.endsWith('/baselines/')) {
        return Promise.resolve({
          data: { results: active ? [{ id: 'b1', is_active: true }] : [] },
        });
      }
      if (url.endsWith('/forecast/')) {
        return Promise.resolve({ data: { headline_forecast_kind: 'cpm_monte_carlo' } });
      }
      return Promise.resolve({ data: pages[page++] });
    });
  }

  it('reads pages until the first row that did not slip', async () => {
    serve(true, [
      {
        ...variance(),
        results: [row(9)],
        next: '/api/v1/projects/p/baselines/b1/variance/?page=2',
      },
      {
        ...variance(),
        results: [row(8), row(0, 0)],
        next: '/api/v1/projects/p/baselines/b1/variance/?page=3',
      },
    ]);
    const result = await loadSteeringSnapshot(new QueryClient(), 'p');
    expect(result.slipped.map((r) => r.task_id)).toEqual(['t9', 't8']);
    expect(result.truncated).toBe(false);
  });

  it('follows the baselines list until it finds the active one', async () => {
    get.mockImplementation((url: string) => {
      if (url.endsWith('/baselines/')) {
        return Promise.resolve({
          data: {
            results: [{ id: 'old', is_active: false }],
            next: '/api/v1/projects/p/baselines/?page=2',
          },
        });
      }
      if (url.endsWith('/baselines/?page=2')) {
        return Promise.resolve({
          data: { results: [{ id: 'b1', is_active: true }], next: null },
        });
      }
      if (url.endsWith('/forecast/')) {
        return Promise.resolve({ data: { headline_forecast_kind: 'cpm_monte_carlo' } });
      }
      return Promise.resolve({ data: { ...variance(), results: [row(3)], next: null } });
    });
    const result = await loadSteeringSnapshot(new QueryClient(), 'p');
    expect(get).toHaveBeenCalledWith('/projects/p/baselines/b1/variance/');
    expect(result.slipped.map((r) => r.task_id)).toEqual(['t3']);
  });

  it('never calls the variance read without an active baseline', async () => {
    serve(false, []);
    const result = await loadSteeringSnapshot(new QueryClient(), 'p');
    expect(result.variance).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('SchedulePrintLayout — steering snapshot (#2417)', () => {
  const data = buildSchedulePrintData({
    projectName: 'Apollo',
    tasks: [
      {
        id: 'a',
        wbs: '1',
        name: 'Design',
        start: '2026-04-01',
        finish: '2026-04-05',
        duration: 5,
        progress: 0,
        isCritical: true,
        isSummary: false,
        isMilestone: false,
        status: 'NOT_STARTED',
        assignees: [],
      } as Partial<Task> as Task,
    ],
    links: [],
    userName: null,
    generatedAtLabel: 'Apr 2, 2026',
  });

  it('prints the header, the reasons, an appendix, and only the drawn legend marks', () => {
    const model = buildSteeringModel({ ...snapshot, unsavedCount: 1 }, tasks, forecast);
    const { container } = render(<SchedulePrintLayout data={data} steering={model} />);
    expect(screen.getByText('Why the dates moved')).toBeInTheDocument();
    expect(screen.getByText(/\+1 more on the appendix: Slip 2/)).toBeInTheDocument();
    expect(screen.getByText('1 unsaved change is not included.')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-print-appendix]')).toHaveLength(1);
    expect(screen.getByText('Critical')).toBeInTheDocument();
    expect(screen.queryByText('Milestone met')).not.toBeInTheDocument();
    expect(screen.queryByText('Driving (finish-to-start)')).not.toBeInTheDocument();
    expect(screen.queryByText('Float')).not.toBeInTheDocument();
    expect(container.textContent).not.toMatch(/float/i);
  });

  it('leaves the plain chart export unchanged', () => {
    render(<SchedulePrintLayout data={data} />);
    expect(screen.getByText('Milestone met')).toBeInTheDocument();
    expect(screen.queryByText('Why the dates moved')).not.toBeInTheDocument();
  });
});
