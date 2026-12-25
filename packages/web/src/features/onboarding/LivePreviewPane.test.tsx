import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
import { LivePreviewPane } from './LivePreviewPane';

const useScheduleTasks = vi.fn();
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: (...a: unknown[]) => useScheduleTasks(...a) as unknown,
}));

const task = (patch: Partial<Task>) =>
  ({
    id: patch.name,
    status: 'NOT_STARTED',
    isSummary: false,
    isCritical: false,
    ...patch,
  }) as Task;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('LivePreviewPane', () => {
  it('shows the typed names over an empty board and reads nothing before a start exists', () => {
    const { rerender } = render(<LivePreviewPane workspaceName="Acme" projectName="Cli" />);
    rerender(<LivePreviewPane workspaceName="Acme" projectName="Clinic" />);
    expect(screen.getByText('Acme')).toBeInTheDocument();
    expect(screen.getByText('Clinic')).toBeInTheDocument();
    for (const column of ['To do', 'In progress', 'Review']) {
      expect(screen.getByRole('region', { name: column })).toHaveTextContent(`${column} 0`);
    }
    expect(useScheduleTasks).not.toHaveBeenCalled();
  });

  it('shows the real board once a project exists, with a word on every signal', () => {
    useScheduleTasks.mockReturnValue({
      isLoading: false,
      error: null,
      tasks: [
        task({ name: 'Phase', isSummary: true }),
        task({ name: 'Dig', isCritical: true, totalFloat: 0 }),
        task({ name: 'Order', totalFloat: 3 }),
        task({ name: 'Paint', status: 'REVIEW', totalFloat: 20 }),
        task({ name: 'Story', status: 'IN_PROGRESS', totalFloat: null }),
      ],
    });
    render(
      <LivePreviewPane
        workspaceName="Acme"
        projectName="Clinic"
        projectId="p1"
        nearCriticalDays={5}
        live
      />,
    );
    expect(screen.getByText('Your workspace is live')).toBeInTheDocument();
    const todo = screen.getByRole('region', { name: 'To do' });
    expect(todo).toHaveTextContent('To do 2');
    expect(within(todo).getByText('Critical')).toBeInTheDocument();
    expect(within(todo).getByText('Near critical')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Review' })).toHaveTextContent('20d float');
    expect(screen.getByRole('region', { name: 'In progress' })).not.toHaveTextContent('float');
    expect(screen.queryByText('Phase')).not.toBeInTheDocument();
  });

  it('says so when the board cannot load', () => {
    useScheduleTasks.mockReturnValue({ isLoading: false, error: new Error('x'), tasks: undefined });
    render(<LivePreviewPane workspaceName="Acme" projectName="Clinic" projectId="p1" live />);
    expect(screen.getByText(/Couldn't load the board/)).toBeInTheDocument();
  });
});
