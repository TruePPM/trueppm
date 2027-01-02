import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ROLE_ADMIN, ROLE_MEMBER, ROLE_SCHEDULER, ROLE_VIEWER } from '@/lib/roles';
import { axiosRefusal } from '@/test/axiosError';
import { refuseFieldWrite } from '@/test/fieldWrites';
import { classificationState } from '@/test/taskClassificationState';
import { renderWithProviders } from '@/test/utils';
import type { Task } from '@/types';
import { ClassificationFields, OpenHistoryProvider } from './ClassificationFields';

const mutate = vi.fn();
vi.mock('@/hooks/useTaskMutations', () => ({ useUpdateTask: () => ({ mutate }) }));

const useState_ = vi.fn();
vi.mock('@/hooks/useTaskClassification', () => ({
  useTaskClassificationState: (...args: unknown[]): unknown => useState_(...args),
}));

const TASK = {
  id: 't1',
  name: 'Elevator vendor install',
  parentId: 'p1',
  isSummary: false,
  isMilestone: false,
  deliveryMode: 'waterfall',
  governanceClass: 'gated',
  parentGovernanceInherited: false,
} as unknown as Task;

function setup(task: Partial<Task> = {}, userRole = ROLE_ADMIN, canEdit = true) {
  const openHistory = vi.fn();
  renderWithProviders(
    <OpenHistoryProvider value={openHistory}>
      <ClassificationFields
        task={{ ...TASK, ...task }}
        projectId="p"
        userRole={userRole}
        canEdit={canEdit}
      />
    </OpenHistoryProvider>,
  );
  return { openHistory };
}

beforeEach(() => {
  vi.clearAllMocks();
  useState_.mockReturnValue({ data: classificationState(), isError: false, refetch: vi.fn() });
});

describe('for the person who plans the work', () => {
  it('shows the default mode by name, and says it is the default', () => {
    setup();
    const mode = screen.getByRole('combobox', { name: 'Delivery mode' });
    expect(mode).toHaveValue('waterfall');
    expect(mode).toHaveAccessibleDescription('· project default');
    expect(screen.getByText('Percent complete you enter')).toBeInTheDocument();
  });

  it('commits a new mode as soon as it is chosen', async () => {
    setup();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Delivery mode' }), 'Scrum');
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', projectId: 'p', delivery_mode: 'scrum' }),
    );
  });

  it('keeps a refused choice with the reason, Retry and Revert', async () => {
    setup();
    const governance = screen.getByRole('combobox', { name: 'Governance' });
    await userEvent.selectOptions(governance, 'Flow');
    act(() =>
      refuseFieldWrite(mutate.mock.calls[0][0], axiosRefusal(403, { detail: 'Not your task.' })),
    );
    expect(governance).toHaveValue('flow');
    expect(screen.getByRole('alert')).toHaveTextContent('Not your task.');
    await userEvent.click(screen.getByRole('button', { name: /^Revert Governance/ }));
    expect(governance).toHaveValue('gated');
  });

  it('keeps each field to its own words, and says governance blocks nothing', () => {
    setup();
    expect(screen.getByRole('combobox', { name: 'Delivery mode' }).textContent).not.toMatch(
      /gated|flow|hybrid/i,
    );
    expect(screen.getByRole('combobox', { name: 'Governance' }).textContent).not.toMatch(
      /waterfall|scrum|kanban|milestone/i,
    );
    expect(screen.getByText(/It blocks nothing and changes no dates/)).toBeInTheDocument();
  });

  it('does not offer Hybrid to a task that does not hold it (ADR-1794)', () => {
    setup();
    expect(screen.queryByRole('option', { name: /Hybrid/ })).not.toBeInTheDocument();
  });

  it.each([
    ['flow', 'Flow', 'Work is pulled as the team is ready'],
    ['gated', 'Gated', 'Work follows planned phases and gates'],
  ] as const)('says under the field what %s means', (governanceClass, name, meaning) => {
    setup({ governanceClass });
    expect(screen.getByRole('combobox', { name: 'Governance' })).toHaveAccessibleDescription(
      meaning,
    );
    expect(screen.getByRole('option', { name })).toBeInTheDocument();
  });

  it('shows a stored Hybrid as itself and writes nothing until it is changed', async () => {
    setup({ governanceClass: 'hybrid' });
    const governance = screen.getByRole('combobox', { name: 'Governance' });
    expect(governance).toHaveValue('hybrid');
    expect(screen.getByRole('option', { name: 'Hybrid · a label' })).toHaveProperty(
      'selected',
      true,
    );
    expect(screen.queryByRole('option', { name: /Unknown/ })).not.toBeInTheDocument();
    expect(mutate).not.toHaveBeenCalled();
    expect(
      screen.getByText('Hybrid is no longer offered. Pick another to replace it.'),
    ).toBeInTheDocument();
    await userEvent.selectOptions(governance, 'Flow');
    expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ governance_class: 'flow' }));
  });

  it('says who last changed a field, with a way to its history', async () => {
    useState_.mockReturnValue({
      data: classificationState({
        governance_class_changed_by: 'Priya N.',
        governance_class_changed_at: '2026-11-18T12:00:00Z',
      }),
    });
    const { openHistory } = setup();
    expect(screen.getByText(/Changed to Gated by Priya N\. on/)).toBeInTheDocument();
    expect(screen.queryByText(/Changed to Waterfall/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'History of this task' }));
    expect(openHistory).toHaveBeenCalledOnce();
  });

  it('counts the tasks in a phase and says the field is this row only', () => {
    useState_.mockReturnValue({
      data: classificationState({
        rolls_up_as: 'mixed',
        mode_counts: { waterfall: 2, scrum: 4, kanban: 0 },
      }),
    });
    setup({ isSummary: true });
    expect(screen.getByRole('combobox', { name: 'Delivery mode (this row)' })).toBeInTheDocument();
    expect(screen.getByText('Its tasks: 4 Scrum · 2 Waterfall')).toBeInTheDocument();
  });

  it.each([
    ['a child that inherits', { parentGovernanceInherited: true }, true],
    ['a root, whose flag is also true', { parentGovernanceInherited: true, parentId: null }, false],
    ['a child set directly', {}, false],
  ])('marks governance inherited for %s: %#', (_name, task, shown) => {
    setup(task);
    expect(screen.queryByText('· inherited from parent') !== null).toBe(shown);
  });

  it('shows an unknown value as Unknown with the raw value, never the first option', () => {
    setup({ deliveryMode: 'swarm' as unknown as Task['deliveryMode'] });
    expect(screen.getByRole('combobox', { name: 'Delivery mode' })).toHaveDisplayValue(
      '? Unknown (swarm)',
    );
  });

  it('is a skeleton, never blank, until the task has its values', () => {
    setup({ deliveryMode: undefined });
    expect(screen.getByRole('status', { name: 'Loading delivery mode' })).toBeInTheDocument();
  });

  it('states a milestone as a gate rather than offer to change it', () => {
    setup({ isMilestone: true, deliveryMode: 'milestone' });
    expect(screen.queryByRole('combobox', { name: 'Delivery mode' })).toBeNull();
    expect(screen.getByText('Milestone')).toBeInTheDocument();
  });
});

describe('for everyone else', () => {
  it.each([
    ['Viewer', ROLE_VIEWER, false],
    // The server refuses a Scheduler's change to either field.
    ['Scheduler', ROLE_SCHEDULER, true],
    ['Member who may edit this task', ROLE_MEMBER, true],
  ])('folds it away as plain text for a %s', async (_name, role, canEdit) => {
    setup({}, role, canEdit);
    const toggle = screen.getByRole('button', { name: /^Planning details/ });
    expect(toggle).toHaveTextContent('Planning details· Waterfall · Gated');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('term')).toBeNull();
    // Nothing is fetched for a group nobody opened.
    expect(useState_).not.toHaveBeenCalled();

    await userEvent.click(toggle);
    expect(screen.getByText(/^Waterfall/)).toHaveTextContent('Waterfall · project default');
    expect(screen.getByText('Gated')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('reads a stored Hybrid as a label in the read-only view', async () => {
    setup({ governanceClass: 'hybrid' }, ROLE_VIEWER, false);
    await userEvent.click(screen.getByRole('button', { name: /^Planning details/ }));
    expect(screen.getByText('Hybrid · a label')).toBeInTheDocument();
  });
});
