import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { BottomNav } from './BottomNav';

const areas = vi.hoisted(() => ({ off: new Set<string>() }));
const viewport = vi.hoisted(() => ({ bp: 'sm' }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => viewport.bp }));
vi.mock('@/features/capabilities/useCapabilities', async () => {
  const { areaForPath } = await import('@/lib/capabilities');
  return {
    useCapabilities: () => ({
      capabilities: [],
      off: areas.off,
      isPathOff: (path: string) => areas.off.has(areaForPath(path) ?? ''),
      workspaceName: 'Northwind',
      isLoading: false,
    }),
  };
});
// Default: has a project ID.
vi.mock('@/hooks/useProjectId', () => ({
  useProjectId: vi.fn(() => 'proj-1'),
}));

// Default: SCHEDULER role so the Team tab is reachable. Role-gate tests override.
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: vi.fn(() => ({ role: 200, isLoading: false })),
}));

// Default: HYBRID (all tabs visible), reporting on, default iteration label.
// BottomNav reads the SERVER-RESOLVED effective_methodology (ADR-0107) and
// per-project effective_surface_visibility (ADR-0193); seed both.
vi.mock('@/hooks/useProject', () => ({
  useProject: vi.fn(() => ({
    data: {
      id: 'proj-1',
      methodology: 'HYBRID',
      effective_methodology: 'HYBRID',
      effective_surface_visibility: { reporting: true },
      iteration_label: null,
    },
    isLoading: false,
    error: null,
  })),
}));

// Default: no personally-hidden views (ADR-0139). Hidden-views tests override.
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: vi.fn(() => ({ user: { hidden_views: [] }, isLoading: false })),
}));

import { useProjectId } from '@/hooks/useProjectId';
import { useProject } from '@/hooks/useProject';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useShellStore } from '@/stores/shellStore';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const mockUseProjectId = useProjectId as ReturnType<typeof vi.fn>;
const mockUseProject = useProject as ReturnType<typeof vi.fn>;
const mockUseRole = useCurrentUserRole as ReturnType<typeof vi.fn>;
const mockUseCurrentUser = useCurrentUser as ReturnType<typeof vi.fn>;

function seedProject(overrides: Record<string, unknown> = {}) {
  mockUseProject.mockReturnValue({
    data: {
      id: 'proj-1',
      methodology: 'HYBRID',
      effective_methodology: 'HYBRID',
      effective_surface_visibility: { reporting: true },
      iteration_label: null,
      ...overrides,
    },
    isLoading: false,
    error: null,
  });
}

describe('BottomNav', () => {
  beforeEach(() => {
    mockUseProjectId.mockReturnValue('proj-1');
    mockUseRole.mockReturnValue({ role: 200, isLoading: false });
    mockUseCurrentUser.mockReturnValue({ user: { hidden_views: [] }, isLoading: false });
    seedProject();
    // Reset per-user mobile pins (issue 1591) between tests.
    useShellStore.setState({ pinnedMobileViews: [] });
    localStorage.clear();
  });

  it('renders null when there is no projectId', () => {
    mockUseProjectId.mockReturnValue(null);
    const { container } = renderWithRouter(<BottomNav />, {
      initialEntries: ['/projects/proj-1/overview'],
    });
    expect(container.firstChild).toBeNull();
  });

  it('renders the rail with exactly 5 slots on HYBRID (4 tabs + More)', () => {
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/board'] });
    const nav = screen.getByRole('navigation', { name: /view/i });
    const links = within(nav).getAllByRole('link');
    const moreButton = within(nav).getByRole('button', { name: /^More/ });
    expect(links).toHaveLength(4);
    expect(moreButton).toBeInTheDocument();
  });

  it('leads with Dashboard and Today as primary tabs (issue 1324)', () => {
    // ADR-0942 renamed the label and moved the view into the TRACK band on desktop, but
    // mobile order is ADR-0196's own (ANCHOR_VIEWS), not the desktop band order — so the
    // #1324 anchor guarantee is unchanged by the retaxonomy. This asserts that.
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/board'] });
    const nav = screen.getByRole('navigation', { name: /view/i });
    const links = within(nav).getAllByRole('link');
    expect(links[0]).toHaveAccessibleName(/Dashboard/i);
    expect(links[1]).toHaveAccessibleName(/Today/i);
    expect(links[0]).toHaveAttribute('href', '/projects/proj-1/overview');
  });

  it('makes Backlog reachable as a primary tab on HYBRID (issue 1464)', () => {
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/board'] });
    const nav = screen.getByRole('navigation', { name: /view/i });
    expect(within(nav).getByRole('link', { name: /Backlog/i })).toBeInTheDocument();
  });

  it('surfaces Risks and Reports via the More overflow sheet (issue 1464)', async () => {
    const user = userEvent.setup();
    renderWithRouter(<BottomNav />, {
      initialEntries: ['/projects/proj-1/board'],
    });
    // Risks/Reports are not primary — they live behind More.
    const nav = screen.getByRole('navigation', { name: /view/i });
    expect(within(nav).queryByRole('link', { name: /Risks/i })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: /Reports/i })).not.toBeInTheDocument();

    await user.click(within(nav).getByRole('button', { name: /^More/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('link', { name: /Risks/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /Reports/i })).toBeInTheDocument();
    // Settings stays reachable via the overflow (issue 539).
    expect(within(dialog).getByRole('link', { name: /Settings/i })).toBeInTheDocument();
  });

  it('drops the Settings row from the overflow for a non-admin (#2147)', async () => {
    // /projects/:id/settings bounces a user who is admin nowhere to their
    // personal notification prefs — the mobile overflow must not lead there.
    mockUseCurrentUser.mockReturnValue({
      user: { hidden_views: [], can_access_admin_settings: false },
      isLoading: false,
    });
    const user = userEvent.setup();
    renderWithRouter(<BottomNav />, {
      initialEntries: ['/projects/proj-1/board'],
    });
    const nav = screen.getByRole('navigation', { name: /view/i });
    await user.click(within(nav).getByRole('button', { name: /^More/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('link', { name: /Settings/i })).not.toBeInTheDocument();
    // The rest of the overflow still renders — only Settings is gated.
    expect(within(dialog).getByRole('link', { name: /Risks/i })).toBeInTheDocument();
  });

  it('marks the More button active when the current surface lives in the overflow (issue 539)', () => {
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/settings'] });
    const nav = screen.getByRole('navigation', { name: /view/i });
    // Settings is overflow-parked, so the More button announces it as selected.
    expect(
      within(nav).getByRole('button', { name: /More, Settings selected/i }),
    ).toBeInTheDocument();
  });

  it('keeps the More label as "Settings" on a settings sub-page, not the sub-segment', () => {
    // A settings sub-route (e.g. /settings/notifications) must still read as
    // "Settings" — the label resolves off the view key, not the trailing
    // segment (issue 539; would otherwise announce "More, view selected").
    renderWithRouter(<BottomNav />, {
      initialEntries: ['/projects/proj-1/settings/notifications'],
    });
    const nav = screen.getByRole('navigation', { name: /view/i });
    expect(
      within(nav).getByRole('button', { name: /More, Settings selected/i }),
    ).toBeInTheDocument();
  });

  it('marks the active primary tab on a nested view route (e.g. a board card)', () => {
    // Active state derives from the segment after the projectId, so a nested
    // detail route keeps its parent view highlighted (matches ViewTabs).
    renderWithRouter(<BottomNav />, {
      initialEntries: ['/projects/proj-1/board/card-42'],
    });
    const nav = screen.getByRole('navigation', { name: /view/i });
    // `^Board$` is deliberately anchored: since ADR-0942 the landing view is labelled
    // "Dashboard", which CONTAINS "board", so an unanchored /Board/i matches two links
    // and throws a strict-mode collision.
    expect(within(nav).getByRole('link', { name: /^Board$/i })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('hides the Team tab for roles below Scheduler', () => {
    mockUseRole.mockReturnValue({ role: 100, isLoading: false });
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/board'] });
    // Team must not appear as a primary tab...
    const nav = screen.getByRole('navigation', { name: /view/i });
    expect(within(nav).queryByRole('link', { name: /Team/i })).not.toBeInTheDocument();
  });

  it('respects per-user hidden_views on mobile (ADR-0139 extended to the rail)', async () => {
    mockUseCurrentUser.mockReturnValue({
      user: { hidden_views: ['product-backlog', 'risk'] },
      isLoading: false,
    });
    const user = userEvent.setup();
    renderWithRouter(<BottomNav />, {
      initialEntries: ['/projects/proj-1/board'],
    });
    const nav = screen.getByRole('navigation', { name: /view/i });
    expect(within(nav).queryByRole('link', { name: /Backlog/i })).not.toBeInTheDocument();
    // And it must not resurface in the overflow either.
    const moreButton = within(nav).queryByRole('button', { name: /^More/ });
    if (moreButton) {
      await user.click(moreButton);
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).queryByRole('link', { name: /Backlog/i })).not.toBeInTheDocument();
      expect(within(dialog).queryByRole('link', { name: /Risks/i })).not.toBeInTheDocument();
    }
  });

  it('promotes a view to a primary tab after the user pins it from the More sheet (issue 1591)', async () => {
    const user = userEvent.setup();
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/board'] });
    const nav = screen.getByRole('navigation', { name: /view/i });
    // HYBRID parks Schedule in the overflow by default — not a primary tab.
    expect(within(nav).queryByRole('link', { name: /Schedule/i })).not.toBeInTheDocument();

    await user.click(within(nav).getByRole('button', { name: /^More/ }));
    const dialog = await screen.findByRole('dialog');
    // Pin Schedule from the overflow row's pin toggle.
    await user.click(
      within(dialog).getByRole('button', { name: /^Pin Schedule to navigation bar/i }),
    );

    // Schedule is now a primary rail tab, and the store persisted the pin.
    expect(within(nav).getByRole('link', { name: /Schedule/i })).toBeInTheDocument();
    expect(useShellStore.getState().pinnedMobileViews).toContain('schedule');
  });

  it('lets the user unpin a pinned primary view from the More sheet (issue 1591)', async () => {
    useShellStore.setState({ pinnedMobileViews: ['schedule'] });
    const user = userEvent.setup();
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/board'] });
    const nav = screen.getByRole('navigation', { name: /view/i });
    // Pinned Schedule is a primary tab.
    expect(within(nav).getByRole('link', { name: /Schedule/i })).toBeInTheDocument();

    await user.click(within(nav).getByRole('button', { name: /^More/ }));
    const dialog = await screen.findByRole('dialog');
    // The "On the navigation bar" section offers an Unpin toggle for it.
    await user.click(
      within(dialog).getByRole('button', { name: /^Unpin Schedule from navigation bar/i }),
    );

    expect(useShellStore.getState().pinnedMobileViews).not.toContain('schedule');
    expect(within(nav).queryByRole('link', { name: /Schedule/i })).not.toBeInTheDocument();
  });

  it('does not offer a pin toggle for Settings (always reachable via More, issue 539)', async () => {
    const user = userEvent.setup();
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/board'] });
    const nav = screen.getByRole('navigation', { name: /view/i });
    await user.click(within(nav).getByRole('button', { name: /^More/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('link', { name: /Settings/i })).toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: /Settings to navigation bar/i }),
    ).not.toBeInTheDocument();
  });

  it('applies the configured iteration label to the Sprints entry', async () => {
    // Rename iterations to "Cycles"; the overflow Sprints row must follow.
    seedProject({ iteration_label: 'cycle' });
    const user = userEvent.setup();
    renderWithRouter(<BottomNav />, {
      initialEntries: ['/projects/proj-1/board'],
    });
    const nav = screen.getByRole('navigation', { name: /view/i });
    await user.click(within(nav).getByRole('button', { name: /^More/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('link', { name: /Cycles/i })).toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: /^Sprints$/i })).not.toBeInTheDocument();
  });
});

/**
 * Unavailable-project suppression (#3469) — the mobile counterpart of the rail's
 * project tier, and it fell into the same trap: every field degrades to a literal
 * (`effective_methodology ?? 'HYBRID'`), so on a project the caller cannot open it
 * drew a complete, working-looking tab set whose every tap re-lands on
 * "This project isn't available". `md:hidden`, so a desktop-viewport e2e cannot
 * reach it — this suite is the coverage.
 */
describe('BottomNav — project unavailable', () => {
  it.each([404, 403])('renders nothing when the project query fails with %i', (status) => {
    mockUseProject.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: { isAxiosError: true, response: { status } },
    });
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/overview'] });
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('still renders on a transient server error', () => {
    // A 500 is not "not yours" — the route keeps rendering, so the nav must too.
    mockUseProject.mockReturnValue({
      data: {
        id: 'proj-1',
        methodology: 'HYBRID',
        effective_methodology: 'HYBRID',
        effective_surface_visibility: { reporting: true },
        iteration_label: null,
      },
      isLoading: false,
      error: { isAxiosError: true, response: { status: 500 } },
    });
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/overview'] });
    expect(screen.getAllByRole('navigation').length).toBeGreaterThan(0);
  });
});

describe('BottomNav with an area off (ADR-1460)', () => {
  it('drops the Agile tabs', () => {
    areas.off = new Set(['agile']);
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/overview'] });
    expect(screen.queryByRole('link', { name: /Board/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Backlog/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Dashboard/ })).toBeInTheDocument();
    areas.off = new Set();
  });
});

describe('BottomNav rail height', () => {
  const height = () => document.documentElement.style.getPropertyValue('--bottom-bar-height');

  it('publishes it on a phone, for the fixed controls above the rail', () => {
    viewport.bp = 'sm';
    const { unmount } = renderWithRouter(<BottomNav />, {
      initialEntries: ['/projects/proj-1/board'],
    });
    expect(height()).toBe('3.5rem');
    unmount();
    expect(height()).toBe('');
  });

  it('publishes nothing where the rail is hidden', () => {
    viewport.bp = 'md';
    renderWithRouter(<BottomNav />, { initialEntries: ['/projects/proj-1/board'] });
    expect(height()).toBe('');
    viewport.bp = 'sm';
  });
});
