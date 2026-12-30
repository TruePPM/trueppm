import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SensitivityList } from './SensitivityList';
import type { McCriticality, McSensitivity, Task } from '@/types';

function task(id: string, name: string, isCritical = false): Task {
  return {
    id,
    name,
    wbs: '1',
    duration: 5,
    start: '2026-01-01',
    finish: '2026-01-06',
    isSummary: false,
    isMilestone: false,
    isCritical,
    progress: 0,
    status: 'NOT_STARTED',
    plannedStart: null,
    notes: '',
    server_version: 1,
    projectId: 'p1',
  } as unknown as Task;
}

const TASKS: Task[] = [
  task('t1', 'Structural steel', true),
  task('t2', 'MEP rough-in', false),
  task('t3', 'Range safety review', false),
];

describe('SensitivityList (issue 1222)', () => {
  it('renders a bar per task with name and rounded percent', () => {
    const sensitivity: McSensitivity[] = [
      { taskId: 't1', index: 0.92 },
      { taskId: 't2', index: 0.224 },
    ];
    render(<SensitivityList sensitivity={sensitivity} tasks={TASKS} />);
    expect(screen.getByText('Structural steel')).toBeInTheDocument();
    expect(screen.getByText('92%')).toBeInTheDocument();
    expect(screen.getByText('MEP rough-in')).toBeInTheDocument();
    expect(screen.getByText('22%')).toBeInTheDocument(); // 0.224 → 22
  });

  it('labels each bar accessibly with percent and critical-path status', () => {
    render(<SensitivityList sensitivity={[{ taskId: 't1', index: 0.9 }]} tasks={TASKS} />);
    expect(
      screen.getByRole('img', { name: /Structural steel: 90% sensitivity, on the critical path/i }),
    ).toBeInTheDocument();
  });

  it('drops entries whose task is no longer in the list', () => {
    const sensitivity: McSensitivity[] = [
      { taskId: 't1', index: 0.9 },
      { taskId: 'deleted', index: 0.8 },
    ];
    render(<SensitivityList sensitivity={sensitivity} tasks={TASKS} />);
    expect(screen.getAllByRole('img')).toHaveLength(1);
  });

  it('honors the limit', () => {
    const sensitivity: McSensitivity[] = [
      { taskId: 't1', index: 0.9 },
      { taskId: 't2', index: 0.5 },
      { taskId: 't3', index: 0.2 },
    ];
    render(<SensitivityList sensitivity={sensitivity} tasks={TASKS} limit={2} />);
    expect(screen.getAllByRole('img')).toHaveLength(2);
  });

  it('renders an explanatory empty state when there is no sensitivity', () => {
    render(<SensitivityList sensitivity={[]} tasks={TASKS} />);
    expect(screen.getByText(/No task moved the finish enough to rank/i)).toBeInTheDocument();
    expect(screen.queryAllByRole('img')).toHaveLength(0);
  });

  it('fills critical-path bars with the critical color, others with brand-primary', () => {
    render(
      <SensitivityList
        sensitivity={[
          { taskId: 't1', index: 0.9 }, // critical
          { taskId: 't2', index: 0.5 }, // not critical
        ]}
        tasks={TASKS}
      />,
    );
    const critBar = screen.getByRole('img', { name: /Structural steel/i });
    const normalBar = screen.getByRole('img', { name: /MEP rough-in/i });
    expect(critBar.querySelector('.bg-semantic-critical')).not.toBeNull();
    expect(normalBar.querySelector('.bg-brand-primary')).not.toBeNull();
  });
});

describe('SensitivityList measures', () => {
  const SENSITIVITY: McSensitivity[] = [
    { taskId: 't1', index: 0.9, criticalityIndex: 0.05, ssi: 0.04, cruciality: null },
    { taskId: 't2', index: 0.5, criticalityIndex: 0.996, ssi: 1.6, cruciality: 0.61 },
    { taskId: 't3', index: 0.2, criticalityIndex: 0.004, ssi: 0.8, cruciality: 0.75 },
  ];
  // t4 has a fixed duration, so only this ranking can hold it.
  const CRITICALITY: McCriticality[] = [
    { taskId: 't4', criticalityIndex: 1 },
    { taskId: 't2', criticalityIndex: 0.996 },
    { taskId: 't1', criticalityIndex: 0.05 },
    { taskId: 't3', criticalityIndex: 0.004 },
  ];
  const ALL = [...TASKS, task('t4', 'Permit hold')];
  const names = () => screen.getAllByRole('img').map((el) => el.getAttribute('aria-label'));

  function setup() {
    render(<SensitivityList sensitivity={SENSITIVITY} criticality={CRITICALITY} tasks={ALL} />);
    return screen.getByRole('combobox', { name: 'Rank by' });
  }

  it('starts on duration sensitivity, unchanged', () => {
    const select = setup();
    expect(select).toHaveValue('duration');
    expect(select).toHaveAccessibleDescription(/finish date follows the task/i);
    expect(names()).toEqual([
      'Structural steel: 90% sensitivity, on the critical path',
      'MEP rough-in: 50% sensitivity',
      'Range safety review: 20% sensitivity',
    ]);
  });

  it('ranks by criticality index, a fixed-duration task included', async () => {
    const select = setup();
    await userEvent.selectOptions(select, 'Criticality index');
    expect(names()).toEqual([
      'Permit hold: critical in 100% of runs',
      'MEP rough-in: critical in >99% of runs',
      'Structural steel: critical in 5% of runs, on the critical path',
      'Range safety review: critical in <1% of runs',
    ]);
    expect(select).toHaveAccessibleDescription(/share of the simulated runs/i);
  });

  it('ranks by schedule sensitivity index as a number, scaling bars above 1', async () => {
    const select = setup();
    await userEvent.selectOptions(select, 'Schedule sensitivity index');
    expect(names()).toEqual([
      'MEP rough-in: schedule sensitivity index 1.60',
      'Range safety review: schedule sensitivity index 0.80',
      'Structural steel: schedule sensitivity index 0.04, on the critical path',
    ]);
    const widths = screen
      .getAllByRole('img')
      .map((el) => (el.firstElementChild as HTMLElement).style.width);
    expect(widths).toEqual(['100%', '50%', '3%']);
  });

  it('ranks by cruciality, leaving out a task it could not be measured for', async () => {
    const select = setup();
    await userEvent.selectOptions(select, 'Cruciality');
    expect(names()).toEqual([
      'Range safety review: 75% cruciality',
      'MEP rough-in: 61% cruciality',
    ]);
  });

  it('offers no choice for a run recorded before the measures', () => {
    render(<SensitivityList sensitivity={[{ taskId: 't1', index: 0.9 }]} tasks={ALL} />);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(names()).toEqual(['Structural steel: 90% sensitivity, on the critical path']);
  });

  it('falls back to duration sensitivity when the run is replaced by an older one', async () => {
    const { rerender } = render(
      <SensitivityList sensitivity={SENSITIVITY} criticality={CRITICALITY} tasks={ALL} />,
    );
    await userEvent.selectOptions(screen.getByRole('combobox'), 'Criticality index');
    rerender(<SensitivityList sensitivity={[{ taskId: 't1', index: 0.9 }]} tasks={ALL} />);
    expect(names()).toEqual(['Structural steel: 90% sensitivity, on the critical path']);
  });

  it.each([
    ['Schedule sensitivity index', /This forecast has no schedule sensitivity values/],
    ['Cruciality', /No task was critical in enough runs to measure/],
  ])('gives %s its own reason when no task has a value', async (measure, reason) => {
    render(
      <SensitivityList
        sensitivity={[{ taskId: 't1', index: 0.9 }]}
        criticality={CRITICALITY}
        tasks={ALL}
      />,
    );
    await userEvent.selectOptions(screen.getByRole('combobox'), measure);
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText(/No task moved the finish/)).not.toBeInTheDocument();
  });

  it('says deadlines do not count toward the criticality index', async () => {
    const select = setup();
    await userEvent.selectOptions(select, 'Criticality index');
    expect(screen.getByText(/Deadlines do not count\./)).toBeInTheDocument();
  });

  it('still ranks criticality when no duration varies', async () => {
    render(<SensitivityList sensitivity={[]} criticality={CRITICALITY} tasks={ALL} />);
    expect(screen.getByText(/No task moved the finish enough to rank/i)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox'), 'Criticality index');
    expect(names()).toHaveLength(4);
  });
});
