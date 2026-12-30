import { useState, useEffect, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { NavLink, useNavigate } from 'react-router';
import { useWorkspaceSettings } from '@/features/settings/hooks/useWorkspaceSettings';
import { useFeedbackStore } from '@/stores/feedbackStore';
import { useAuthStore } from '@/stores/authStore';
import { apiClient } from '@/api/client';
import { queryClient } from '@/lib/queryClient';
import { purgePwaUserData } from '@/lib/pwa/pwaStore';
import { useLastTaskStore } from '@/stores/lastTaskStore';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { WORKSPACE_ADMIN_ROLE } from '@/hooks/useIsWorkspaceAdmin';
import { initialsForUser, labelForUser, accountAccessibleName } from '@/lib/userIdentity';
import { useProjectId } from '@/hooks/useProjectId';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { getFocusable, useFocusTrap } from '@/hooks/useFocusTrap';
import { ThemeToggle } from '@/components/ThemeToggle';
import { RoleContextMenuRow } from '@/features/shell/RoleContextMenuRow';
import { useShortcutsModalStore } from '@/stores/shortcutsModalStore';
import { GettingStartedMenuRow } from '@/features/shell/gettingStarted/GettingStartedMenuRow';
import { ShellSwitchMenuRow } from '@/features/shell/ShellSwitchMenuRow';
import { useIntentPrefetch } from '@/hooks/useIntentPrefetch';
import { prefetch } from '@/hooks/destinationPrefetch';

// ---------------------------------------------------------------------------
// Menu content — shared between desktop dropdown and mobile bottom sheet
// ---------------------------------------------------------------------------

interface MenuContentProps {
  /** Derived initials for the header avatar (never "?"; see lib/userIdentity). */
  initials: string;
  displayName: string;
  email: string | undefined;
  onSignOut: () => void;
  onOpenShortcuts: () => void;
  /** Opens the feedback dialog (#2392); absent when the operator disabled it. */
  onOpenFeedback?: () => void;
  /** Shell v2's rail passes it: that shell has no top-bar Log time button. */
  onLogTime?: () => void;
  onClose: () => void;
  /** true for mobile bottom sheet (52px row height); false for desktop (36px). */
  isMobile: boolean;
  /** When set, renders a "Project settings" link in the menu. */
  projectId: string | undefined;
  /** When true, the "Project settings" link is shown. Gated on the same
   *  `can_access_admin_settings` predicate as the RequireAdminSettings route guard
   *  so the row never leads to a page the guard bounces the user away from (#2147). */
  canAccessProjectSettings: boolean;
  /** When true, renders a "Workspace settings" link in the menu. Gated on
   *  workspace-admin (not any project-admin) so the row never leads to a page the
   *  RequireWorkspaceAdmin route guard would bounce the user away from (#2012). */
  canAccessWorkspaceSettings: boolean;
  /** False when the workspace has the time and cost area off (ADR-1460). */
  showTimesheet: boolean;
}

function MenuContent({
  initials,
  displayName,
  email,
  onSignOut,
  onOpenShortcuts,
  onOpenFeedback,
  onLogTime,
  onClose,
  isMobile,
  projectId,
  canAccessProjectSettings,
  canAccessWorkspaceSettings,
  showTimesheet,
}: MenuContentProps) {
  const intent = useIntentPrefetch();
  const rowBase = isMobile
    ? 'flex items-center px-4 min-h-[52px]'
    : 'flex items-center px-4 min-h-[36px]';

  const rowInteractive = [
    rowBase,
    'hover:bg-chrome-surface-raised',
    'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:ring-offset-chrome-surface',
  ].join(' ');

  return (
    <>
      {/* Header: avatar + display name + email */}
      <div className={`${rowBase} gap-3`}>
        <span
          className="flex-shrink-0 w-7 h-7 rounded-full bg-brand-primary text-neutral-text-inverse text-xs font-semibold flex items-center justify-center"
          aria-hidden="true"
        >
          {initials}
        </span>
        <div className="flex flex-col min-w-0">
          <span className="text-sm font-semibold text-neutral-text-primary truncate leading-tight">
            {displayName}
          </span>
          <span className="tppm-mono text-xs text-neutral-text-secondary truncate leading-tight">
            {email ?? ''}
          </span>
        </div>
      </div>

      {/* Theme row */}
      <div className={`${rowBase} justify-between`}>
        <span className="text-sm text-neutral-text-primary">Theme</span>
        <ThemeToggle isMobile={isMobile} />
      </div>

      {/* View focus — role-context lens switcher (issue 1263, ADR-0162). Presentation
          only; never changes access. Same plain-row pattern as Theme. */}
      <RoleContextMenuRow isMobile={isMobile} />

      {/* My Work — cross-project contributor surface (#499, ADR-0065 Gap 2).
          Placed above project-scoped items so it's reachable without a project. */}
      <NavLink
        to="/me/work"
        onClick={onClose}
        {...intent(prefetch.myWork)}
        className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
      >
        My Work
      </NavLink>

      {/* The new shell's rail has no Timesheet item, so this is its menu route (#4758). */}
      {showTimesheet && (
        <NavLink
          to="/me/timesheet"
          onClick={onClose}
          className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
        >
          Timesheet
        </NavLink>
      )}

      {/* Project settings — shown whenever a project is in context (#2971). It
          used to be additionally gated on `canAccessProjectSettings`, because
          `RequireAdminSettings` would have bounced a non-admin to personal
          notification prefs (#2147). The project settings route no longer bounces
          them: it renders a reduced member rail carrying the sections a non-admin
          may read. The destination differs, though — #members is an admin section
          and would scroll a member to an anchor that is not on their page. */}
      {projectId && (
        <NavLink
          to={
            canAccessProjectSettings
              ? `/projects/${projectId}/settings/members`
              : `/projects/${projectId}/settings#template-divergence`
          }
          onClick={onClose}
          className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
        >
          Project settings
        </NavLink>
      )}

      {/* Workspace settings — the ONLY always-available nav entry to /settings
          (members + invites, calendars, email, SSO). Gated on workspace-admin,
          the same threshold RequireWorkspaceAdmin enforces on the route (#2012),
          so the row never leads somewhere the user would be redirected away from
          (#2033). Lands on #members: inviting the team is the primary
          getting-started action for a fresh workspace. */}
      {canAccessWorkspaceSettings && (
        <NavLink
          to="/settings#members"
          onClick={onClose}
          {...intent(prefetch.workspaceSettings)}
          className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
        >
          Workspace settings
        </NavLink>
      )}

      {/* Trash — recoverable soft-deleted projects (issue 2184). The only other
          link lives in the workspace-settings rail, which is admin-gated, so a
          project owner who is NOT a workspace admin had no in-product path to
          restore a project they deleted. This row is always available (the route
          itself allows any member; Restore stays Owner-gated by the API), giving a
          durable path beyond the ephemeral "Undo" toast. */}
      <NavLink
        to="/settings/trash"
        onClick={onClose}
        className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
      >
        Trash
      </NavLink>

      {/* Personal settings group (design §10 interim step, #1804): a visible
          "Personal" header so the personal-scope settings entries read as a
          set, distinct from the project-scoped row above. */}
      <div role="group" aria-label="Personal">
        <div
          className="px-4 pt-2 pb-1 text-xs font-semibold uppercase tracking-[.06em] text-neutral-text-secondary"
          aria-hidden="true"
        >
          Personal
        </div>

        {/* General preferences — default landing screen (ADR-0129).
            Placed directly above Notifications. */}
        <NavLink
          to="/me/settings/general"
          onClick={onClose}
          className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
        >
          General
        </NavLink>

        {/* Notifications row */}
        <NavLink
          to="/me/settings/notifications"
          onClick={onClose}
          {...intent(prefetch.notificationPreferences)}
          className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
        >
          Notifications
        </NavLink>

        {/* Connected accounts row (#2023) — kept in the same order as the
            /me/settings subnav so the two surfaces agree. */}
        <NavLink
          to="/me/settings/connected-accounts"
          onClick={onClose}
          className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
        >
          Connected accounts
        </NavLink>

        {/* Personal access tokens row (issue 648) */}
        <NavLink
          to="/me/settings/api-tokens"
          onClick={onClose}
          className={`${rowInteractive} text-sm text-neutral-text-primary no-underline`}
        >
          Personal access tokens
        </NavLink>
      </div>

      {/* Getting started re-open (#1413 D6) — directly above Keyboard shortcuts,
          the same "using the app" register. Renders nothing for a non-admin or a
          zero-project workspace (#3272, #3134 T7), and nothing where no checklist
          can show: a phone route other than My Work (D7), or, in shell v2, any
          route other than `/home`. */}
      <GettingStartedMenuRow onClose={onClose} className={rowInteractive} />

      {onLogTime && (
        <button
          type="button"
          onClick={() => {
            onClose();
            onLogTime();
          }}
          className={`${rowInteractive} w-full text-left text-sm text-neutral-text-primary`}
        >
          Log time…
        </button>
      )}

      {/* Keyboard shortcuts row */}
      <button
        type="button"
        onClick={() => {
          onClose();
          onOpenShortcuts();
        }}
        className={`${rowInteractive} w-full text-left text-sm text-neutral-text-primary`}
      >
        Keyboard shortcuts
      </button>

      {/* The way between the two shells, in both of them, while v1 exists (ADR-1774). */}
      <ShellSwitchMenuRow onClose={onClose} className={rowInteractive} />

      {/* Report a bug / send feedback (#2392) — grouped with the other help
          affordances. Omitted entirely when the operator disabled it, rather
          than shown disabled: a locked-down install should not advertise a
          route it has closed. */}
      {onOpenFeedback && (
        <button
          type="button"
          onClick={() => {
            onClose();
            onOpenFeedback();
          }}
          className={`${rowInteractive} w-full text-left text-sm text-neutral-text-primary`}
        >
          Report a bug
        </button>
      )}

      {/* Divider */}
      <div className="mx-4 border-t border-neutral-border" aria-hidden="true" />

      {/* Sign out row */}
      <button
        type="button"
        onClick={onSignOut}
        className={[
          rowInteractive,
          'w-full text-left text-sm text-neutral-text-primary',
          'hover:text-semantic-critical hover:bg-semantic-critical/5',
        ].join(' ')}
      >
        Sign out
      </button>
    </>
  );
}

// ---------------------------------------------------------------------------
// Avatar chip — the trigger button
// ---------------------------------------------------------------------------

interface AvatarChipProps {
  /** Derived initials — always a real value, never "?" (see lib/userIdentity). */
  initials: string;
  /** Accessible name + tooltip, e.g. "Account — Kelly Hair", so the chip
   *  self-identifies as the account home instead of a generic "User menu". */
  accessibleName: string;
  isLoading: boolean;
  isOpen: boolean;
  onClick: () => void;
  /** A plain ref, or a callback for a caller merging it onto a second ref
   *  (the desktop trigger also feeds the anchored-popover hook's own ref). */
  buttonRef: RefObject<HTMLButtonElement | null> | ((node: HTMLButtonElement | null) => void);
}

function AvatarChip({
  initials,
  accessibleName,
  isLoading,
  isOpen,
  onClick,
  buttonRef,
}: AvatarChipProps) {
  if (isLoading) {
    return (
      <button
        ref={buttonRef}
        type="button"
        aria-label="Account"
        aria-haspopup="dialog"
        data-account-menu-trigger=""
        aria-expanded={isOpen}
        onClick={onClick}
        className="motion-safe:animate-pulse bg-brand-primary/30 rounded-full w-8 h-8 focus:outline-none focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-brand-primary"
      />
    );
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={accessibleName}
      title={accessibleName}
      aria-haspopup="dialog"
      data-account-menu-trigger=""
      aria-expanded={isOpen}
      onClick={onClick}
      className={[
        // 32px filled avatar; on touch (< md) a transparent pseudo-element extends
        // the tap area to 44px (WCAG 2.5.5, rule 5/247) without enlarging the disc.
        'relative w-8 h-8 rounded-full flex items-center justify-center text-xs font-semibold',
        "max-md:before:absolute max-md:before:content-[''] max-md:before:-inset-[6px]",
        'focus:outline-none focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-brand-primary',
        'bg-brand-primary text-neutral-text-inverse',
      ].join(' ')}
    >
      {initials}
    </button>
  );
}

// ---------------------------------------------------------------------------
// UserMenu — top-level exported component
// ---------------------------------------------------------------------------

export function UserMenu({ onLogTime }: { onLogTime?: () => void } = {}) {
  const [isOpen, setIsOpen] = useState(false);
  // The keyboard-shortcuts modal is a single shell-level instance (#2058);
  // opening it just flips the shared store, so the modal survives this menu's
  // close() and is also reachable via the global `?` hotkey.
  const openShortcutsModal = useShortcutsModalStore((s) => s.openModal);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // The desktop dropdown is positioned via `useAnchoredPopover` (rule 260):
  // portaled to `document.body`, `position: fixed`, flipped/clamped against
  // the viewport. The old in-flow `absolute top-full right-0` never escaped a
  // clipping ancestor and never accounted for the viewport, so a narrow window
  // clipped the menu's content instead of flipping/clamping (#3704). Only the
  // desktop dropdown needs this — the mobile bottom sheet is already
  // `fixed inset-x-0`, spans the full width, and cannot clip horizontally.
  //
  // Gated on `!isMobile` too: the desktop block's `hidden md:block` ancestor
  // used to hide the (still-rendered) dropdown from mobile via CSS, but a
  // portaled element is no longer a descendant of that ancestor — without
  // this gate, opening the mobile sheet would also pop the desktop dropdown
  // into `document.body` on top of it (rule 211's dual-render hazard, reached
  // by portaling rather than by a second interactive control).
  const isMobile = useBreakpoint() === 'sm';
  const {
    triggerRef: popoverTriggerRef,
    popoverRef,
    popoverStyle,
  } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>({
    open: isOpen && !isMobile,
    width: 256,
    estimatedHeight: 480,
    align: 'right',
  });
  // Mobile bottom sheet is a modal dialog (role="dialog" aria-modal="true"): trap
  // Tab/Shift+Tab inside it and land focus on its first control on open so a
  // keyboard user can't tab out into the obscured app behind it (WCAG 2.4.3 /
  // 2.1.2). Escape is handled by the existing document listener below, which also
  // restores focus to the trigger, so no onEscape is passed here. The desktop
  // dropdown is a NON-modal role="dialog" (#2167) — the app behind stays live, so
  // it is deliberately not trapped; it seats focus via the effect below instead.
  const sheetRef = useFocusTrap<HTMLDivElement>(isOpen);
  const navigate = useNavigate();

  const { user, isLoading } = useCurrentUser();
  const projectId = useProjectId();
  const { isPathOff } = useCapabilities();
  const clearTokens = useAuthStore((s) => s.clearTokens);

  function close() {
    setIsOpen(false);
  }

  function toggle() {
    setIsOpen((prev) => !prev);
  }

  function handleSignOut() {
    // Best-effort server logout: clears the httpOnly refresh cookie and
    // blacklists the token (when the blacklist app is installed) so it can't be
    // replayed (#897). Local state is cleared regardless of the network result —
    // the user must end up signed out even if the request fails offline.
    void apiClient.post('/auth/logout/').catch(() => {
      /* offline / already-expired — local clear below is authoritative for the UI */
    });
    clearTokens();
    queryClient.clear();
    // The offline My Work copy on this device is the previous user's (ADR-1523 §4).
    // This sign-out clears the query cache directly rather than through the session
    // bridge, so it purges the PWA store itself.
    void purgePwaUserData();
    // The last-opened task is the previous user's; drop it before the next sign-in (#1211).
    useLastTaskStore.setState({ opened: null });
    void navigate('/login');
  }

  // Close on Escape key
  useEffect(() => {
    if (!isOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        close();
        buttonRef.current?.focus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen]);

  // Close when clicking outside. This handler is registered at every width, so
  // it must recognize BOTH menu surfaces as "inside": the desktop dropdown
  // (popoverRef — portaled, so no longer a DOM descendant of the trigger) and
  // the mobile bottom sheet (sheetRef). Without the sheetRef check, a
  // pointerdown on a control inside the sheet (e.g. the theme toggle) is
  // misclassified as an outside click, closes the sheet on pointerdown, and
  // the control's click never fires — the mobile theme switcher did nothing
  // while the identical desktop dropdown worked (#1679). The mobile backdrop
  // still closes on its own onClick; this guard only prevents the false close.
  useEffect(() => {
    if (!isOpen) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node;
      const insideDropdown = popoverRef.current?.contains(target) ?? false;
      const insideSheet = sheetRef.current?.contains(target) ?? false;
      const onTrigger = buttonRef.current?.contains(target) ?? false;
      if (!insideDropdown && !insideSheet && !onTrigger) {
        close();
      }
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
    // sheetRef is a stable ref from useFocusTrap; listed to satisfy exhaustive-deps.
  }, [isOpen, sheetRef, popoverRef]);

  // Seat focus into the desktop dropdown when it opens (WCAG 2.4.3 / rule 260).
  // The old role="menu" never moved focus in, so a keyboard user was told (by the
  // menu role) that Tab wouldn't work while focus stayed on the trigger. As a
  // non-modal dialog it seats focus on its first control on open; Escape (handler
  // above) restores focus to the trigger. Declared AFTER useFocusTrap so on
  // desktop this seat wins the initial-focus race; on mobile the hook above
  // never opens, so `popoverRef.current` stays null and this is a no-op — the
  // mobile sheet's own trap seats focus instead.
  useEffect(() => {
    if (!isOpen) return;
    // Seats focus on the dropdown's first real tab stop on open. The container
    // itself carries tabIndex={-1} and is excluded by the shared selector.
    const popover = popoverRef.current;
    if (popover) getFocusable(popover)[0]?.focus();
  }, [isOpen, popoverRef]);

  // Client-side identity fallback (display_name → username → email local-part).
  // The chip must never degrade to a literal "?" nor a generic "User menu" — a
  // "?" top-right reads as Help, not "your account" (#1792).
  // The feedback control is operator-controlled (#2392): `feedback_enabled`
  // false hides it entirely. Default to shown while the setting loads — the
  // dialog itself sends nothing, so an optimistic render costs nothing.
  const { data: workspaceSettings } = useWorkspaceSettings();
  const openFeedback = useFeedbackStore((s) => s.setOpen);
  const feedbackAvailable = workspaceSettings?.feedbackEnabled !== false;

  const avatarInitials = initialsForUser(user);
  const accessibleName = accountAccessibleName(user);

  const sharedContentProps = {
    initials: avatarInitials,
    displayName: labelForUser(user),
    email: user?.email,
    onSignOut: handleSignOut,
    onOpenShortcuts: openShortcutsModal,
    onOpenFeedback: feedbackAvailable ? () => openFeedback(true) : undefined,
    // Focus returns to the avatar first, so what this opens restores it there (WCAG 2.4.3).
    onLogTime: onLogTime
      ? () => {
          buttonRef.current?.focus();
          onLogTime();
        }
      : undefined,
    onClose: close,
    projectId,
    // Strict `!== false`: keep the row visible while the role signal loads and
    // hide it only once the server positively says this user is admin nowhere —
    // the exact predicate RequireAdminSettings gates the route on (#2147).
    canAccessProjectSettings: user?.can_access_admin_settings !== false,
    // Workspace settings is workspace-admin-gated (RequireWorkspaceAdmin, #2012),
    // not any-project-admin — a project-admin who is a plain workspace member
    // would be redirected away, so the row must not appear for them.
    canAccessWorkspaceSettings: (user?.workspace_role ?? -1) >= WORKSPACE_ADMIN_ROLE,
    showTimesheet: !isPathOff('/me/timesheet'),
  };

  return (
    <>
      {/* ------------------------------------------------------------------ */}
      {/* Desktop: relative-positioned dropdown                               */}
      {/* ------------------------------------------------------------------ */}
      <div className="hidden md:block relative">
        <AvatarChip
          initials={avatarInitials}
          accessibleName={accessibleName}
          isLoading={isLoading}
          isOpen={isOpen}
          onClick={toggle}
          buttonRef={(node) => {
            // Merged: the shared `buttonRef` (Escape/outside-click checks,
            // unchanged) plus the anchored-popover hook's own trigger ref.
            buttonRef.current = node;
            popoverTriggerRef.current = node;
          }}
        />

        {isOpen &&
          !isMobile &&
          popoverStyle &&
          createPortal(
            // Non-modal dialog, NOT role="menu" (#2167): the dropdown holds
            // heterogeneous interactive content — the Theme and View-focus toggle
            // groups are plain buttons-in-divs, which are invalid `menuitem`
            // children — so a menu role mis-advertised a keyboard model (arrow
            // roving, no Tab) the surface never implemented. A non-modal dialog is
            // the correct pattern (matching NotificationPanel): Tab navigates the
            // controls, focus is seated on open (effect above) and restored to the
            // trigger on Escape, and the app behind stays live (aria-modal="false").
            <div
              ref={popoverRef}
              style={popoverStyle}
              tabIndex={-1}
              role="dialog"
              aria-modal="false"
              aria-label="User menu"
              data-testid="user-menu-dropdown"
              className="z-50 overflow-y-auto bg-chrome-surface rounded-card border border-neutral-border flex flex-col py-1 focus:outline-none"
            >
              <MenuContent {...sharedContentProps} isMobile={false} />
            </div>,
            document.body,
          )}
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Mobile: avatar chip + bottom sheet                                  */}
      {/* ------------------------------------------------------------------ */}
      <div className="md:hidden">
        <AvatarChip
          initials={avatarInitials}
          accessibleName={accessibleName}
          isLoading={isLoading}
          isOpen={isOpen}
          onClick={toggle}
          buttonRef={buttonRef}
        />

        {isOpen && (
          <>
            {/* Backdrop */}
            <div className="fixed inset-0 z-40" aria-hidden="true" onClick={close} />
            {/* Bottom sheet — heterogeneous controls (theme toggle, links, buttons)
                require Tab navigation so role="dialog" is correct here, not role="menu". */}
            <div
              ref={sheetRef}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
              aria-label="User menu"
              data-testid="user-menu-sheet"
              className="fixed bottom-0 inset-x-0 z-50 max-h-[85vh] overflow-y-auto bg-chrome-surface rounded-t-card border-t border-neutral-border flex flex-col py-2 focus:outline-none"
            >
              <MenuContent {...sharedContentProps} isMobile={true} />
            </div>
          </>
        )}
      </div>
    </>
  );
}
