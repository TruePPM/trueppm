import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AxiosError, type AxiosResponse } from 'axios';
import { SeedBanner } from './SeedBanner';
import { ROLE_ADMIN, ROLE_MEMBER } from '@/lib/roles';
import type { Task } from '@/types';

const { getMock, postMock, toastMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  toastMock: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock('@/api/client', () => ({ apiClient: { get: getMock, post: postMock } }));
vi.mock('@/components/Toast/toast', () => ({ toast: toastMock }));

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

function t(id: string, extra: Partial<Task> = {}): Task {
  return { id, isUntouchedSeed: false, isDeletableUntouchedSeed: false, ...extra } as Task;
}

const application = {
  id: 'app-1',
  template: 'tmpl-1',
  template_name: 'Kickoff skeleton',
  template_version: 1,
  project: 'proj-1',
  status: 'success',
  result_summary: { tasks_created: 5, milestones_created: 1, dependencies_created: 3 },
  error_detail: '',
  created_at: '2026-08-05T00:00:00Z',
  completed_at: '2026-08-05T00:00:01Z',
  undone_at: null,
};

const project = {
  id: 'proj-1',
  effective_calendar: {
    id: 'cal-1',
    name: 'Standard 5-day',
    working_days: 31,
    hours_per_day: 8,
    timezone: 'UTC',
    holiday_count: 0,
  },
};

function mockGets() {
  getMock.mockImplementation((url: string) => {
    if (url.includes('/template-applications/')) return Promise.resolve({ data: application });
    if (url.includes('/projects/')) return Promise.resolve({ data: project });
    return Promise.resolve({ data: {} });
  });
}

describe('SeedBanner (#2731, ADR-0799 §1)', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    toastMock.success.mockClear();
    toastMock.error.mockClear();
  });

  it('names the phases left out and the links that went with them (#3087)', async () => {
    getMock.mockImplementation((url: string) =>
      Promise.resolve({
        data: url.includes('/template-applications/')
          ? {
              ...application,
              excluded_phases: [{ wbs_path: '2', name: 'Plan' }],
              result_summary: { ...application.result_summary, dependencies_excluded: 2 },
            }
          : project,
      }),
    );
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_MEMBER}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    expect(await screen.findByTestId('seed-banner-left-out')).toHaveTextContent(
      'Left out: Plan. 2 links went with it, so check what the remaining phases wait on.',
    );
  });

  it('renders the template name and the rows/milestones/dependencies/calendar counts', async () => {
    mockGets();
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    await screen.findByTestId('seed-banner');
    // "Kickoff skeleton" and the counts appear both in the visible summary and
    // the sr-only live region — assert against the visible counts line by test
    // id rather than a text query that matches both.
    expect(screen.getAllByText(/Kickoff skeleton/).length).toBeGreaterThan(0);
    expect(screen.getByTestId('seed-banner-counts')).toHaveTextContent(
      '5 rows · 1 milestone · 3 dependencies · scheduled on Standard 5-day',
    );
  });

  it('lists result_summary.warnings (skipped links) and shows no notice list without them (#4841)', async () => {
    getMock.mockImplementation((url: string) => {
      if (url.includes('/template-applications/')) {
        return Promise.resolve({
          data: {
            ...application,
            result_summary: {
              ...application.result_summary,
              warnings: ['Skipped a Start-to-Start link out of "Design" (it is a summary).'],
            },
          },
        });
      }
      return Promise.resolve({ data: project });
    });
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    const list = await screen.findByRole('region', { name: 'Template notices' });
    expect(list).toHaveTextContent('Skipped a Start-to-Start link out of "Design"');
  });

  it('shows no template notices when the apply carried no warnings', async () => {
    mockGets();
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    await screen.findByTestId('seed-banner');
    expect(screen.queryByRole('region', { name: 'Template notices' })).toBeNull();
  });

  it('renders nothing while the application is still pending or running', async () => {
    getMock.mockImplementation((url: string) => {
      if (url.includes('/template-applications/')) {
        return Promise.resolve({ data: { ...application, status: 'pending' } });
      }
      return Promise.resolve({ data: project });
    });
    const { container } = render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    await waitFor(() => expect(getMock).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="seed-banner"]')).toBeNull();
  });

  it('shows "Delete untouched rows (N)" only when N > 0, counting isDeletableUntouchedSeed live', async () => {
    mockGets();
    const tasks = [
      t('a', { isDeletableUntouchedSeed: true }),
      t('b', { isDeletableUntouchedSeed: true }),
      t('c'),
    ];
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={tasks}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    expect(
      await screen.findByRole('button', { name: 'Delete untouched rows (2)' }),
    ).toBeInTheDocument();
  });

  it('hides "Delete untouched rows" when nothing is untouched', async () => {
    mockGets();
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[t('a', { isUntouchedSeed: false })]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    await screen.findByTestId('seed-banner');
    expect(screen.queryByTestId('seed-banner-delete-untouched')).toBeNull();
  });

  it('counts only rows the sweep would delete: a held untouched ancestor is not offered (#5171)', async () => {
    mockGets();
    // 'summary' is still an untouched seed (margin tick) but sits above a surviving
    // row, so the server reports it as not deletable.
    const tasks = [
      t('summary', { isUntouchedSeed: true, isDeletableUntouchedSeed: false }),
      t('leaf', { isUntouchedSeed: true, isDeletableUntouchedSeed: true }),
    ];
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={tasks}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    expect(
      await screen.findByRole('button', { name: 'Delete untouched rows (1)' }),
    ).toBeInTheDocument();
  });

  it('hides the action when every untouched row is held, as after a sweep (#5171)', async () => {
    mockGets();
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[t('summary', { isUntouchedSeed: true, isDeletableUntouchedSeed: false })]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    await screen.findByTestId('seed-banner');
    expect(screen.queryByTestId('seed-banner-delete-untouched')).toBeNull();
  });

  it('requires a second click to confirm delete, then POSTs the project id', async () => {
    mockGets();
    postMock.mockResolvedValue({ data: { deleted: 2 } });
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[
          t('a', { isDeletableUntouchedSeed: true }),
          t('b', { isDeletableUntouchedSeed: true }),
        ]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    const deleteBtn = await screen.findByRole('button', { name: 'Delete untouched rows (2)' });
    fireEvent.click(deleteBtn);
    expect(postMock).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Confirm delete (2)?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete (2)?' }));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/tasks/delete-untouched-seeded/', {
        project: 'proj-1',
      }),
    );
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
  });

  function refusal(detail: string): AxiosError {
    return new AxiosError('Request failed', '400', undefined, undefined, {
      status: 400,
      data: { code: 'unschedulable_change', detail },
    } as AxiosResponse);
  }

  it('Undo apply toasts the server detail when the undo is refused (#5046)', async () => {
    mockGets();
    const detail = 'Deleting these rows cannot be recalculated — the schedule would break.';
    postMock.mockRejectedValue(refusal(detail));
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    fireEvent.click(await screen.findByRole('button', { name: /Undo apply/ }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(detail));
  });

  it('Delete untouched rows toasts the server detail when refused (#5046)', async () => {
    mockGets();
    const detail = 'Deleting these rows cannot be recalculated — the schedule would break.';
    postMock.mockRejectedValue(refusal(detail));
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[t('a', { isDeletableUntouchedSeed: true })]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Delete untouched rows (1)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm delete (1)?' }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(detail));
  });

  it('Undo apply POSTs the undo action and dismisses the banner on success', async () => {
    mockGets();
    postMock.mockResolvedValue({ data: { ...application, undo: { deleted: 5, kept: 0 } } });
    const onDismiss = vi.fn();
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={onDismiss}
      />,
      { wrapper },
    );
    fireEvent.click(await screen.findByRole('button', { name: /Undo apply/ }));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/template-applications/app-1/undo/', {}),
    );
    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
  });

  it('Undo apply reports kept rows with the shared delete-undo copy (#4897)', async () => {
    mockGets();
    postMock.mockResolvedValue({ data: { ...application, undo: { deleted: 4, kept: 1 } } });
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    fireEvent.click(await screen.findByRole('button', { name: /Undo apply/ }));
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        'Undone — removed 4 rows, kept 1 row (changed since, or above a row that stays).',
      ),
    );
  });

  it('below Admin, the banner shows but management controls are hidden', async () => {
    mockGets();
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[t('a', { isDeletableUntouchedSeed: true })]}
        currentRole={ROLE_MEMBER}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    await screen.findByTestId('seed-banner');
    expect(screen.queryByTestId('seed-banner-delete-untouched')).toBeNull();
    expect(screen.queryByRole('button', { name: /Undo apply/ })).toBeNull();
  });

  it('a held ⌘Z does not undo the apply (#5650)', async () => {
    mockGets();
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    await screen.findByTestId('seed-banner');
    fireEvent.keyDown(window, { key: 'z', metaKey: true, repeat: true });
    await new Promise((done) => setTimeout(done, 0));
    expect(postMock).not.toHaveBeenCalled();
  });

  it('the dismiss control calls onDismiss without any request', async () => {
    mockGets();
    const onDismiss = vi.fn();
    render(
      <SeedBanner
        projectId="proj-1"
        applicationId="app-1"
        tasks={[]}
        currentRole={ROLE_ADMIN}
        onDismiss={onDismiss}
      />,
      { wrapper },
    );
    const btn = await screen.findByRole('button', { name: 'Dismiss seed banner' });
    expect(btn.className).toContain('before:h-11');
    expect(btn.className).toContain('before:w-11');
    fireEvent.click(btn);
    expect(onDismiss).toHaveBeenCalled();
    expect(postMock).not.toHaveBeenCalled();
  });
});
