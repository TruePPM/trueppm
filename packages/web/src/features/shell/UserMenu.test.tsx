import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, within } from '@testing-library/react';
import { renderWithRouter } from '@/test/utils';
import { UserMenu } from './UserMenu';
import { FOCUSABLE_SELECTOR } from '@/hooks/useFocusTrap';
import { auditDialogsAfterEach } from '@/test/a11y';

// The getting-started checklist (#1413) has its own suite; stub it so this
// shell suite needs no QueryClient for a panel it does not exercise.
vi.mock('@/features/shell/gettingStarted/GettingStartedMenuRow', () => ({
  GettingStartedMenuRow: () => <div data-testid="getting-started-menu-row" />,
}));

auditDialogsAfterEach();

// ---------------------------------------------------------------------------
// vi.hoisted() — runs before vi.mock hoisting, so these values are available
// inside the factory closures without TDZ errors.
// ---------------------------------------------------------------------------

const { mockClearTokens, mockQueryClientClear, mockPurgePwa, mockSetTheme, mockUserResult } =
  vi.hoisted(() => {
    const mockClearTokens = vi.fn();
    const mockQueryClientClear = vi.fn();
    const mockPurgePwa = vi.fn(() => Promise.resolve());
    const mockSetTheme = vi.fn();

    const mockUserResult = {
      value: {
        user: {
          id: '1',
          username: 'sarah',
          display_name: 'Sarah Chen',
          initials: 'SC',
          email: 'sarah@example.com',
        } as
          | {
              id: string;
              username: string;
              display_name: string;
              initials: string;
              email: string;
              can_access_admin_settings?: boolean;
              workspace_role?: number | null;
            }
          | undefined,
        isLoading: false,
      },
    };

    return { mockClearTokens, mockQueryClientClear, mockPurgePwa, mockSetTheme, mockUserResult };
  });

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => mockUserResult.value,
}));

vi.mock('@/stores/authStore', () => ({
  useAuthStore: (selector: (s: { clearTokens: () => void }) => unknown) =>
    selector({ clearTokens: mockClearTokens }),
}));

vi.mock('@/lib/queryClient', () => ({
  queryClient: { clear: mockQueryClientClear },
  // api/client.ts registers a listener at import time; the menu never fires it.
  onUserDataCleared: vi.fn(),
  clearUserData: vi.fn(),
}));

vi.mock('@/lib/pwa/pwaStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pwa/pwaStore')>()),
  purgePwaUserData: mockPurgePwa,
}));

vi.mock('@/stores/themeStore', () => ({
  useThemeStore: (selector: (s: { theme: string; setTheme: (t: string) => void }) => unknown) =>
    selector({ theme: 'light', setTheme: mockSetTheme }),
}));

// Mock useNavigate to avoid react-router AbortSignal cross-realm errors in JSDOM.
const mockNavigate = vi.fn();
vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();
  return { ...actual, useNavigate: () => mockNavigate };
});

// The wildcard test route never populates the `:projectId` param, so mock the
// hook. Defaults to undefined (no project in context) to preserve the existing
// tests; the #2147 tests below set it to bring a project into scope.
const mockUseProjectId = vi.fn<() => string | undefined>(() => undefined);
vi.mock('@/hooks/useProjectId', () => ({
  useProjectId: () => mockUseProjectId(),
}));

const mockOffPaths = new Set<string>();
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({ isPathOff: (path: string) => mockOffPaths.has(path) }),
}));

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function openMenu() {
  const chips = screen.getAllByRole('button', { name: /account/i });
  fireEvent.click(chips[0]);
}

function resetUser() {
  mockUserResult.value = {
    user: {
      id: '1',
      username: 'sarah',
      display_name: 'Sarah Chen',
      initials: 'SC',
      email: 'sarah@example.com',
    },
    isLoading: false,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('UserMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUser();
    // clearAllMocks wipes call history but not the implementation, so restore
    // the default "no project in context" between tests.
    mockUseProjectId.mockReturnValue(undefined);
    mockOffPaths.clear();
  });

  it('renders initials "SC" in the avatar chip', () => {
    renderWithRouter(<UserMenu />);
    const chips = screen.getAllByRole('button', { name: /account/i });
    expect(chips[0].textContent).toBe('SC');
  });

  it('the chip self-identifies: accessible name and tooltip include the user (#1792)', () => {
    renderWithRouter(<UserMenu />);
    const chips = screen.getAllByRole('button', { name: 'Account — Sarah Chen' });
    expect(chips.length).toBeGreaterThan(0);
    expect(chips[0].getAttribute('title')).toBe('Account — Sarah Chen');
  });

  it('puts the getting-started re-open row directly above Keyboard shortcuts (#1413 D6)', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // Both the desktop and the mobile variant render in JSDOM; each must agree.
    const rows = screen.getAllByTestId('getting-started-menu-row');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const next = row.nextElementSibling;
      expect(next).not.toBeNull();
      expect(next).toHaveTextContent('Keyboard shortcuts');
    }
  });

  it('click chip → dropdown content is visible (shows display name)', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // Both desktop and mobile variants render in JSDOM (CSS media queries not applied).
    const matches = screen.getAllByText('Sarah Chen');
    expect(matches.length).toBeGreaterThan(0);
  });

  it('click outside (backdrop) → mobile bottom-sheet closes', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // Verify content is visible (both desktop + mobile render in JSDOM).
    expect(screen.getAllByText('Sarah Chen').length).toBeGreaterThan(0);
    // Click the mobile backdrop (fixed inset-0 z-40 aria-hidden div).
    const backdrop = document.querySelector('.fixed.inset-0.z-40[aria-hidden="true"]');
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop!);
    // After close, no "Sarah Chen" text should remain in the DOM.
    expect(screen.queryByText('Sarah Chen')).toBeNull();
  });

  it('Escape key → dropdown closes', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    expect(screen.getAllByText('Sarah Chen').length).toBeGreaterThan(0);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('Sarah Chen')).toBeNull();
  });

  it('the desktop dropdown is a non-modal dialog, not a menu (#2167)', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // The desktop surface holds heterogeneous controls (theme/view toggle groups),
    // so it must be a dialog — a role="menu" advertised an arrow-roving keyboard
    // model it never implemented and made its non-menuitem children invalid.
    const dropdown = screen.getByTestId('user-menu-dropdown');
    expect(dropdown).toHaveAttribute('role', 'dialog');
    expect(dropdown).toHaveAttribute('aria-modal', 'false');
    expect(dropdown).toHaveAttribute('aria-label', 'User menu');
    // No row still claims the menuitem role anywhere in the tree.
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
  });

  it('the avatar chip advertises aria-haspopup="dialog" (#2167)', () => {
    renderWithRouter(<UserMenu />);
    const chips = screen.getAllByRole('button', { name: /account/i });
    expect(chips[0]).toHaveAttribute('aria-haspopup', 'dialog');
  });

  it('seats focus inside the desktop dropdown on open (WCAG 2.4.3, rule 260, #2167)', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    const dropdown = screen.getByTestId('user-menu-dropdown');
    // Focus must move into the dropdown (the old role="menu" never seated it).
    expect(dropdown.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('clamps the dropdown to the viewport instead of clipping when the trigger sits near the right edge (#3704)', () => {
    // The old `right-0` CSS anchor never accounted for available room, so a
    // trigger near the right edge of a narrow window rendered the dropdown
    // with its right edge pushed past the viewport — clipped by the
    // viewport/clipping ancestor.
    vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 1000,
      y: 10,
      top: 10,
      bottom: 38,
      left: 1000,
      right: 1032,
      width: 32,
      height: 28,
      toJSON: () => {},
    } as DOMRect);
    renderWithRouter(<UserMenu />);
    openMenu();
    const dropdown = screen.getByTestId('user-menu-dropdown');
    const left = Number.parseFloat(dropdown.style.left);
    // rect.right (1032) - width (256) = 776, comfortably inside the default
    // 1024px jsdom viewport — the clamp only engages once it would not be.
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + 256).toBeLessThanOrEqual(1024);
  });

  it('does not portal the desktop dropdown when the viewport is mobile-width (#3704)', () => {
    // A portaled element is no longer hidden by its ancestor's `hidden
    // md:block` CSS, so opening the mobile sheet must not ALSO pop the
    // desktop dropdown into `document.body` on top of it.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    renderWithRouter(<UserMenu />);
    openMenu();
    expect(screen.queryByTestId('user-menu-dropdown')).toBeNull();
    expect(screen.getByTestId('user-menu-sheet')).toBeInTheDocument();
  });

  it('renders the "My Work" item linking to /me/work', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // Both desktop + mobile variants render in JSDOM (CSS media queries not applied).
    const items = screen.getAllByRole('link', { name: /my work/i });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].getAttribute('href')).toBe('/me/work');
  });

  it('links the Timesheet, and leaves it out when the area is off', () => {
    const view = renderWithRouter(<UserMenu />);
    openMenu();
    expect(screen.getAllByRole('link', { name: 'Timesheet' })[0]).toHaveAttribute(
      'href',
      '/me/timesheet',
    );
    view.unmount();

    mockOffPaths.add('/me/timesheet');
    renderWithRouter(<UserMenu />);
    openMenu();
    expect(screen.queryByRole('link', { name: 'Timesheet' })).not.toBeInTheDocument();
  });

  it('renders a durable "Trash" item linking to /settings/trash for a non-workspace-admin (#2184)', () => {
    // The #2012 profile: a project admin who is a plain workspace member — no
    // "Workspace settings" row, so the workspace-rail Trash link is unreachable.
    // The UserMenu Trash entry is their only in-product path to restore a deleted
    // project.
    mockUserResult.value = {
      user: {
        id: '1',
        username: 'sarah',
        display_name: 'Sarah Chen',
        initials: 'SC',
        email: 'sarah@example.com',
        can_access_admin_settings: true,
        workspace_role: 100,
      },
      isLoading: false,
    };
    renderWithRouter(<UserMenu />);
    openMenu();
    expect(screen.queryByRole('link', { name: /workspace settings/i })).toBeNull();
    const items = screen.getAllByRole('link', { name: /^Trash$/i });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].getAttribute('href')).toBe('/settings/trash');
  });

  it('renders the "General" item linking to /me/settings/general (ADR-0129, #1181)', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // Both desktop + mobile variants render in JSDOM.
    const items = screen.getAllByRole('link', { name: /^General$/i });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].getAttribute('href')).toBe('/me/settings/general');
  });

  it('workspace admin → renders "Workspace settings" linking to /settings#members (#2033)', () => {
    mockUserResult.value = {
      user: {
        id: '1',
        username: 'sarah',
        display_name: 'Sarah Chen',
        initials: 'SC',
        email: 'sarah@example.com',
        can_access_admin_settings: true,
        // WorkspaceRole.ADMIN — the threshold RequireWorkspaceAdmin enforces (#2012).
        workspace_role: 300,
      },
      isLoading: false,
    };
    renderWithRouter(<UserMenu />);
    openMenu();
    // Both desktop + mobile variants render in JSDOM.
    const items = screen.getAllByRole('link', { name: /workspace settings/i });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].getAttribute('href')).toBe('/settings#members');
  });

  it('project-admin who is a plain workspace member → no "Workspace settings" row (RequireWorkspaceAdmin would bounce them, #2012)', () => {
    mockUserResult.value = {
      user: {
        id: '1',
        username: 'sarah',
        display_name: 'Sarah Chen',
        initials: 'SC',
        email: 'sarah@example.com',
        // can_access_admin_settings is true (admin of some project) but the
        // workspace role is below ADMIN — the exact #2012 profile.
        can_access_admin_settings: true,
        workspace_role: 100,
      },
      isLoading: false,
    };
    renderWithRouter(<UserMenu />);
    openMenu();
    expect(screen.queryByRole('link', { name: /workspace settings/i })).toBeNull();
  });

  it('project in context + admin → renders "Project settings" linking to the members section (#2147)', () => {
    mockUseProjectId.mockReturnValue('proj-1');
    mockUserResult.value = {
      user: {
        id: '1',
        username: 'sarah',
        display_name: 'Sarah Chen',
        initials: 'SC',
        email: 'sarah@example.com',
        can_access_admin_settings: true,
      },
      isLoading: false,
    };
    renderWithRouter(<UserMenu />);
    openMenu();
    const items = screen.getAllByRole('link', { name: /project settings/i });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].getAttribute('href')).toBe('/projects/proj-1/settings/members');
  });

  it('project in context + non-admin → "Project settings" row lands on the section they can read (#2971)', () => {
    mockUseProjectId.mockReturnValue('proj-1');
    mockUserResult.value = {
      user: {
        id: '1',
        username: 'sarah',
        display_name: 'Sarah Chen',
        initials: 'SC',
        email: 'sarah@example.com',
        can_access_admin_settings: false,
      },
      isLoading: false,
    };
    renderWithRouter(<UserMenu />);
    openMenu();
    // The row used to be hidden entirely (#2147), because RequireAdminSettings
    // would have bounced a non-admin to personal notification prefs. Since #2971
    // the project settings route admits them and renders a reduced member rail, so
    // hiding the row would now be hiding a page they can use. The destination
    // differs, though — #members is an admin section, and sending them to an anchor
    // that is not on their page would land them at the top of a one-row rail with
    // no explanation.
    const items = screen.getAllByRole('link', { name: /project settings/i });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].getAttribute('href')).toBe('/projects/proj-1/settings#template-divergence');
  });

  it('groups personal settings under a "Personal" header (design §10, #1804)', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // Both desktop + mobile variants render in JSDOM.
    const groups = screen.getAllByRole('group', { name: 'Personal' });
    expect(groups.length).toBeGreaterThan(0);
    const items = within(groups[0]).getAllByRole('link');
    expect(items.map((i) => i.textContent)).toEqual([
      'General',
      'Notifications',
      'Connected accounts',
      'Personal access tokens',
    ]);
  });

  it('click "Sign out" → calls clearTokens(), queryClient.clear() and purges the PWA copy', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // JSDOM renders both desktop and mobile variants — use the first match.
    const signOutBtns = screen.getAllByRole('button', { name: /sign out/i });
    fireEvent.click(signOutBtns[0]);
    expect(mockClearTokens).toHaveBeenCalledOnce();
    expect(mockQueryClientClear).toHaveBeenCalledOnce();
    // ADR-1523 §4: the saved My Work copy is the signed-out user's.
    expect(mockPurgePwa).toHaveBeenCalledOnce();
  });

  it('loading state → avatar shows skeleton with animate-pulse (no initials text)', () => {
    mockUserResult.value = { user: undefined, isLoading: true };
    renderWithRouter(<UserMenu />);
    const chips = screen.getAllByRole('button', { name: /account/i });
    expect(chips[0].className).toContain('animate-pulse');
    expect(chips[0].textContent).toBe('');
  });

  it('error state (isLoading false, user undefined) → neutral "··", never "?" (#1792)', () => {
    mockUserResult.value = { user: undefined, isLoading: false };
    renderWithRouter(<UserMenu />);
    const chips = screen.getAllByRole('button', { name: 'Account' });
    expect(chips[0].textContent).toBe('··');
    expect(chips[0].textContent).not.toContain('?');
  });

  it('email-only user → initials + accessible name derive from the email local-part (#1792)', () => {
    mockUserResult.value = {
      user: {
        id: '1',
        username: '',
        display_name: '',
        initials: '',
        email: 'kelly.hair@example.com',
      },
      isLoading: false,
    };
    renderWithRouter(<UserMenu />);
    const chips = screen.getAllByRole('button', { name: 'Account — kelly.hair' });
    expect(chips[0].textContent).toBe('KH');
  });

  it('theme toggle: clicking "Dark" calls setTheme("dark")', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    // JSDOM renders both desktop and mobile variants — use the first Dark mode button.
    const darkBtns = screen.getAllByRole('button', { name: /dark mode/i });
    fireEvent.click(darkBtns[0]);
    expect(mockSetTheme).toHaveBeenCalledWith('dark');
  });

  it('pointerdown on a control inside the mobile sheet does not close the menu (#1679)', () => {
    // Regression: the document "click outside to close" handler only recognized
    // the desktop dropdown (menuRef) as inside — a pointerdown inside the mobile
    // bottom sheet was misclassified as an outside click, closed the sheet on
    // pointerdown, and the control's click never fired. Result: the mobile theme
    // switcher did nothing while the identical desktop dropdown worked. A plain
    // fireEvent.click (the existing test above) never dispatches the pointerdown,
    // so it did not catch this — the real pointer sequence must be simulated.
    renderWithRouter(<UserMenu />);
    openMenu();
    const sheet = screen.getByTestId('user-menu-sheet');
    const darkBtn = within(sheet).getByRole('button', { name: /dark mode/i });

    fireEvent.pointerDown(darkBtn);
    // The sheet must still be open after pointerdown lands on one of its controls.
    expect(screen.getByTestId('user-menu-sheet')).toBeInTheDocument();

    fireEvent.click(darkBtn);
    expect(mockSetTheme).toHaveBeenCalledWith('dark');
  });

  // Both surfaces are now role="dialog" (the desktop dropdown became a non-modal
  // dialog in #2167), so JSDOM renders two dialogs named "User menu" — target the
  // modal mobile sheet by its data-testid instead of getByRole('dialog').
  // The trap's own selector (#3208) — a hand-copied literal here would go on
  // passing after the shared one is corrected, testing a string nothing uses.
  const TRAP_FOCUSABLES = FOCUSABLE_SELECTOR;

  it('traps Tab focus inside the mobile bottom sheet (Tab from last → first)', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    const sheet = screen.getByTestId('user-menu-sheet');
    const focusables = sheet.querySelectorAll<HTMLElement>(TRAP_FOCUSABLES);
    const last = focusables[focusables.length - 1];
    last.focus();
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(focusables[0]);
  });

  it('traps Shift+Tab focus inside the mobile bottom sheet (Shift+Tab from first → last)', () => {
    renderWithRouter(<UserMenu />);
    openMenu();
    const sheet = screen.getByTestId('user-menu-sheet');
    const focusables = sheet.querySelectorAll<HTMLElement>(TRAP_FOCUSABLES);
    const first = focusables[0];
    first.focus();
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);
  });
});
