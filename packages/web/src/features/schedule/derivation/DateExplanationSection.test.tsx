import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleCpmDerivation, ScheduleDerivationContribution } from '@/api/types';
import type { Task } from '@/types';
import { DateExplanationSection } from './DateExplanationSection';
import {
  canExplainDates,
  contributionFacts,
  contributionLabel,
  dateQuestions,
  derivationValue,
} from './dateDerivationModel';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get } }));

function term(extra: Partial<ScheduleDerivationContribution>): ScheduleDerivationContribution {
  return {
    kind: 'project_start',
    source_task_id: null,
    source_qualified_id: null,
    source_task_name: null,
    dep_type: null,
    lag_days: null,
    imposed_date: null,
    calendar_days_added: null,
    slack_days: null,
    is_binding: false,
    ...extra,
  };
}

const LINK = term({
  kind: 'predecessor_fs',
  source_task_id: 'frame',
  source_qualified_id: 'PLAT-T-1',
  source_task_name: 'Frame walls',
  dep_type: 'FS',
  lag_days: 2,
  imposed_date: '2026-04-13',
  calendar_days_added: 1,
  is_binding: true,
});

const ANSWER: ScheduleCpmDerivation = {
  task_id: 'roof',
  qualified_id: 'PLAT-T-2',
  task_name: 'Roof',
  quantity: 'early_start',
  value: '2026-04-13',
  pass: 'forward',
  is_critical: true,
  binding: LINK,
  contributions: [term({ imposed_date: '2026-04-01' }), LINK],
  external_predecessors: [],
};

const TASK = {
  id: 'roof',
  progress: 0,
  isComplete: false,
  isSummary: false,
  status: 'NOT_STARTED',
} as Task;

function renderSection(onOpenTask = vi.fn()) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <DateExplanationSection
        projectId="p1"
        task={TASK}
        tasks={[{ id: 'frame', name: 'Frame walls' } as Task]}
        onOpenTask={onOpenTask}
      />
    </QueryClientProvider>,
  );
  return onOpenTask;
}

describe('DateExplanationSection', () => {
  beforeEach(() => {
    get.mockReset();
  });

  it('asks the server for nothing until a value is chosen, then shows its terms', async () => {
    get.mockResolvedValue({ data: ANSWER });
    const user = userEvent.setup();
    const open = renderSection();
    expect(get).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Start' }));
    const list = await screen.findByRole('list', { name: 'What the engine weighed for Start' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][1]).toMatchObject({
      params: { task_id: 'roof', quantity: 'early_start' },
    });
    expect(screen.getByText(/This task is on the critical path/)).toBeInTheDocument();
    const [anchor, link] = within(list).getAllByRole('listitem');
    expect(anchor).not.toHaveTextContent('Sets this value');
    expect(link).toHaveTextContent('Sets this value: Link from another task (finish-to-start)');
    expect(link).toHaveTextContent(
      'Lag 2 calendar days · Working calendar moved it 1 calendar day later',
    );

    await user.click(within(link).getByRole('button', { name: 'PLAT-T-1 Frame walls' }));
    expect(open).toHaveBeenCalledWith('frame');
  });

  it('closes the answer when the pressed value is pressed again', async () => {
    get.mockResolvedValue({ data: ANSWER });
    const user = userEvent.setup();
    renderSection();
    const start = screen.getByRole('button', { name: 'Start' });
    await user.click(start);
    await screen.findByRole('list');
    await user.click(start);
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(start).toHaveAttribute('aria-pressed', 'false');
  });

  it('waits out a rate limit without retrying', async () => {
    get.mockRejectedValue({
      isAxiosError: true,
      response: { status: 429, data: {}, headers: { 'retry-after': '30' } },
    });
    renderSection();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Finish' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Try again in \d+ s/ })).toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('says so when the engine does not calculate the task', async () => {
    get.mockRejectedValue({ isAxiosError: true, response: { status: 404, data: {} } });
    renderSection();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Float' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('does not calculate this task');
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });
});

const row = (over: Partial<Task>): Task => ({ ...TASK, ...over });
const child = (over: Partial<Task> = {}) => row({ id: 'kid', parentId: 'roof', ...over });

describe('dateDerivationModel', () => {
  it('asks for the span start of a task under way', () => {
    expect(dateQuestions({ progress: 40, isComplete: false, isSummary: false })[0].quantity).toBe(
      'scheduled_start',
    );
    expect(dateQuestions({ progress: 100, isComplete: true, isSummary: false })[0].quantity).toBe(
      'early_start',
    );
  });

  it('does not let a summary’s rolled-up progress choose the start', () => {
    for (const progress of [0, 40, 100]) {
      const task = { progress, isComplete: false, isSummary: true };
      expect(dateQuestions(task)[0].quantity).toBe('scheduled_start');
    }
  });

  it('offers nothing for a summary or a backlog item', () => {
    expect(canExplainDates(row({ isSummary: true }), [child()])).toBe(false);
    // Nothing committed below it: the server schedules it as a leaf.
    for (const over of [
      { status: 'BACKLOG' as const },
      { taskType: 'epic' as const },
      { hasRecurrence: true },
      { recurrenceTemplateId: 'tpl' },
    ]) {
      expect(canExplainDates(row({ isSummary: true }), [child(over)])).toBe(true);
      expect(canExplainDates(row({ isSummary: true }), [child(over), child()])).toBe(false);
    }
    expect(canExplainDates(row({ status: 'BACKLOG' }), [])).toBe(false);
  });

  it('shows an unknown kind in the engine’s own words', () => {
    expect(contributionLabel(term({ kind: 'resource_hold' }))).toBe('resource hold');
  });

  it('spells the unit of every count', () => {
    expect(contributionFacts(term({ slack_days: 3 }))).toEqual(['Slack 3 working days']);
    expect(contributionFacts(term({ kind: 'duration_from_early_start', slack_days: 1 }))).toEqual([
      'Duration 1 working day',
    ]);
    expect(contributionFacts(term({ lag_days: -1 }))).toEqual(['Lead 1 calendar day']);
    expect(derivationValue({ ...ANSWER, value: 0 })).toBe('0 working days');
  });
});
