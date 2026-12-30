import { createBrowserRouter, Navigate, Outlet, useNavigate, type RouteObject } from 'react-router';
import { Suspense, useEffect } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { ONBOARDING_PATH, safeLandingPath } from '@/features/me/landing';
import { ProjectLanding } from '@/features/shell/ProjectLanding';
import { ShellGate, SHELL_V2_FLAG } from '@/features/shell2/ShellGate';
import { HOME_PATH } from '@/features/shell2/homeModel';
import { isFeatureFlagEnabled, useFeatureFlag } from '@/lib/featureFlags';
import { useDemoMode } from '@/hooks/useDemoMode';
import { ProjectShell } from '@/features/project/ProjectShell';
import { ProgramRefBoundary, ProjectRefBoundary } from '@/router/RefBoundary';
import { LoginPage } from '@/features/auth/LoginPage';
import { RequireAuth } from '@/features/auth/RequireAuth';
import { AreaGate, LocationAreaGate } from '@/features/capabilities/AreaGate';
import { RequireAdminSettings } from '@/features/settings/RequireAdminSettings';
import { RequireWorkspaceAdmin } from '@/features/settings/RequireWorkspaceAdmin';
import { SectionRedirect } from '@/features/settings/SectionRedirect';
import { RouteErrorBoundary } from '@/components/RouteErrorBoundary';
import { NotFoundPage } from '@/components/NotFoundPage';
import { RouteTitle } from '@/components/RouteTitle';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { RouteLoadingFallback } from '@/components/RouteLoadingFallback';
import { QueryErrorState } from '@/components/QueryErrorState';
import type { RouteHandle } from '@/router/routeHandle';
import { lazyWithPreload as lazy, type PreloadOptions } from '@/lib/preloadableLazy';

// `lazy` here is `lazyWithPreload`: every route chunk retries a failed import
// before the one-time chunk reload (ADR-1249), and one already loaded renders
// without a skeleton (#5543). The `preload` group is the whole list of what is
// loaded in the background; public, auth and redirect routes carry none.
const SHELL: PreloadOptions = { preload: 'shell' };
const PROJECT: PreloadOptions = { preload: 'project' };
const PROGRAM: PreloadOptions = { preload: 'program' };
const WORKSPACE_SETTINGS: PreloadOptions = { preload: 'workspace-settings' };
// Behind RequireWorkspaceAdmin, so only an admin's session loads it (see ShellGate).
const WORKSPACE_ADMIN: PreloadOptions = { preload: 'workspace-admin' };
// A page only one shell version renders (the other redirects) or links to is not
// loaded for the other version. Read when the chunk's turn comes, not here.
const isShellV2 = () => isFeatureFlagEnabled(SHELL_V2_FLAG);

// Route-level code splitting — each chunk is loaded only when the route is
// first visited, keeping the initial bundle (login + shell) minimal.
const ProjectOverviewPage = lazy(
  () =>
    import('@/features/project/ProjectOverviewPage').then((m) => ({
      default: m.ProjectOverviewPage,
    })),
  PROJECT,
);
const ScheduleView = lazy(
  () => import('@/features/schedule/ScheduleView').then((m) => ({ default: m.ScheduleView })),
  PROJECT,
);
const TodayView = lazy(
  () => import('@/features/today/TodayView').then((m) => ({ default: m.TodayView })),
  PROJECT,
);
const TaskDetailPage = lazy(
  () => import('@/features/schedule/TaskDetailPage').then((m) => ({ default: m.TaskDetailPage })),
  PROJECT,
);
const GridView = lazy(
  () => import('@/features/grid/GridView').then((m) => ({ default: m.GridView })),
  PROJECT,
);
const BoardRoute = lazy(
  () => import('@/features/board/v2/BoardRoute').then((m) => ({ default: m.BoardRoute })),
  PROJECT,
);
const SprintsView = lazy(
  () => import('@/features/sprints/SprintsView').then((m) => ({ default: m.SprintsView })),
  PROJECT,
);
const ProductBacklogPage = lazy(
  () =>
    import('@/features/project/backlog/ProductBacklogPage').then((m) => ({
      default: m.ProductBacklogPage,
    })),
  PROJECT,
);
const CalendarView = lazy(
  () => import('@/features/calendar/CalendarView').then((m) => ({ default: m.CalendarView })),
  PROJECT,
);
const ResourceView = lazy(
  () => import('@/features/resource/ResourceView').then((m) => ({ default: m.ResourceView })),
  PROJECT,
);
const HeatmapPage = lazy(
  () => import('@/features/resource/HeatmapPage').then((m) => ({ default: m.HeatmapPage })),
  PROJECT,
);
const TeamView = lazy(
  () => import('@/features/roster/TeamView').then((m) => ({ default: m.TeamView })),
  PROJECT,
);
const RosterPage = lazy(
  () => import('@/features/roster/RosterPage').then((m) => ({ default: m.RosterPage })),
  PROJECT,
);
const RiskRegisterView = lazy(
  () => import('@/features/risk/RiskRegisterView').then((m) => ({ default: m.RiskRegisterView })),
  PROJECT,
);
const BaselineComparisonPage = lazy(() =>
  import('@/features/project/BaselineComparisonPage').then((m) => ({
    default: m.BaselineComparisonPage,
  })),
);
const ReportsView = lazy(
  () => import('@/features/reports/ReportsView').then((m) => ({ default: m.ReportsView })),
  PROJECT,
);
const ProjectActivityPage = lazy(
  () =>
    import('@/features/project/activity/ProjectActivityPage').then((m) => ({
      default: m.ProjectActivityPage,
    })),
  PROJECT,
);
const ProjectAssetsPage = lazy(
  () => import('@/features/assets/AssetsPage').then((m) => ({ default: m.ProjectAssetsPage })),
  PROJECT,
);
const ProgramAssetsPage = lazy(
  () => import('@/features/assets/AssetsPage').then((m) => ({ default: m.ProgramAssetsPage })),
  PROGRAM,
);
const MyAssetsPage = lazy(
  () => import('@/features/assets/AssetsPage').then((m) => ({ default: m.MyAssetsPage })),
  SHELL,
);
const ResourcesPage = lazy(
  () => import('@/features/resources/ResourcesPage').then((m) => ({ default: m.ResourcesPage })),
  SHELL,
);
const MyWorkPage = lazy(
  () => import('@/features/me/MyWorkPage').then((m) => ({ default: m.MyWorkPage })),
  SHELL,
);

const TimesheetPage = lazy(
  () => import('@/features/timesheet/TimesheetPage').then((m) => ({ default: m.TimesheetPage })),
  SHELL,
);

const NotificationListPage = lazy(
  () =>
    import('@/features/me/NotificationListPage').then((m) => ({ default: m.NotificationListPage })),
  SHELL,
);

const NotificationPreferencesPage = lazy(
  () =>
    import('@/features/me/NotificationPreferencesPage').then((m) => ({
      default: m.NotificationPreferencesPage,
    })),
  SHELL,
);

const MyGeneralPreferencesPage = lazy(
  () =>
    import('@/features/me/MyGeneralPreferencesPage').then((m) => ({
      default: m.MyGeneralPreferencesPage,
    })),
  SHELL,
);

const PersonalAccessTokensPage = lazy(
  () =>
    import('@/features/me/PersonalAccessTokensPage').then((m) => ({
      default: m.PersonalAccessTokensPage,
    })),
  SHELL,
);
const ConnectedAccountsPage = lazy(
  () =>
    import('@/features/me/ConnectedAccountsPage').then((m) => ({
      default: m.ConnectedAccountsPage,
    })),
  SHELL,
);
const ProgramListPage = lazy(
  () => import('@/features/programs/ProgramListPage').then((m) => ({ default: m.ProgramListPage })),
  SHELL,
);
const HomeRoute = lazy(
  () => import('@/features/shell2/HomeRoute').then((m) => ({ default: m.HomeRoute })),
  { preload: 'shell', when: isShellV2 },
);
const WorkPage = lazy(
  () => import('@/features/shell2/WorkPage').then((m) => ({ default: m.WorkPage })),
  { preload: 'shell', when: isShellV2 },
);
const PeoplePage = lazy(
  () => import('@/features/people/PeoplePage').then((m) => ({ default: m.PeoplePage })),
  { preload: 'shell', when: isShellV2 },
);
const WhatIfPage = lazy(
  () => import('@/features/people/WhatIfPage').then((m) => ({ default: m.WhatIfPage })),
  { preload: 'shell', when: isShellV2 },
);
const ForecastPage = lazy(
  () => import('@/features/shell2/ForecastPage').then((m) => ({ default: m.ForecastPage })),
  { preload: 'project', when: isShellV2 },
);
const KitPage = lazy(() =>
  import('@/features/shell2/KitPage').then((m) => ({ default: m.KitPage })),
);
const ProgramShell = lazy(
  () => import('@/features/programs/ProgramShell').then((m) => ({ default: m.ProgramShell })),
  SHELL,
);
const ProgramBacklogPage = lazy(
  () =>
    import('@/features/programs/backlog/ProgramBacklogPage').then((m) => ({
      default: m.ProgramBacklogPage,
    })),
  PROGRAM,
);
const ProgramDecisionsPage = lazy(
  () =>
    import('@/features/programs/decisions/ProgramDecisionsPage').then((m) => ({
      default: m.ProgramDecisionsPage,
    })),
  PROGRAM,
);
const ProgramLabelsPage = lazy(
  () =>
    import('@/features/programs/ProgramLabelsPage').then((m) => ({
      default: m.ProgramLabelsPage,
    })),
  PROGRAM,
);
const ProgramOverviewPage = lazy(
  () =>
    import('@/features/programs/ProgramOverviewPage').then((m) => ({
      default: m.ProgramOverviewPage,
    })),
  PROGRAM,
);
const ProgramViewProjectsPage = lazy(
  () =>
    import('@/features/programs/ProgramProjectsPage').then((m) => ({
      default: m.ProgramProjectsPage,
    })),
  PROGRAM,
);
const ProgramSchedulePage = lazy(
  () =>
    import('@/features/programs/schedule/ProgramSchedulePage').then((m) => ({
      default: m.ProgramSchedulePage,
    })),
  PROGRAM,
);
const ProgramResourcesPage = lazy(
  () =>
    import('@/features/programs/resources/ProgramResourcesPage').then((m) => ({
      default: m.ProgramResourcesPage,
    })),
  PROGRAM,
);
const ProgramMembersTab = lazy(
  () =>
    import('@/features/programs/members/ProgramMembersTab').then((m) => ({
      default: m.ProgramMembersTab,
    })),
  PROGRAM,
);
const AgentsPage = lazy(
  () => import('@/features/agents/AgentsPage').then((m) => ({ default: m.AgentsPage })),
  SHELL,
);
const ProgramAgentsPage = lazy(
  () =>
    import('@/features/programs/agents/ProgramAgentsPage').then((m) => ({
      default: m.ProgramAgentsPage,
    })),
  PROGRAM,
);

// ── Redirect-shim retention policy. The `SectionRedirect` legacy-path routes below
//    (plus `wbs`/`list` -> grid and `IntegrationsRedirect`) exist ONLY for external
//    bookmarks, emails and old docs links; nothing in the app links to them. They
//    are removed at 1.0. Before removing, grep `packages/website/src/content/docs`
//    for each old path so published docs links do not 404. Do not add new shims
//    without a removal point; a renamed route that no external page ever linked to
//    needs no shim at all.
// ── Settings (ADR-0146, #1248) — ONE scrolling page per entity. Each shell
//    renders every section inline; legacy `…/settings/<slug>` paths redirect to
//    `…/settings#<slug>` via SectionRedirect. The section components are imported
//    by the shells directly, so they no longer need per-route lazy chunks. ──────
const ProjectSettingsPage = lazy(
  () =>
    import('@/features/settings/ProjectSettingsPage').then((m) => ({
      default: m.ProjectSettingsPage,
    })),
  PROJECT,
);
const OnboardingPage = lazy(() =>
  import('@/features/onboarding/OnboardingPage').then((m) => ({ default: m.OnboardingPage })),
);
const JoinWorkspacePage = lazy(() =>
  import('@/features/onboarding/JoinWorkspacePage').then((m) => ({ default: m.JoinWorkspacePage })),
);
// ── Workspace settings ────────────────────────────────────────────────────────
const WorkspaceSettingsPage = lazy(
  () =>
    import('@/features/settings/workspace/WorkspaceSettingsPage').then((m) => ({
      default: m.WorkspaceSettingsPage,
    })),
  WORKSPACE_ADMIN,
);
// Redirect shim for the OSS-removed Connections routes (ADR-0076) — kept so
// external bookmarks don't 404; Enterprise re-injects the hub via the slot registry.
const IntegrationsRedirect = lazy(() =>
  import('@/features/settings/workspace/IntegrationsRedirect').then((m) => ({
    default: m.IntegrationsRedirect,
  })),
);
const WorkspaceSystemHealthShell = lazy(
  () =>
    import('@/features/settings/workspace/WorkspaceSystemHealthShell').then((m) => ({
      default: m.WorkspaceSystemHealthShell,
    })),
  WORKSPACE_SETTINGS,
);
const SystemHealthOverviewPage = lazy(
  () =>
    import('@/features/settings/workspace/systemHealth/SystemHealthOverviewPage').then((m) => ({
      default: m.SystemHealthOverviewPage,
    })),
  WORKSPACE_SETTINGS,
);
const DeadLetterInspectorPage = lazy(
  () =>
    import('@/features/settings/workspace/systemHealth/DeadLetterInspectorPage').then((m) => ({
      default: m.DeadLetterInspectorPage,
    })),
  WORKSPACE_SETTINGS,
);
const RetentionPurgePage = lazy(
  () =>
    import('@/features/settings/workspace/systemHealth/RetentionPurgePage').then((m) => ({
      default: m.RetentionPurgePage,
    })),
  WORKSPACE_SETTINGS,
);
const WorkspaceTrashPage = lazy(
  () =>
    import('@/features/settings/workspace/WorkspaceTrashPage').then((m) => ({
      default: m.WorkspaceTrashPage,
    })),
  WORKSPACE_SETTINGS,
);
const DemoDataPage = lazy(
  () =>
    import('@/features/settings/workspace/DemoDataPage').then((m) => ({
      default: m.DemoDataPage,
    })),
  WORKSPACE_SETTINGS,
);
const DemoAdminPreviewPage = lazy(() =>
  import('@/features/settings/workspace/DemoAdminPreviewPage').then((m) => ({
    default: m.DemoAdminPreviewPage,
  })),
);
const WorkspaceObservabilityPage = lazy(
  () =>
    import('@/features/settings/workspace/WorkspaceObservabilityPage').then((m) => ({
      default: m.WorkspaceObservabilityPage,
    })),
  WORKSPACE_SETTINGS,
);
const InviteAcceptPage = lazy(() =>
  import('@/features/settings/workspace/InviteAcceptPage').then((m) => ({
    default: m.InviteAcceptPage,
  })),
);

// Public read-only board share viewer (#283, ADR-0245) — unauthenticated, lazy so
// it adds nothing to the app bundle for logged-in users.
const PublicBoardSharePage = lazy(() =>
  import('@/features/share/PublicBoardSharePage').then((m) => ({
    default: m.PublicBoardSharePage,
  })),
);

const PublicStatusUpdateSharePage = lazy(() =>
  import('@/features/share/PublicStatusUpdateSharePage').then((m) => ({
    default: m.PublicStatusUpdateSharePage,
  })),
);
// Public read-only schedule share viewer (#1486, ADR-0265) — unauthenticated sibling
// of the board viewer; lazy so it adds nothing to the logged-in app bundle.
const PublicScheduleSharePage = lazy(() =>
  import('@/features/share/PublicScheduleSharePage').then((m) => ({
    default: m.PublicScheduleSharePage,
  })),
);

// Chart specimen sheet (#4767) — public, network-free; lazy so it adds nothing to the login bundle.
const ChartSpecimenPage = lazy(() =>
  import('@/features/charts/ChartSpecimenPage').then((m) => ({
    default: m.ChartSpecimenPage,
  })),
);

// SSO completion landing (#1392, ADR-0187) — public sibling of the login screen;
// lazy so the OIDC flow adds nothing to the initial login bundle.
const SsoCompletePage = lazy(() =>
  import('@/features/auth/SsoCompletePage').then((m) => ({
    default: m.SsoCompletePage,
  })),
);

// ── Self-service password reset (issue 765, ADR-0209) — five public (no-auth) screens.
//    Lazy-loaded so the recovery flow adds nothing to the initial login bundle. ──
const ForgotPasswordPage = lazy(() =>
  import('@/features/auth/passwordReset/ForgotPasswordPage').then((m) => ({
    default: m.ForgotPasswordPage,
  })),
);
const ForgotPasswordSentPage = lazy(() =>
  import('@/features/auth/passwordReset/ForgotPasswordSentPage').then((m) => ({
    default: m.ForgotPasswordSentPage,
  })),
);
const ResetPasswordConfirmPage = lazy(() =>
  import('@/features/auth/passwordReset/ResetPasswordConfirmPage').then((m) => ({
    default: m.ResetPasswordConfirmPage,
  })),
);
const ResetPasswordLegacyLinkRedirect = lazy(() =>
  import('@/features/auth/passwordReset/ResetPasswordLegacyLinkRedirect').then((m) => ({
    default: m.ResetPasswordLegacyLinkRedirect,
  })),
);
const ResetPasswordDonePage = lazy(() =>
  import('@/features/auth/passwordReset/ResetPasswordDonePage').then((m) => ({
    default: m.ResetPasswordDonePage,
  })),
);
const DigestUnsubscribePage = lazy(() =>
  import('@/features/auth/digestUnsubscribe/DigestUnsubscribePage').then((m) => ({
    default: m.DigestUnsubscribePage,
  })),
);
const ResetPasswordExpiredPage = lazy(() =>
  import('@/features/auth/passwordReset/ResetPasswordExpiredPage').then((m) => ({
    default: m.ResetPasswordExpiredPage,
  })),
);

// ── Program settings (consolidated, ADR-0146) ──────────────────────────────────
const ProgramSettingsPage = lazy(
  () =>
    import('@/features/settings/ProgramSettingsPage').then((m) => ({
      default: m.ProgramSettingsPage,
    })),
  PROGRAM,
);

/**
 * Redirects `/` to the server-resolved app front door (ADR-0129, #1181).
 *
 * The client holds no role→surface policy: `me.landing.path` is the resolved
 * destination (My Work, a project Overview, or — Enterprise only — Portfolio).
 * We navigate to it through `safeLandingPath`, an allowlist guard mirroring
 * `loginRedirectDest`'s open-redirect protection, so an unreachable or
 * unexpected path degrades to My Work rather than a dead route.
 */
// Exported for direct unit testing (#3542) — mounting these through the full
// route tree would drag in AppShell and every lazy-loaded page chunk for what
// is a small, isolated guard around one query.
export function RootRedirect() {
  const { user, isLoading, isError, refetch } = useCurrentUser();
  const navigate = useNavigate();

  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);
  // The read-only demo's curated landing (Dashboard/Schedule) outranks `/home` even
  // under shell v2: `/home` is the role home, not the first impression the demo
  // was configured to make. Hold until the mode is known so a demo never gets two
  // navigations (first `/home`, then the curated path).
  // A failed `/edition/` read collapses to `isDemoReadOnly=false` inside the hook and
  // settles `isLoading`, so a failure proceeds as a normal install (no error surface).
  const demo = useDemoMode();
  const isDemoReadOnly = demo.isDemoReadOnly;
  const demoLoading = demo.isLoading;

  useEffect(() => {
    if (isLoading || !user || demoLoading) return;
    // First-run setup: only the authenticated landing `/` redirects, so a deep
    // link is never hijacked. The flag is derived server-side (workspace ADMIN+
    // on a pending workspace); never re-derive it here.
    if (user.onboarding_required === true) {
      void navigate(ONBOARDING_PATH, { replace: true });
      return;
    }
    // Shell v2's front door is `/home`, which renders the server-resolved role
    // home; v1 keeps the server's `landing.path`.
    void navigate(shellV2 && !isDemoReadOnly ? HOME_PATH : safeLandingPath(user.landing?.path), {
      replace: true,
    });
  }, [user, isLoading, navigate, shellV2, isDemoReadOnly, demoLoading]);

  // A failed `/auth/me/` must read as broken, not as an eternal "Taking you to
  // your home screen…" (rule 246, #3542). `isLoading` settles to false on a
  // terminal failure (`retry: false`), but `!user` never clears, so without
  // this branch the app's front door hangs on a lie forever with no retry.
  if (isError) {
    return <QueryErrorState message="Couldn't sign you in." onRetry={() => refetch?.()} />;
  }

  // Hold the loading state while `me` resolves — never flash a fallback first.
  // While resolving, ghost the shell (rule 248) rather than printing bare text:
  // `/` is the app's front door, so this is the very first frame a returning user
  // sees. Once `me` lands the effect above navigates immediately, so the
  // post-resolve line is a sub-frame flash that only becomes visible if the
  // redirect itself is slow — there it earns its words.
  if (isLoading || demoLoading) {
    return <LoadingSkeleton label="Loading…" variant="shell" rows={4} />;
  }
  return (
    <div className="flex items-center justify-center h-full text-sm text-neutral-text-secondary">
      Taking you to your home screen…
    </div>
  );
}

/**
 * Project-entry redirect (issue 1263, ADR-0162). `/projects/:id` — what a rail row,
 * a pin and every other "open this project" link targets — lands on the view last
 * used there if still visible, else the role lens's default, else Overview
 * (`ProjectLanding`). Holds until `me` resolves, then redirects once, so the user
 * never sees one view flash before bouncing to another. A URL that names a view
 * never comes through here.
 */
export function ProjectIndexRedirect() {
  const { user, isLoading, isError, refetch } = useCurrentUser();
  // A failed `/auth/me/` must read as broken, not as a blank pane forever
  // (rule 246, #3542). `isLoading` settles to false on a terminal failure, but
  // `!user` never clears, so without this branch the project entry route
  // renders nothing — inside the still-painted ProjectShell chrome — with no
  // way forward.
  if (isError) {
    return (
      <div className="p-6">
        <QueryErrorState
          variant="inline"
          message="Couldn't determine where to take you."
          onRetry={() => refetch?.()}
        />
      </div>
    );
  }
  if (isLoading || !user) return null;
  return <ProjectLanding user={user} />;
}

/**
 * Root layout mounted above every route, public and authed alike (issue
 * 1915). Hosts `RouteTitle` so `document.title` is set from the deepest
 * matched route's `handle.title` on every navigation — a single router-level
 * mechanism instead of per-page `usePageTitle()` calls.
 */
function RootLayout() {
  return (
    // The **same** client instance `AppShell` provides, hoisted to the root so the
    // PUBLIC routes can read a query too (#3926): the login screen announces the
    // deployment's read-only demo mode from `GET /api/v1/edition/`, and before this
    // there was no provider anywhere outside the shell, so any `useQuery` on /login
    // threw "No QueryClient set" into the route error boundary. Nesting the shell's
    // provider inside this one is a no-op — one client, two contexts pointing at it.
    <QueryClientProvider client={queryClient}>
      <RouteTitle />
      <Outlet />
    </QueryClientProvider>
  );
}

/**
 * Gives every route rendered into `AppShell`'s `<Outlet>` the shell-preserving
 * `errorElement` (#2834) — so protection is the default and a newly added route
 * inherits it rather than having to opt in.
 *
 * Why this is a helper and not seven pasted `errorElement:` lines. Issue 1654
 * added the boundary by hand to `projects/:projectId` and `programs/:programId`;
 * every route added since (My Work, My Assets, Timesheet, the notification inbox,
 * `me/settings/*`, the org resource catalog, the programs list) silently missed
 * it, because omission was the default. Without a boundary at this level the
 * throw bubbles to the `RequireAuth` net, which unmounts `AppShell` — and with it
 * `PendingWritesGuard`, whose `beforeunload` handler is the only thing standing
 * between the error screen's Reload button and the in-memory write queue.
 *
 * A route that declares its own `errorElement` keeps it: the two issue-1654
 * bindings are deliberate, closer boundaries, and a nested shell (ProjectShell,
 * ProgramShell) is a better place to catch than the app shell.
 */
function shellRoutes(children: RouteObject[]): RouteObject[] {
  return children.map((route) =>
    route.errorElement ? route : { ...route, errorElement: <RouteErrorBoundary /> },
  );
}

/**
 * Gives every view rendered into `ProjectShell` / `ProgramShell`'s `<Outlet>` its
 * own `errorElement` (#2865). The container-level boundary (issue 1654) replaces
 * the shell wholesale, taking the project chrome with it; a boundary on the view
 * itself swaps only the failing view, so the user can still switch tabs. The
 * container boundary stays as the outer net for a throw in the shell itself.
 */
function viewRoutes(children: RouteObject[]): RouteObject[] {
  return shellRoutes(children);
}

export const routes: RouteObject[] = [
  {
    element: <RootLayout />,
    children: [
      {
        path: '/login',
        errorElement: <RouteErrorBoundary />,
        element: <LoginPage />,
        handle: { title: 'Log In' } satisfies RouteHandle,
      },
      // Public route: a shared invite link (`/join#<token>`) asks for an emailed invite.
      {
        path: '/join',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <JoinWorkspacePage />
          </Suspense>
        ),
        handle: { title: 'Join Workspace' } satisfies RouteHandle,
      },
      // Public route — no auth required. Handles workspace invite token redemption.
      {
        path: '/invite/accept',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <InviteAcceptPage />
          </Suspense>
        ),
        handle: { title: 'Accept Invite' } satisfies RouteHandle,
      },
      // Public routes — no auth required (issue 765, ADR-0209). Self-service password reset:
      // a user who has forgotten their password cannot authenticate, so the whole flow
      // sits outside RequireAuth.
      {
        path: '/forgot-password',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <ForgotPasswordPage />
          </Suspense>
        ),
        handle: { title: 'Forgot Password' } satisfies RouteHandle,
      },
      {
        path: '/forgot-password/sent',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <ForgotPasswordSentPage />
          </Suspense>
        ),
        handle: { title: 'Reset Link Sent' } satisfies RouteHandle,
      },
      // Reached from an email, signed out. The token rides in the fragment too.
      {
        path: '/digest-unsubscribe',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <DigestUnsubscribePage />
          </Suspense>
        ),
        handle: { title: 'Stop Weekly Email' } satisfies RouteHandle,
      },
      // The credential rides in the URL **fragment**, not the path (#3553): the
      // path is exported by `telemetry.ts`, by `RouteErrorBoundary`, and as
      // `Referer`, and a reset token is a 30-minute account-takeover credential.
      // See `passwordReset/resetLink.ts`.
      {
        path: '/reset-password/confirm',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <ResetPasswordConfirmPage />
          </Suspense>
        ),
        handle: { title: 'Reset Password' } satisfies RouteHandle,
      },
      // Pre-#3553 link shape. Kept only so a link that was already in an inbox at
      // deploy time still works; it redirects to the fragment form with `replace`.
      {
        path: '/reset-password/confirm/:uid/:token',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <ResetPasswordLegacyLinkRedirect />
          </Suspense>
        ),
        handle: { title: 'Reset Password' } satisfies RouteHandle,
      },
      {
        path: '/reset-password/done',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <ResetPasswordDonePage />
          </Suspense>
        ),
        handle: { title: 'Password Reset' } satisfies RouteHandle,
      },
      {
        path: '/reset-password/expired',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <ResetPasswordExpiredPage />
          </Suspense>
        ),
        handle: { title: 'Reset Link Expired' } satisfies RouteHandle,
      },
      // Public route — no auth required (#1392, ADR-0187). SSO completion landing:
      // the OIDC callback 302s here (success mints the session from the refresh
      // cookie; failure arrives as ?error=<code>). Must sit outside RequireAuth so a
      // not-yet-member (sso_no_member) can see the error instead of being bounced.
      {
        path: '/auth/sso/complete',
        errorElement: <RouteErrorBoundary />,
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <SsoCompletePage />
          </Suspense>
        ),
        handle: { title: 'Signing You In' } satisfies RouteHandle,
      },
      // Public, read-only, network-free specimen sheet of the shared chart layer (#4767).
      {
        path: '/design/charts',
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <ChartSpecimenPage />
          </Suspense>
        ),
        handle: { title: 'Chart Specimens' } satisfies RouteHandle,
      },
      // Public route — no auth required (#283, ADR-0245). Read-only board share viewer.
      {
        path: '/share/board/:token',
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <PublicBoardSharePage />
          </Suspense>
        ),
        handle: { title: 'Shared Board' } satisfies RouteHandle,
      },
      // Public route — no auth required (#1486, ADR-0265). Read-only schedule share viewer.
      {
        path: '/share/schedule/:token',
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <PublicScheduleSharePage />
          </Suspense>
        ),
        handle: { title: 'Shared Schedule' } satisfies RouteHandle,
      },
      // Public route — no auth required (#4805). Read-only render of one posted status
      // update's frozen snapshot; the server's share envelope is the only gate.
      {
        path: '/share/status-update/:token',
        element: (
          <Suspense fallback={<RouteLoadingFallback />}>
            <PublicStatusUpdateSharePage />
          </Suspense>
        ),
        handle: { title: 'Shared Status Update' } satisfies RouteHandle,
      },
      {
        element: <RequireAuth />,
        // Whole-app safety net (issue 1654): any lazy-chunk load failure or render
        // throw in an authed route degrades to the branded RouteErrorBoundary instead
        // of React Router's raw "Unexpected Application Error" screen. The ProjectShell
        // / ProgramShell boundaries below catch closer (keeping the sidebar) first.
        errorElement: <RouteErrorBoundary />,
        children: [
          // First-run onboarding: a full-page route OUTSIDE ShellGate/AppShell, so the
          // setup rail is the chrome and no shell query mounts over an empty workspace.
          {
            path: ONBOARDING_PATH,
            errorElement: <RouteErrorBoundary />,
            element: (
              <Suspense fallback={<RouteLoadingFallback />}>
                <OnboardingPage />
              </Suspense>
            ),
            handle: { title: 'Set up your workspace' } satisfies RouteHandle,
          },
          {
            path: '/',
            element: <ShellGate />,
            // Every child below is wrapped by `shellRoutes` so a render throw or a
            // failed lazy chunk is caught *inside* AppShell's Outlet — the sidebar,
            // TopBar and (critically) PendingWritesGuard stay mounted (#2834).
            children: shellRoutes([
              // Project-scoped routes — projectId in path for shareable URLs (ADR-0030)
              {
                path: 'projects/:projectId',
                // The param is a key, a retired key or a UUID (ADR-1237 §7): the
                // boundary resolves it, provides the UUID to `useProjectId()`, and
                // rewrites the URL to the current key.
                element: (
                  <ProjectRefBoundary>
                    <ProjectShell />
                  </ProjectRefBoundary>
                ),
                // Shell-preserving boundary (issue 1654): a single project view failing
                // (e.g. a stale lazy chunk) is caught here, so AppShell's sidebar stays
                // painted and the user can navigate away rather than losing the whole app.
                errorElement: <RouteErrorBoundary />,
                children: viewRoutes([
                  // /projects/:projectId → lens-aware landing (issue 1263, ADR-0162):
                  // PM→schedule, Scrum Master→board, Unified→today (ADR-0180).
                  { index: true, element: <ProjectIndexRedirect /> },
                  // Shell v2 Monte Carlo view; redirects to Overview when shell_v2 is off.
                  {
                    path: 'forecast',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ForecastPage />
                      </Suspense>
                    ),
                    handle: { title: 'Forecast' } satisfies RouteHandle,
                  },
                  // Pass 2 page-kit fixture UNDER the project context header (#4795):
                  // the only place the "page starts at <= 191px" budget is measurable
                  // with the real header above it. Redirects home when shell_v2 is off.
                  {
                    path: 'shell2-kit',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <KitPage />
                      </Suspense>
                    ),
                    handle: { title: 'Page kit' } satisfies RouteHandle,
                  },
                  {
                    path: 'overview',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProjectOverviewPage />
                      </Suspense>
                    ),
                    // Must match VIEW_TAB_META.overview.label — this feeds document.title
                    // AND the RouteAnnouncer live region, so a mismatch announces a
                    // different word than the link the user just activated (WCAG 3.2.4).
                    handle: { title: 'Dashboard', shellV2Title: 'Overview' } satisfies RouteHandle,
                  },
                  {
                    // Unified Today split view (ADR-0180) — the `unified` lens lands here.
                    path: 'today',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <TodayView />
                      </Suspense>
                    ),
                    handle: { title: 'Today' } satisfies RouteHandle,
                  },
                  {
                    path: 'schedule',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ScheduleView />
                      </Suspense>
                    ),
                    handle: { title: 'Schedule' } satisfies RouteHandle,
                  },
                  {
                    path: 'grid',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <GridView />
                      </Suspense>
                    ),
                    handle: { title: 'Grid' } satisfies RouteHandle,
                  },
                  {
                    // Expand-to-full-page focus view of a single task (handoff #13).
                    path: 'tasks/:taskId',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <TaskDetailPage />
                      </Suspense>
                    ),
                    handle: { title: 'Task' } satisfies RouteHandle,
                  },
                  // Legacy routes — redirect to /grid so old bookmarks and shared
                  // links keep working after the WBS / Table consolidation (#334).
                  { path: 'wbs', element: <Navigate to="../grid" replace /> },
                  { path: 'list', element: <Navigate to="../grid" replace /> },
                  {
                    path: 'board',
                    element: (
                      <AreaGate area="agile">
                        <Suspense fallback={<RouteLoadingFallback />}>
                          <BoardRoute />
                        </Suspense>
                      </AreaGate>
                    ),
                    handle: { title: 'Board' } satisfies RouteHandle,
                  },
                  {
                    path: 'sprints',
                    element: (
                      <AreaGate area="agile">
                        <Suspense fallback={<RouteLoadingFallback />}>
                          <SprintsView />
                        </Suspense>
                      </AreaGate>
                    ),
                    handle: { title: 'Sprints' } satisfies RouteHandle,
                  },
                  {
                    // ADR-0105 — Product-Owner backlog / grooming view (#494).
                    path: 'product-backlog',
                    element: (
                      <AreaGate area="agile">
                        <Suspense fallback={<RouteLoadingFallback />}>
                          <ProductBacklogPage />
                        </Suspense>
                      </AreaGate>
                    ),
                    handle: { title: 'Product Backlog' } satisfies RouteHandle,
                  },
                  {
                    path: 'calendar',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <CalendarView />
                      </Suspense>
                    ),
                    handle: { title: 'Calendar' } satisfies RouteHandle,
                  },
                  {
                    path: 'resources',
                    element: (
                      <AreaGate area="resources">
                        <Suspense fallback={<RouteLoadingFallback />}>
                          <TeamView />
                        </Suspense>
                      </AreaGate>
                    ),
                    handle: { title: 'Team' } satisfies RouteHandle,
                    // The Roster / Allocation / Heatmap children deliberately carry
                    // NO handle.title of their own (#3478) — RouteTitle walks the
                    // match stack from the deepest route up and stops at the first
                    // title it finds, so all three fall through to this parent's
                    // "Team", matching the rail label and the location-switcher
                    // crumb (both already "Team"). The tab bar (TeamView) is what
                    // distinguishes the three sub-views; the document title,
                    // breadcrumb, and page heading share one identity.
                    children: [
                      { index: true, element: <Navigate to="roster" replace /> },
                      { path: 'roster', element: <RosterPage /> },
                      { path: 'allocation', element: <ResourceView /> },
                      { path: 'heatmap', element: <HeatmapPage /> },
                    ],
                  },
                  {
                    path: 'risk',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <RiskRegisterView />
                      </Suspense>
                    ),
                    handle: { title: 'Risk Register' } satisfies RouteHandle,
                  },
                  {
                    // Two baselines side by side (ADR-1756 U1). A page, not a dialog:
                    // the table is long and a comparison is something people link to.
                    path: 'baselines/compare',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <BaselineComparisonPage />
                      </Suspense>
                    ),
                    handle: { title: 'Compare baselines' } satisfies RouteHandle,
                  },
                  {
                    path: 'reports',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ReportsView />
                      </Suspense>
                    ),
                    handle: { title: 'Reports' } satisfies RouteHandle,
                  },
                  {
                    path: 'activity',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProjectActivityPage />
                      </Suspense>
                    ),
                    handle: { title: 'Activity' } satisfies RouteHandle,
                  },
                  {
                    // Unified Assets surface — task files + external links (ADR-0215, issue 971).
                    path: 'assets',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProjectAssetsPage />
                      </Suspense>
                    ),
                    handle: { title: 'Assets' } satisfies RouteHandle,
                  },
                  {
                    // Consolidated single scrolling page (ADR-0146, #1248). The shell
                    // renders every section inline on one mounted page (no Outlet).
                    //
                    // Deliberately NOT wrapped in `RequireAdminSettings` (#2971) —
                    // the program scope below still is. That guard is org-wide
                    // (`can_access_admin_settings` = Admin+ in ANY project), so it
                    // bounced every Viewer, Member and Scheduler off their own
                    // project's settings. Correct while every section was an admin
                    // control; wrong the moment one of them became a *report about
                    // them*. `ProjectSettingsPage` now decides instead, rendering a
                    // reduced member rail (`buildProjectSettingsMemberNav`) with the
                    // sections a non-admin may read, so a team is not redirected off
                    // the page that says how their project diverged from its
                    // template. The server remains the thing that refuses writes.
                    path: 'settings',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProjectSettingsPage />
                      </Suspense>
                    ),
                    handle: { title: 'Project Settings' } satisfies RouteHandle,
                  },
                  // Legacy per-section paths (pre-0146) redirect to the consolidated
                  // page at the matching anchor so bookmarks, emails, and old e2e
                  // specs keep working. SIBLINGS of `settings` — the consolidated
                  // page renders no Outlet, so these can't be nested under it.
                  {
                    path: 'settings/general',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="general" />
                    ),
                  },
                  {
                    path: 'settings/access',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="access" />
                    ),
                  },
                  // Methodology, Workflow & fields and Sprint guardrails merged into
                  // "How this team works" (#2969). The three routes keep answering —
                  // a settings URL in a runbook or a bookmark must not 404 to make a
                  // nav change tidy. The hash form of the same three addresses is
                  // rewritten by the shell (`PROJECT_SETTINGS_ANCHOR_ALIASES`), which
                  // is a separate mechanism because a route cannot match on a hash.
                  {
                    path: 'settings/methodology',
                    element: (
                      <SectionRedirect
                        base="/projects/:projectId/settings"
                        anchor="how-this-team-works"
                      />
                    ),
                  },
                  {
                    path: 'settings/team',
                    element: <SectionRedirect base="/projects/:projectId/settings" anchor="team" />,
                  },
                  {
                    path: 'settings/signal-privacy',
                    element: (
                      <SectionRedirect
                        base="/projects/:projectId/settings"
                        anchor="signal-privacy"
                      />
                    ),
                  },
                  {
                    path: 'settings/workflow',
                    element: (
                      <SectionRedirect
                        base="/projects/:projectId/settings"
                        anchor="how-this-team-works"
                      />
                    ),
                  },
                  {
                    path: 'settings/calendars',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="calendars" />
                    ),
                  },
                  {
                    path: 'settings/guardrails',
                    element: (
                      <SectionRedirect
                        base="/projects/:projectId/settings"
                        anchor="how-this-team-works"
                      />
                    ),
                  },
                  {
                    path: 'settings/attachments',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="attachments" />
                    ),
                  },
                  {
                    path: 'settings/agents',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="agents" />
                    ),
                  },
                  {
                    path: 'settings/baselines',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="baselines" />
                    ),
                  },
                  {
                    path: 'settings/surfaces',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="surfaces" />
                    ),
                  },
                  {
                    path: 'settings/integrations',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="integrations" />
                    ),
                  },
                  {
                    path: 'settings/notifications',
                    element: (
                      <SectionRedirect
                        base="/projects/:projectId/settings"
                        anchor="notifications"
                      />
                    ),
                  },
                  {
                    path: 'settings/lifecycle',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="lifecycle" />
                    ),
                  },
                  // Pre-0061 alias: /settings/members → Access section.
                  {
                    path: 'settings/members',
                    element: (
                      <SectionRedirect base="/projects/:projectId/settings" anchor="access" />
                    ),
                  },
                ]),
              },
              // Org-level Directory (catalog of everyone)
              {
                path: 'resources',
                element: (
                  <AreaGate area="resources">
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <ResourcesPage />
                    </Suspense>
                  </AreaGate>
                ),
                handle: { title: 'Directory' } satisfies RouteHandle,
              },
              // Shell v2 People destination: capacity heat map, roster second (#4761).
              // Flag off, it redirects to the v1 catalog above.
              {
                path: 'people',
                element: (
                  <LocationAreaGate>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <PeoplePage />
                    </Suspense>
                  </LocationAreaGate>
                ),
                handle: { title: 'People' } satisfies RouteHandle,
              },
              // "What if we hire one more": inputs in the query, nothing stored (#4807).
              {
                path: 'people/what-if',
                element: (
                  <LocationAreaGate>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <WhatIfPage />
                    </Suspense>
                  </LocationAreaGate>
                ),
                handle: { title: 'What if we hire one more?' } satisfies RouteHandle,
              },
              // Workspace Agents — every agent the person can see, and the control
              // plane for their own (#4757, #4814). The shell v2 rail always links here.
              {
                path: 'agents',
                element: (
                  <AreaGate area="agents">
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <AgentsPage />
                    </Suspense>
                  </AreaGate>
                ),
                handle: { title: 'Agents' } satisfies RouteHandle,
              },
              // My Work — cross-project contributor surface (#499, ADR-0065 Gap 2)
              {
                path: 'me/work',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <MyWorkPage />
                  </Suspense>
                ),
                handle: { title: 'My Work' } satisfies RouteHandle,
              },
              // My Assets — personal cross-project files + links (#1980, ADR-0428).
              {
                path: 'me/assets',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <MyAssetsPage />
                  </Suspense>
                ),
                handle: { title: 'My Assets' } satisfies RouteHandle,
              },
              // Timesheet — weekly cross-project entry + submit (#1435, ADR-0224).
              {
                path: 'me/timesheet',
                element: (
                  <AreaGate area="time_cost">
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <TimesheetPage />
                    </Suspense>
                  </AreaGate>
                ),
                handle: { title: 'Timesheet' } satisfies RouteHandle,
              },
              // Notification inbox — mobile-primary, desktop secondary (#311 phase 3).
              {
                path: 'me/notifications',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <NotificationListPage />
                  </Suspense>
                ),
                handle: { title: 'Notifications' } satisfies RouteHandle,
              },
              // Bare /me/settings has no page of its own — a typed URL or bookmark
              // used to fall through to the `*` 404. Redirect it to General (#2023).
              {
                path: 'me/settings',
                element: <Navigate to="/me/settings/general" replace />,
              },
              // Per-user general preferences — default landing screen (ADR-0129, #1181).
              // Flat route like the other /me/settings/* pages (no SettingsShell).
              {
                path: 'me/settings/general',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <MyGeneralPreferencesPage />
                  </Suspense>
                ),
                handle: { title: 'My Preferences' } satisfies RouteHandle,
              },
              // Per-user notification preference matrix (#311 phase 4).
              {
                path: 'me/settings/notifications',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <NotificationPreferencesPage />
                  </Suspense>
                ),
                handle: { title: 'Notification Preferences' } satisfies RouteHandle,
              },
              // Per-user IntegrationCredential listing (#587, ADR-0049 §3).
              {
                path: 'me/settings/connected-accounts',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <ConnectedAccountsPage />
                  </Suspense>
                ),
                handle: { title: 'Connected Accounts' } satisfies RouteHandle,
              },
              // Per-user Personal Access Tokens (issue 648, ADR-0214).
              {
                path: 'me/settings/api-tokens',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <PersonalAccessTokensPage />
                  </Suspense>
                ),
                handle: { title: 'Personal Access Tokens' } satisfies RouteHandle,
              },
              // Shell v2's role home: renders the server-resolved home in place;
              // replace-redirects to landing.path when the flag is off.
              {
                path: 'home',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <HomeRoute />
                  </Suspense>
                ),
                handle: { title: 'Home' } satisfies RouteHandle,
              },
              // Programs (ADR-0070) — OSS coordination unit for a PM with several
              // related projects. Lives between project (lower) and Enterprise
              // portfolio (higher); see ADR-0030 navigation amendment.
              // Shell v2's full-page Work list (#4756); redirects to /programs when the flag is off.
              {
                path: 'work',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <WorkPage />
                  </Suspense>
                ),
                handle: { title: 'Work' } satisfies RouteHandle,
              },
              // Shell v2 Pass 2 page-kit fixture (#4795); redirects home when the flag is off.
              {
                path: 'shell2/kit',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <KitPage />
                  </Suspense>
                ),
                handle: { title: 'Page kit' } satisfies RouteHandle,
              },
              {
                path: 'programs',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <ProgramListPage />
                  </Suspense>
                ),
                handle: { title: 'Programs' } satisfies RouteHandle,
              },
              {
                path: 'programs/:programId',
                // Key or UUID (ADR-1237 §7) — see the ProjectRefBoundary note.
                element: (
                  <ProgramRefBoundary>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <ProgramShell />
                    </Suspense>
                  </ProgramRefBoundary>
                ),
                // Shell-preserving boundary (issue 1654) — see the ProjectShell note.
                errorElement: <RouteErrorBoundary />,
                children: viewRoutes([
                  { index: true, element: <Navigate to="overview" replace /> },
                  {
                    path: 'overview',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProgramOverviewPage />
                      </Suspense>
                    ),
                    handle: { title: 'Program Overview' } satisfies RouteHandle,
                  },
                  {
                    path: 'backlog',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProgramBacklogPage />
                      </Suspense>
                    ),
                    handle: { title: 'Program Backlog' } satisfies RouteHandle,
                  },
                  {
                    path: 'decisions',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProgramDecisionsPage />
                      </Suspense>
                    ),
                    handle: { title: 'Program Decisions' } satisfies RouteHandle,
                  },
                  {
                    path: 'labels',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProgramLabelsPage />
                      </Suspense>
                    ),
                    handle: { title: 'Program Labels' } satisfies RouteHandle,
                  },
                  {
                    path: 'projects',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProgramViewProjectsPage />
                      </Suspense>
                    ),
                    handle: { title: 'Program Projects' } satisfies RouteHandle,
                  },
                  {
                    path: 'schedule',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProgramSchedulePage />
                      </Suspense>
                    ),
                    handle: { title: 'Program Schedule' } satisfies RouteHandle,
                  },
                  {
                    path: 'resources',
                    element: (
                      <AreaGate area="resources">
                        <Suspense fallback={<RouteLoadingFallback />}>
                          <ProgramResourcesPage />
                        </Suspense>
                      </AreaGate>
                    ),
                    handle: { title: 'Program Resources' } satisfies RouteHandle,
                  },
                  {
                    path: 'agents',
                    element: (
                      <AreaGate area="agents">
                        <Suspense fallback={<RouteLoadingFallback />}>
                          <ProgramAgentsPage />
                        </Suspense>
                      </AreaGate>
                    ),
                    handle: { title: 'Program Agents' } satisfies RouteHandle,
                  },
                  {
                    path: 'members',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProgramMembersTab />
                      </Suspense>
                    ),
                    handle: { title: 'Program Members' } satisfies RouteHandle,
                  },
                  {
                    // Unified Assets surface across the program's readable member
                    // projects — files + external links (ADR-0215, issue 971).
                    path: 'assets',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ProgramAssetsPage />
                      </Suspense>
                    ),
                    handle: { title: 'Program Assets' } satisfies RouteHandle,
                  },
                  {
                    // Consolidated single scrolling page (ADR-0146, #1248). No Outlet.
                    path: 'settings',
                    element: (
                      <RequireAdminSettings>
                        <Suspense fallback={<RouteLoadingFallback />}>
                          <ProgramSettingsPage />
                        </Suspense>
                      </RequireAdminSettings>
                    ),
                    handle: { title: 'Program Settings' } satisfies RouteHandle,
                  },
                  // Legacy per-section redirects — SIBLINGS of `settings` (no Outlet).
                  {
                    path: 'settings/general',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="general" />
                    ),
                  },
                  {
                    path: 'settings/projects',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="projects" />
                    ),
                  },
                  {
                    path: 'settings/access',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="access" />
                    ),
                  },
                  {
                    path: 'settings/stakeholders',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="stakeholders" />
                    ),
                  },
                  {
                    path: 'settings/rollup',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="rollup" />
                    ),
                  },
                  {
                    path: 'settings/cadence',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="cadence" />
                    ),
                  },
                  {
                    path: 'settings/calendar',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="calendar" />
                    ),
                  },
                  {
                    path: 'settings/risk',
                    element: <SectionRedirect base="/programs/:programId/settings" anchor="risk" />,
                  },
                  {
                    path: 'settings/attachments',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="attachments" />
                    ),
                  },
                  {
                    path: 'settings/integrations',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="integrations" />
                    ),
                  },
                  {
                    path: 'settings/lifecycle',
                    element: (
                      <SectionRedirect base="/programs/:programId/settings" anchor="lifecycle" />
                    ),
                  },
                ]),
              },
              // Workspace settings — ONE consolidated scrolling page (ADR-0146, #1248).
              // System Health is a separate multi-route tool area, so it lives on its
              // own shell route below; everything else redirects to an anchor.
              {
                // Consolidated single scrolling page (ADR-0146, #1248). No Outlet.
                // Workspace-admin-gated specifically (#2012): every write here is
                // `IsWorkspaceAdmin`, so a project-admin who is a plain workspace
                // member is bounced rather than shown enabled-but-403 controls.
                path: 'settings',
                element: (
                  <RequireWorkspaceAdmin>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <WorkspaceSettingsPage />
                    </Suspense>
                  </RequireWorkspaceAdmin>
                ),
                handle: { title: 'Workspace Settings' } satisfies RouteHandle,
              },
              // Legacy per-section redirects — SIBLINGS of `settings` (no Outlet).
              {
                path: 'settings/general',
                element: <SectionRedirect base="/settings" anchor="general" />,
              },
              {
                path: 'settings/members',
                element: <SectionRedirect base="/settings" anchor="members" />,
              },
              {
                path: 'settings/groups',
                element: <SectionRedirect base="/settings" anchor="groups" />,
              },
              {
                path: 'settings/roles',
                element: <SectionRedirect base="/settings" anchor="roles" />,
              },
              { path: 'settings/sso', element: <SectionRedirect base="/settings" anchor="sso" /> },
              {
                path: 'settings/methodology',
                element: <SectionRedirect base="/settings" anchor="methodology" />,
              },
              {
                path: 'settings/schedule',
                element: <SectionRedirect base="/settings" anchor="schedule" />,
              },
              {
                path: 'settings/calendar',
                element: <SectionRedirect base="/settings" anchor="calendar" />,
              },
              {
                path: 'settings/programs',
                element: <SectionRedirect base="/settings" anchor="programs" />,
              },
              {
                path: 'settings/attachments',
                element: <SectionRedirect base="/settings" anchor="attachments" />,
              },
              {
                path: 'settings/email',
                element: <SectionRedirect base="/settings" anchor="email" />,
              },
              {
                path: 'settings/danger',
                element: <SectionRedirect base="/settings" anchor="danger" />,
              },
              // OSS-removed Connections routes (ADR-0076) — kept as redirect shims.
              {
                path: 'settings/integrations',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <IntegrationsRedirect />
                  </Suspense>
                ),
              },
              {
                path: 'settings/webhooks',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <IntegrationsRedirect />
                  </Suspense>
                ),
              },
              // Trash (issue 1113, ADR-0202) — recoverable soft-deleted projects. Renders its
              // own SettingsShell (like the System Health area). Any member may view; the
              // per-row Restore is Owner-gated by the API.
              {
                path: 'settings/trash',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <WorkspaceTrashPage />
                  </Suspense>
                ),
                handle: { title: 'Trash' } satisfies RouteHandle,
              },
              // Demo data (#2490) — the bundled sample fixtures, with size, digest,
              // entity counts and a download of the exact bytes the importer reads.
              // Renders its own SettingsShell like Trash. Deliberately NOT wrapped in
              // RequireWorkspaceAdmin: any authenticated user can see the "Inspect
              // files" link on the demo loader, and inspecting a listing of public
              // Apache-2.0 files needs no authority. The Load action inside it is
              // gated by the API, exactly as on the loader itself.
              {
                path: 'settings/demo-data',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <DemoDataPage />
                  </Suspense>
                ),
                handle: { title: 'Demo data' } satisfies RouteHandle,
              },
              // Read-only demo: static preview of the admin screens (#3973). No API
              // reads; the page withdraws itself unless the deployment is the demo.
              {
                path: 'demo/admin-preview',
                element: (
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <DemoAdminPreviewPage />
                  </Suspense>
                ),
                handle: { title: 'Admin screens preview' } satisfies RouteHandle,
              },
              // Observability — dedicated OTLP telemetry-export setup page (#2250),
              // promoted out of the System Health readout so it's discoverable in
              // the rail by name. Standalone page with its own SettingsShell.
              {
                path: 'settings/observability',
                element: (
                  <RequireAdminSettings>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <WorkspaceObservabilityPage />
                    </Suspense>
                  </RequireAdminSettings>
                ),
                handle: { title: 'Observability' } satisfies RouteHandle,
              },
              // System Health tools — separate multi-route area with its own shell
              // (ADR-0146). Not part of the consolidated scroll page.
              {
                path: 'settings/health',
                element: (
                  <RequireAdminSettings>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <WorkspaceSystemHealthShell />
                    </Suspense>
                  </RequireAdminSettings>
                ),
                children: [
                  {
                    index: true,
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <SystemHealthOverviewPage />
                      </Suspense>
                    ),
                    handle: { title: 'System Health' } satisfies RouteHandle,
                  },
                  {
                    path: 'dead-letters',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <DeadLetterInspectorPage />
                      </Suspense>
                    ),
                    handle: { title: 'Dead Letter Queue' } satisfies RouteHandle,
                  },
                  {
                    path: 'retention',
                    element: (
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <RetentionPurgePage />
                      </Suspense>
                    ),
                    handle: { title: 'Retention & Purge' } satisfies RouteHandle,
                  },
                ],
              },
              // Root: redirect to first project overview, or prompt to select one.
              { index: true, element: <RootRedirect /> },
              // Authed catch-all (issue 2184): an unknown path under the shell keeps
              // the sidebar, TopBar, and ⌘K palette painted and offers a way back,
              // instead of dropping to the bare top-level 404 outside the shell.
              {
                path: '*',
                element: <NotFoundPage />,
                handle: { title: 'Page Not Found' } satisfies RouteHandle,
              },
            ]),
          },
        ],
      },
      // Top-level fallback for any path that never reaches the shell (e.g. an
      // unauthenticated hit routed away before AppShell mounts). Same branded,
      // focusable surface (issue 2184) rather than a dead-end 404.
      {
        path: '*',
        element: <NotFoundPage />,
        handle: { title: 'Page Not Found' } satisfies RouteHandle,
      },
    ],
  },
];

export const router = createBrowserRouter(routes);
