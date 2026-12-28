import { screen, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { Rail2 } from './Rail2';

const areas = vi.hoisted(() => ({ off: new Set<string>() }));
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
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: vi.fn(() => ({
    user: { id: '1', display_name: 'Priya Raman', initials: 'PR', landing: { path: '/me/work' } },
    isLoading: false,
  })),
}));
vi.mock('@/hooks/useNotifications', () => ({
  useUnreadNotificationCount: vi.fn(() => ({ count: 4, isLoading: false })),
}));
vi.mock('@/hooks/usePins', () => ({
  usePinned: vi.fn(() => ({
    data: [
      {
        kind: 'program',
        id: 'pm-1',
        name: 'Platform Modernization',
        code: 'pm',
        program_id: null,
        program_name: null,
        pinned_at: '',
        position: null,
      },
      {
        kind: 'project',
        id: 'pr-1',
        name: 'Atlas Migration',
        code: null,
        program_id: 'pm-1',
        program_name: 'Platform Modernization',
        pinned_at: '',
        position: null,
      },
    ],
  })),
}));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: vi.fn(() => undefined) }));
vi.mock('@/hooks/useProgramId', () => ({ useProgramId: vi.fn(() => undefined) }));
vi.mock('@/hooks/usePrograms', () => ({ usePrograms: vi.fn(() => ({ data: [] })) }));
vi.mock('@/hooks/useProjects', () => ({ useProjects: vi.fn(() => ({ data: [] })) }));
// The identity control is the v1 UserMenu, tested on its own; keep it inert here.
vi.mock('@/features/shell/UserMenu', () => ({
  UserMenu: () => <button type="button">Account</button>,
}));

import { useProjectId } from '@/hooks/useProjectId';
import { usePinned } from '@/hooks/usePins';

const mockUseProjectId = useProjectId as ReturnType<typeof vi.fn>;
const mockUsePinned = usePinned as unknown as {
  (): { data: unknown[] };
  mockReturnValueOnce: (v: { data: unknown[] }) => void;
};

describe('Rail2', () => {
  beforeEach(() => {
    mockUseProjectId.mockReturnValue(undefined);
  });

  it('renders the five global destinations off a program, with the unread count on Inbox', () => {
    renderWithRouter(<Rail2 collapsed={false} canExpand />, { initialEntries: ['/me/work'] });
    const nav = screen.getByRole('navigation', { name: 'Destinations' });
    const names = within(nav)
      .getAllByRole('link')
      .map((a) => a.textContent?.replace(/unread: /, '').trim());
    expect(names).toEqual(['Home', 'Inbox4', 'Work', 'People', 'Agents']);
    expect(within(nav).getByRole('link', { name: /Home/ })).toHaveAttribute('aria-current', 'true');
    expect(within(nav).getByRole('link', { name: /Inbox/ })).not.toHaveAttribute('aria-current');
  });

  it('always lands Agents on the workspace page, even inside a program (#4757)', () => {
    mockUseProjectId.mockReturnValue('pr-1');
    renderWithRouter(<Rail2 collapsed={false} canExpand />, {
      initialEntries: ['/projects/pr-1/schedule'],
    });
    const nav = screen.getByRole('navigation', { name: 'Destinations' });
    expect(within(nav).getByRole('link', { name: 'Agents' })).toHaveAttribute('href', '/agents');
    expect(within(nav).getByRole('link', { name: 'Work' })).toHaveAttribute('aria-current', 'true');
  });

  it('lists pins under the destinations and lights the one in context', () => {
    mockUseProjectId.mockReturnValue('pr-1');
    renderWithRouter(<Rail2 collapsed={false} canExpand />, {
      initialEntries: ['/projects/pr-1/overview'],
    });
    const pinned = screen.getByRole('navigation', { name: 'Pinned' });
    expect(within(pinned).getByRole('link', { name: 'Platform Modernization' })).toHaveAttribute(
      'href',
      '/programs/pm/overview',
    );
    expect(within(pinned).getByRole('link', { name: 'Atlas Migration' })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });

  it('shows pins in the server order, kinds mixed, and links to where they are arranged', () => {
    const { data } = mockUsePinned();
    mockUsePinned.mockReturnValueOnce({ data: [...data].reverse() });
    renderWithRouter(<Rail2 collapsed={false} canExpand />, { initialEntries: ['/me/work'] });
    const pinned = screen.getByRole('navigation', { name: 'Pinned' });
    const links = within(pinned).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/work?arrange=pins',
      '/projects/pr-1',
      '/programs/pm/overview',
    ]);
    expect(links[0]).toHaveAccessibleName('Arrange pins');
  });

  it('collapsed: keeps every label in the DOM as sr-only, hides pins, and turns Work into the flyout trigger', () => {
    renderWithRouter(<Rail2 collapsed canExpand />, { initialEntries: ['/me/work'] });
    expect(screen.getByRole('complementary', { name: 'Primary navigation' })).toHaveAttribute(
      'data-collapsed',
      'true',
    );
    const nav = screen.getByRole('navigation', { name: 'Destinations' });
    const home = within(nav).getByRole('link', { name: 'Home' });
    expect(within(home).getByText('Home')).toHaveClass('sr-only');
    expect(within(nav).getByRole('link', { name: 'Work' })).toHaveAttribute(
      'aria-haspopup',
      'dialog',
    );
    expect(screen.queryByRole('navigation', { name: 'Pinned' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Expand navigation' })).toBeInTheDocument();
  });

  it('carries no health dots and no settings gear — the two things the rail no longer does', () => {
    renderWithRouter(<Rail2 collapsed={false} canExpand />, { initialEntries: ['/me/work'] });
    expect(screen.queryByRole('link', { name: /settings/i })).toBeNull();
    expect(screen.queryByText(/on track|at risk|critical/i)).toBeNull();
  });

  it('hides the Expand control when the width, not the person, collapsed the rail', () => {
    renderWithRouter(<Rail2 collapsed canExpand={false} />, { initialEntries: ['/me/work'] });
    expect(screen.queryByRole('button', { name: 'Expand navigation' })).toBeNull();
  });
});

describe('Rail2 with an area off (ADR-1460)', () => {
  it('drops the People destination while Resources is off', () => {
    areas.off = new Set(['resources']);
    renderWithRouter(<Rail2 collapsed={false} canExpand />, { initialEntries: ['/me/work'] });
    const nav = screen.getByRole('navigation', { name: 'Destinations' });
    expect(within(nav).queryByRole('link', { name: 'People' })).not.toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Agents' })).toBeInTheDocument();
    areas.off = new Set();
  });
});
