import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import { renderWithProviders as render } from '@/test/utils';
import { ROLE_ADMIN, ROLE_MEMBER, ROLE_VIEWER } from '@/lib/roles';

const getMock = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));

import { ScheduleStaleBanner } from './ScheduleStaleBanner';

const FAILED_AT = '2026-12-01T10:00:00Z';
const ENGINE_MESSAGE = 'Summary task "Phase 1" cannot be the predecessor of an SS link.';

function runsPage(errorDetail: string) {
  return {
    data: {
      count: 1,
      next: null,
      previous: null,
      results: [
        { id: 'run-1', status: 'failed', error_detail: errorDetail, completed_at: FAILED_AT },
      ],
    },
  };
}

beforeEach(() => {
  getMock.mockReset();
});

describe('ScheduleStaleBanner (#4831, #5186)', () => {
  it('renders nothing while the marker is clear', () => {
    render(<ScheduleStaleBanner projectId="p1" scheduleFailedAt={null} currentRole={ROLE_ADMIN} />);
    expect(screen.queryByTestId('schedule-stale-banner')).not.toBeInTheDocument();
    expect(getMock).not.toHaveBeenCalled();
  });

  it('shows the engine reason to an Admin', async () => {
    getMock.mockResolvedValue(runsPage(ENGINE_MESSAGE));
    render(
      <ScheduleStaleBanner projectId="p1" scheduleFailedAt={FAILED_AT} currentRole={ROLE_ADMIN} />,
    );
    expect(screen.getByRole('status', { name: 'Schedule dates are out of date.' })).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId('schedule-stale-banner-detail')).toHaveTextContent(
        `Reason: ${ENGINE_MESSAGE}`,
      ),
    );
    expect(getMock).toHaveBeenCalledWith('/projects/p1/scheduler-runs/', {
      params: { status: 'failed', ordering: '-created_at' },
    });
  });

  it.each([
    ['Member', ROLE_MEMBER],
    ['Viewer', ROLE_VIEWER],
  ])('tells a %s the dates are stale without fetching the reason', (_label, role) => {
    render(<ScheduleStaleBanner projectId="p1" scheduleFailedAt={FAILED_AT} currentRole={role} />);
    expect(screen.getByTestId('schedule-stale-banner')).toHaveTextContent(
      'Schedule dates are out of date.',
    );
    expect(screen.getByTestId('schedule-stale-banner-detail')).toHaveTextContent(
      'A project admin can see why it failed.',
    );
    expect(getMock).not.toHaveBeenCalled();
  });

  it('says so when an Admin gets no reason back', async () => {
    getMock.mockResolvedValue({ data: { count: 0, next: null, previous: null, results: [] } });
    render(
      <ScheduleStaleBanner projectId="p1" scheduleFailedAt={FAILED_AT} currentRole={ROLE_ADMIN} />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('schedule-stale-banner-detail')).toHaveTextContent(
        "The server didn't record a reason.",
      ),
    );
  });

  it('falls back to the no-reason copy when the newest failed run predates the last good recalculation', async () => {
    getMock.mockResolvedValue(runsPage(ENGINE_MESSAGE)); // completed 2026-12-01T10:00Z
    render(
      <ScheduleStaleBanner
        projectId="p1"
        scheduleFailedAt="2026-12-03T10:00:00Z"
        recalculatedAt="2026-12-02T10:00:00Z"
        currentRole={ROLE_ADMIN}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('schedule-stale-banner-detail')).toHaveTextContent(
        "The server didn't record a reason.",
      ),
    );
    expect(getMock).toHaveBeenCalledWith('/projects/p1/scheduler-runs/', {
      params: { status: 'failed', ordering: '-created_at', started_after: '2026-12-02T10:00:00Z' },
    });
  });

  it('shows no who-can-see sentence while the role is unresolved', () => {
    render(<ScheduleStaleBanner projectId="p1" scheduleFailedAt={FAILED_AT} currentRole={null} />);
    expect(screen.getByTestId('schedule-stale-banner-detail')).not.toHaveTextContent(
      'A project admin can see why it failed.',
    );
  });

  it('does not fetch the reason while the role is unresolved', () => {
    render(<ScheduleStaleBanner projectId="p1" scheduleFailedAt={FAILED_AT} currentRole={null} />);
    expect(screen.getByTestId('schedule-stale-banner')).toBeInTheDocument();
    expect(getMock).not.toHaveBeenCalled();
  });
});
