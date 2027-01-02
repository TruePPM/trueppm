import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { setFeatureFlag } from '@/lib/featureFlags';
import { MyWorkPage } from './MyWorkPage';

// Only the header is under test, so the self-contained panels render nothing.
vi.mock('./MyWorkEmptyState', () => ({ MyWorkEmptyState: () => <p>empty state</p> }));
vi.mock('./LandingContextHint', () => ({ LandingContextHint: () => null }));
vi.mock('./LandingPrimaryUsePrompt', () => ({ LandingPrimaryUsePrompt: () => null }));
vi.mock('./MyProjectsHealthSummary', () => ({
  MyProjectsHealthSummary: () => <p>health summary</p>,
}));
vi.mock('./ReconfirmHealthNotice', () => ({ ReconfirmHealthNotice: () => null }));
vi.mock('./MyCommitmentRequestsPanel', () => ({ MyCommitmentRequestsPanel: () => null }));
vi.mock('@/features/pwa/OfflineChangesPanel', () => ({ OfflineChangesPanel: () => null }));
vi.mock('@/features/shell/gettingStarted/GettingStartedPhoneRow', () => ({
  GettingStartedPhoneRow: () => <div data-testid="phone-row" />,
}));
vi.mock('@/hooks/useHasAnyProjects', () => ({ useHasAnyProjects: () => false }));
vi.mock('@/hooks/useProjects', () => ({ useProjects: () => ({ data: [] }) }));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: undefined }) }));
vi.mock('@/hooks/useTimeEntry', () => ({
  useTimeRollup: () => ({ todayMinutes: 0, weekMinutes: 0, external: null }),
}));
// Asks the API for a fresh Jira read; it has its own test and needs a query client.
vi.mock('@/features/timeentry/externalTime', () => ({ useExternalTimeRefresh: () => {} }));

const work = vi.hoisted(() => ({
  isLoading: false,
  error: null as Error | null,
  snapshotSavedAt: null as number | null,
}));
vi.mock('@/features/pwa/useMyWorkWithOfflineSnapshot', () => ({
  useMyWorkWithOfflineSnapshot: () => ({
    data: undefined,
    isLoading: work.isLoading,
    error: work.error,
    refetch: vi.fn(),
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    snapshotSavedAt: work.snapshotSavedAt,
    offlineWithoutSnapshot: false,
  }),
}));

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/me/work']}>
      <Routes>
        <Route path="/me/work" element={<MyWorkPage />} />
        <Route path="/me/assets" element={<p>assets page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('MyWorkPage getting-started row', () => {
  afterEach(() => localStorage.clear());

  it('is on My Work in the v1 shell only; shell v2 has it on /home', () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    const v1 = renderPage();
    expect(screen.getByTestId('phone-row')).toBeInTheDocument();
    v1.unmount();
    setFeatureFlag(SHELL_V2_FLAG, true);
    renderPage();
    expect(screen.queryByTestId('phone-row')).toBeNull();
  });
});

describe('MyWorkPage showing the saved offline copy', () => {
  afterEach(() => {
    work.snapshotSavedAt = null;
  });

  it('keeps the health summary for live data and drops it beside the saved copy', () => {
    const live = renderPage();
    expect(screen.getByText('health summary')).toBeInTheDocument();
    live.unmount();
    work.snapshotSavedAt = Date.parse('2026-11-30T10:00:00Z');
    renderPage();
    expect(screen.getByTestId('my-work-offline-copy')).toBeInTheDocument();
    expect(screen.queryByText('health summary')).toBeNull();
  });
});

describe('MyWorkPage header link to My Assets (#5568)', () => {
  beforeEach(() => {
    work.isLoading = false;
    work.error = null;
  });

  it.each([
    ['empty', false, null],
    ['loading', true, null],
    ['error', false, new Error('boom')],
  ])('shows exactly one link in the %s state', (_state, isLoading, error) => {
    work.isLoading = isLoading;
    work.error = error;
    renderPage();
    const link = screen.getByRole('link', { name: 'My Assets' });
    expect(link).toHaveAttribute('href', '/me/assets');
    expect(link).toHaveClass('min-h-11');
  });

  it('is reachable by keyboard and opens My Assets', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.tab();
    expect(screen.getByRole('link', { name: 'My Assets' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('assets page')).toBeInTheDocument();
  });
});
