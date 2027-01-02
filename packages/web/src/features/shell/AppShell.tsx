import { useState, useCallback, useEffect, useRef } from 'react';
import { Outlet } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { queryClient } from '@/lib/queryClient';
import { TopBar } from './TopBar';
import { Sidebar } from './Sidebar';
import { StatusBar } from './StatusBar';
import { BottomNav } from './BottomNav';
import { SessionExpiredBanner, SessionExpiredReadOnlyBar } from './SessionExpiredBanner';
import { ConnectedOfflineBanner } from './OfflineBanner';
import { OfflineRouteGate } from '@/features/pwa/OfflineMiss';
import { RateLimitDisabledBanner } from './RateLimitDisabledBanner';
import { PendingWritesGuard } from './PendingWritesGuard';
import { PwaInstallPrompt } from '@/features/pwa/PwaInstallPrompt';
import { OutboxReplayer } from '@/features/pwa/OutboxReplayer';
import { StartExploringCallout } from './StartExploringCallout';
import { CommandPalette } from './commandPalette/CommandPalette';
import { LastTaskRecorder } from './commandPalette/LastTaskRecorder';
import { useCommandPaletteHotkey } from './commandPalette/useCommandPaletteHotkey';
import { useSidebarCollapseHotkey } from './useSidebarCollapseHotkey';
import { SettingsHotkey } from './useSettingsHotkey';
import { PinMigration } from './PinMigration';
import { FeedbackDialogHost } from './FeedbackDialogHost';
import { useHelpShortcut } from '@/hooks/useHelpShortcut';
import { useResetScrollOnPathname } from '@/hooks/useResetScrollOnPathname';
import { useShortcutsModalStore } from '@/stores/shortcutsModalStore';
import { KeyboardShortcutsModal } from './KeyboardShortcutsModal';
import { CreateDispatcher } from './CreateDispatcher';
import { GlobalTaskDrawer } from './GlobalTaskDrawer';
import { ToastHost } from '@/components/Toast';
import { TimeEditHost } from '@/features/timeentry/TimeEditHost';
import { TaskTrashHost } from '@/features/taskDelete/TaskTrashHost';
import { SlipReasonDialog } from '@/components/dialog/SlipReasonDialog';
import { EmptyStateAnnouncer } from '@/components/EmptyStateAnnouncer';
import { DisplayFormatSync } from './DisplayFormatSync';
import { useBlockerOffline } from '@/features/blocker/offline/useBlockerOffline';
import { useFocusTrap } from '@/hooks/useFocusTrap';

/**
 * The v1 shell: a frozen opt-out since ADR-1774, removed in 0.6. Security and data-loss
 * fixes only; build new chrome in `features/shell2/`.
 */
export function AppShell() {
  // `<main>` outlives routes, so a scrolled page would hand its offset to the next.
  const [mainEl, setMainEl] = useState<HTMLElement | null>(null);
  useResetScrollOnPathname(mainEl);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const hamburgerRef = useRef<HTMLButtonElement>(null);

  // ⌘K / Ctrl+K opens the command palette from anywhere (v2 design system).
  useCommandPaletteHotkey();
  // ⌘B / Ctrl+B toggles the sidebar rail (v2 collapse affordance, ADR-0127).
  useSidebarCollapseHotkey();
  // ⌘, / Ctrl+, opens Settings (role-aware) is mounted as <SettingsHotkey/> INSIDE
  // the provider below — it reads useCurrentUser (react-query), so it cannot run
  // in this pre-provider body (#2298).
  // `?` opens the app-wide keyboard-shortcuts modal from anywhere (#2058). It
  // yields to a surface that already binds `?` (Board / Schedule build mode).
  const openShortcutsModal = useShortcutsModalStore((s) => s.openModal);
  const shortcutsModalOpen = useShortcutsModalStore((s) => s.open);
  const closeShortcutsModal = useShortcutsModalStore((s) => s.closeModal);
  useHelpShortcut(openShortcutsModal);
  // Flush any offline-queued blocker writes on reconnect (ADR-0247). Mounted here,
  // not in the blocker drawer, so a queued flag syncs even if the drawer is closed.
  useBlockerOffline();

  const openDrawer = useCallback(() => setDrawerOpen(true), []);
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    // Return focus to hamburger button after drawer closes (WCAG 2.1 §2.4.3).
    // (useFocusTrap also restores to the trigger; this keeps the restore explicit
    // for the resize-to-≥md auto-close path, which does not run the trap cleanup.)
    hamburgerRef.current?.focus();
  }, []);

  // Mobile nav drawer is aria-modal but hand-rolled nothing: focus never moved
  // in on open and Tab walked out behind the scrim (WCAG 2.4.3/2.1.2, rule 206).
  // The trap seats initial focus inside the drawer, cycles Tab, and routes Escape
  // to close (which the drawer previously ignored entirely).
  const drawerRef = useFocusTrap<HTMLDivElement>(drawerOpen, closeDrawer);

  // When the API or WS interceptors mark the session expired, cancel any
  // in-flight queries so they don't continue to populate the cache after
  // the tokens were cleared. The actual UI surface (blocking modal, or the
  // persistent read-only banner once escaped — #1922) is rendered by
  // `<SessionExpiredBanner>` / `<SessionExpiredReadOnlyBar>`; we deliberately
  // do NOT auto-navigate to `/login` because that drops the user into a screen
  // with no explanation of why they were logged out (352).
  useEffect(() => {
    const handler = () => {
      void queryClient.cancelQueries();
    };
    window.addEventListener('auth:sessionExpired', handler);
    return () => window.removeEventListener('auth:sessionExpired', handler);
  }, []);

  // Close drawer on viewport resize to ≥ md
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)');
    const handler = (e: MediaQueryListEvent) => {
      if (e.matches) setDrawerOpen(false);
    };
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      {/* Sync the user's date-format preference into the calendar-date formatter
          default (#1953, ADR-0410). Inside the provider — reads useCurrentUser. */}
      <DisplayFormatSync />
      {/* ⌘,/Ctrl+, → Settings (role-aware). Inside the provider — reads useCurrentUser (#2298). */}
      <SettingsHotkey />
      {/* One-time upload of this device's legacy localStorage pins (#2390).
          Inside the provider — it invalidates the pins query (#2298). */}
      <PinMigration />
      {/* Feedback dialog, opened from the user menu or ⌘K (#2392). Mounted once
          here and INSIDE the provider — it reads the workspace setting (#2298). */}
      <FeedbackDialogHost />
      {/* The one polite region every empty surface speaks through (#3198,
          ADR-0989). Mounted once and permanently, and empty, so a message is
          injected into a node already in the accessibility tree — a region
          mounted with its own text is announced inconsistently (rule 335).
          Being single is also what makes four empty Board columns announce
          once. */}
      <EmptyStateAnnouncer />
      <div className="flex flex-col h-screen overflow-hidden">
        {/* Skip link (WCAG 2.4.1 Bypass Blocks) — first focusable element; lets
            keyboard users jump past the sidebar/topbar straight to content. */}
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-[100] focus:rounded-control focus:bg-brand-primary focus:px-3 focus:py-2 focus:text-sm focus:text-neutral-text-inverse focus:ring-2 focus:ring-white"
        >
          Skip to main content
        </a>
        {/* v2 unified shell bar (ADR-0134) — one full-width bar carrying wayfinding,
            the rail re-open ≡, the scrollable view/program nav, and the right cluster.
            Supersedes the former TopBar + ContextBar two-row split. */}
        <TopBar onHamburgerClick={openDrawer} />

        {/* Persistent, non-blocking read-only notice (#1922) — renders only after
            the user escapes the blocking SessionExpiredBanner modal below. In-flow
            (not fixed) so it never covers the TopBar and stays part of the
            always-visible header region above the scrollable content. */}
        <SessionExpiredReadOnlyBar />

        {/* Proactive offline indicator (WCAG 4.1.3) — renders only when offline */}
        <ConnectedOfflineBanner />
        <OutboxReplayer />

        {/* Admin-only operator warning (#2316): API rate limiting disabled via env.
            Always-mounted live region; renders text only for admins when the
            server reports abuse/DoS protection is off. */}
        <RateLimitDisabledBanner />

        {/* #2028: warn before a reload/close while writes are still un-drained
            (in-memory queue would be lost). Renders nothing. */}
        <PendingWritesGuard />

        {/* Body row: sidebar + main content */}
        <div className="flex flex-1 overflow-hidden">
          {/* Sidebar — hidden below md, shown as in-flow panel from md+ */}
          <div className="hidden md:flex">
            <Sidebar />
          </div>

          {/* Main content area — app-canvas (warm paper), not chrome-surface.
              Chrome surface is reserved for navigation shell (sidebar, topbar).
              Content views render on the v2 app-canvas so cards (bg-neutral-surface)
              pop against it instead of disappearing into a flat white field (ADR-0126). */}
          {/* tabIndex={-1} lets RouteAnnouncer move focus here on SPA navigation
              (WCAG 2.4.3, #2200) without adding a Tab stop; outline-none keeps
              the whole content region from flashing a focus ring when it does. */}
          <main
            ref={setMainEl}
            id="main-content"
            tabIndex={-1}
            className="flex-1 min-w-0 overflow-auto bg-app-canvas outline-none"
          >
            {/* Non-blocking post-load guidance — renders only right after a
                sample load (reads router state), dismissable (issue 1054). */}
            <StartExploringCallout />
            {/* Cold offline launch on a route with no offline copy → "This view isn't
                cached" (ADR-1523 §5); otherwise the route as usual. */}
            <OfflineRouteGate>
              <Outlet />
            </OfflineRouteGate>
          </main>
        </div>

        <StatusBar />

        {/* Bottom nav rail — shown below md in place of view tabs */}
        <BottomNav />
      </div>

      {/* Mobile drawer overlay */}
      {drawerOpen && (
        <>
          {/* Backdrop */}
          <div
            className="fixed inset-0 z-40 bg-neutral-overlay md:hidden"
            aria-hidden="true"
            onClick={closeDrawer}
          />
          {/* Drawer */}
          <div
            ref={drawerRef}
            className="fixed left-0 top-0 h-full z-50 md:hidden focus:outline-none"
            role="dialog"
            aria-modal="true"
            aria-label="Project navigation"
            tabIndex={-1}
          >
            <Sidebar isDrawer onClose={closeDrawer} />
          </div>
        </>
      )}

      <SessionExpiredBanner />

      {/* iOS Add-to-Home-Screen nudge (ADR-1523 §7) — a fixed, non-modal card; renders
          only on iOS Safari outside the installed app, until dismissed. */}
      <PwaInstallPrompt />

      {/* ⌘K command palette (v2 design system) — portaled overlay; renders only when open */}
      <CommandPalette />
      <LastTaskRecorder />

      {/* Create-intent dispatcher (ADR-0131, 1179) — renders the modal create flow
          for the active "+ New" intent; null when none is open. */}
      <CreateDispatcher />

      {/* App-wide task drawer (ADR-0138, issue 647) — opened by the ⌘K palette so a
          task can be edited inline from any route; null until a task is set. */}
      <GlobalTaskDrawer />

      {/* App-wide keyboard-shortcuts modal (#2058) — a single instance driven by
          the shortcutsModalStore, opened by the UserMenu row and the global `?`
          hotkey (useHelpShortcut). Rendered once here so both triggers share it. */}
      {shortcutsModalOpen && <KeyboardShortcutsModal onClose={closeShortcutsModal} />}

      {/* Global toast host (ADR-0126, issue 1225) — bottom-center ink-pill stack
          for app-wide confirmations (create/complete/save/pin/theme). Board-local
          notices stay in BoardDropNotice (rule 170). */}
      <ToastHost />
      <TimeEditHost />
      <TaskTrashHost />
      <SlipReasonDialog />

      {/* The React Query devtools panel is opt-in: it occupies screen real estate,
          so it stays off unless VITE_REACT_QUERY_DEVTOOLS=true is set at build/dev
          start (restart Vite to pick it up). Gated on DEV too so the devDependency
          import is tree-shaken out of production builds. */}
      {import.meta.env.DEV && import.meta.env.VITE_REACT_QUERY_DEVTOOLS === 'true' && (
        <ReactQueryDevtools initialIsOpen={false} />
      )}
    </QueryClientProvider>
  );
}
