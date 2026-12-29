/**
 * Route-coverage manifest for the axe WCAG gate (#4396).
 *
 * `e2e/a11y.spec.ts` used to scan a hand-picked list of routes and nothing compared
 * that list with the router, so most of the app was never scanned and nobody could
 * see the denominator. Every non-redirect LEAF route in `src/router.tsx` now has
 * exactly one entry here, and `src/router.a11yManifest.test.tsx` (vitest, runs in
 * `web:test`) fails when a leaf route has no entry, when an entry names a route that
 * no longer exists, when a waiver has no reason, or when a `scan` names a test that
 * is not in the spec. Pure redirects (`<Navigate>`, `SectionRedirect`, the two index
 * redirects) render no UI of their own and are excluded by the test, not listed.
 *
 * Three kinds of entry:
 *  - `{ scan: 'table', ... }`   scanned by the table-driven block at the end of the spec.
 *  - `{ scan: '<title text>' }` scanned by a hand-written test whose title contains the text.
 *  - `{ waiver: '<reason>' }`   deliberately not scanned. A reason starting `axe-finding:` means
 *    the route WAS scanned and failed with a real violation; the rule ids follow and the
 *    waiver is removed when the product fix lands (the scan then runs, so the fix is proven).
 *
 * This file is plain data (no React, no `@/` aliases) so the Playwright spec can import it.
 */
export interface ScanEntry {
  route: string;
  /** `'table'` or a substring of a hand-written test title in `a11y.spec.ts`. */
  scan: string;
  /** Concrete URL to visit (route params filled in). Defaults to `route` with the fixture ids. */
  url?: string;
  /** Name of the heading that only renders once the page's reads resolve. */
  heading?: string | RegExp;
  /** Unauthenticated public route: no session seeded. */
  public?: boolean;
  /** Needs `/auth/me` to report a workspace admin (RequireWorkspaceAdmin et al.). */
  admin?: boolean;
}

export interface WaiverEntry {
  route: string;
  waiver: string;
}

export type ManifestEntry = ScanEntry | WaiverEntry;

export function isWaiver(entry: ManifestEntry): entry is WaiverEntry {
  return 'waiver' in entry;
}

export const A11Y_ROUTE_MANIFEST: readonly ManifestEntry[] = [
  // ── Hand-written scans already in a11y.spec.ts ───────────────────────────
  { route: '/login', scan: 'login page has' },
  { route: '/me/work', scan: 'My Work (populated)' },
  { route: '/settings', scan: 'Workspace Settings' },
  { route: '/projects/:projectId/overview', scan: 'project Overview has' },
  { route: '/projects/:projectId/schedule', scan: 'project Schedule has' },
  { route: '/projects/:projectId/grid', scan: 'project Grid has' },
  { route: '/projects/:projectId/board', scan: 'project Board has' },
  { route: '/projects/:projectId/sprints', scan: 'project Sprints (active)' },
  { route: '/projects/:projectId/calendar', scan: 'project Calendar' },
  { route: '/projects/:projectId/resources/roster', scan: 'project Resources (Roster)' },
  { route: '/projects/:projectId/risk', scan: 'project Risk Register' },
  { route: '/projects/:projectId/reports', scan: 'project Reports has' },
  { route: '/projects/:projectId/baselines/compare', scan: 'table', heading: 'Compare baselines' },
  { route: '/projects/:projectId/settings', scan: 'project Settings lifecycle' },
  { route: '/programs/:programId/members', scan: 'program Members has' },
  { route: '/programs/:programId/backlog', scan: 'program Backlog has' },
  { route: '/programs/:programId/projects', scan: 'program Projects has' },

  // ── Table-driven scans (block at the end of a11y.spec.ts) ───────────────
  { route: '/me/settings/general', scan: 'table' },
  { route: '/me/settings/notifications', scan: 'table' },
  { route: '/me/settings/connected-accounts', scan: 'table' },
  { route: '/me/timesheet', scan: 'table' },
  { route: '/me/assets', scan: 'table' },
  { route: '/settings/trash', scan: 'table', admin: true },
  { route: '/settings/demo-data', scan: 'table', admin: true },
  { route: '/settings/observability', scan: 'table', admin: true },
  { route: '/settings/health', scan: 'table', admin: true },
  { route: '/settings/health/dead-letters', scan: 'table', admin: true },
  { route: '/settings/health/retention', scan: 'table', admin: true },
  { route: '/agents', scan: 'table' },
  { route: '/programs', scan: 'table' },
  { route: '/home', scan: 'table' },
  { route: '/work', scan: 'table' },
  { route: '/onboarding', scan: 'table', admin: true },
  { route: '/projects/:projectId/forecast', scan: 'table' },
  { route: '/projects/:projectId/today', scan: 'table' },
  { route: '/projects/:projectId/product-backlog', scan: 'table' },
  { route: '/projects/:projectId/activity', scan: 'table' },
  { route: '/projects/:projectId/assets', scan: 'table' },
  { route: '/programs/:programId/overview', scan: 'table' },
  { route: '/programs/:programId/decisions', scan: 'table' },
  { route: '/programs/:programId/labels', scan: 'table' },
  { route: '/programs/:programId/schedule', scan: 'table' },
  { route: '/programs/:programId/resources', scan: 'table' },
  { route: '/programs/:programId/agents', scan: 'table' },
  { route: '/programs/:programId/assets', scan: 'table' },
  { route: '/programs/:programId/settings', scan: 'table', admin: true },
  { route: '/demo/admin-preview', scan: 'table', admin: true },
  { route: '/*', scan: 'table', url: '/no-such-page-a11y' },
  { route: '/join', scan: 'table', public: true },
  { route: '/invite/accept', scan: 'table', public: true },
  { route: '/forgot-password', scan: 'table', public: true },
  { route: '/forgot-password/sent', scan: 'table', public: true },
  { route: '/reset-password/confirm', scan: 'table', public: true },
  {
    route: '/reset-password/confirm/:uid/:token',
    scan: 'table',
    public: true,
    url: '/reset-password/confirm/uid1/token1',
  },
  { route: '/digest-unsubscribe', scan: 'table', public: true, url: '/digest-unsubscribe#token=t' },
  { route: '/reset-password/done', scan: 'table', public: true },
  { route: '/reset-password/expired', scan: 'table', public: true },
  { route: '/auth/sso/complete', scan: 'table', public: true },
  { route: '/share/board/:token', scan: 'table', public: true, url: '/share/board/tok-a11y' },
  { route: '/share/schedule/:token', scan: 'table', public: true, url: '/share/schedule/tok-a11y' },
  {
    route: '/share/status-update/:token',
    scan: 'table',
    public: true,
    url: '/share/status-update/tok-a11y',
  },

  // ── Waivers ───────────────────────────────────────────────────────────────
  {
    route: '/design/charts',
    waiver: 'dev-surface: internal chart showcase, not a user-facing route',
  },
  { route: '/shell2/kit', waiver: 'dev-surface: shell v2 component kit, not a user-facing route' },
  {
    route: '/projects/:projectId/shell2-kit',
    waiver: 'dev-surface: shell v2 component kit, not a user-facing route',
  },
  {
    route: '/projects/:projectId/tasks/:taskId',
    waiver:
      'covered: renders the same task drawer the "task drawer (open)" scans reach via schedule?task=',
  },
  {
    route: '/me/settings/api-tokens',
    waiver:
      'axe-finding: link-in-text-block (serious): inline link in a `mt-1 text-sm text-neutral-text-secondary` paragraph is distinguished from its text by color alone. Issue: #5414',
  },
  {
    route: '/settings/integrations',
    waiver:
      'axe-finding: link-in-text-block (serious): inline link in a `mt-1 text-sm text-neutral-text-secondary` paragraph is distinguished from its text by color alone. Issue: #5414',
  },
  {
    route: '/settings/webhooks',
    waiver:
      'axe-finding: link-in-text-block (serious): inline link in a `mt-1 text-sm text-neutral-text-secondary` paragraph is distinguished from its text by color alone. Issue: #5414',
  },
  {
    route: '/me/notifications',
    waiver:
      'axe-finding: color-contrast (serious): 4.48:1 (#316f57 on #dfe1d7, 12px) on the selected `role="radio"` segmented-control button, needs 4.5:1. Issue: #5415',
  },
  {
    route: '/projects/:projectId/resources/heatmap',
    waiver:
      'axe-finding: color-contrast (serious): 4.48:1 (#316f57 on #dfe1d7, 12px) on the selected `role="radio"` segmented-control button, needs 4.5:1. Issue: #5415',
  },
  {
    route: '/resources',
    waiver:
      'axe-finding: listitem (serious): `<li>` rows rendered outside a `<ul>`/`<ol>` parent. Issue: #5416',
  },
  {
    route: '/people',
    waiver:
      'axe-finding: listitem (serious): `<li>` rows rendered outside a `<ul>`/`<ol>` parent. Issue: #5416',
  },
  {
    route: '/people/what-if',
    waiver:
      'covered: needs the shell_v2 flag; e2e/shell-v2-people-what-if.spec.ts runs axe on it (desktop, dark, phone)',
  },
  {
    route: '/projects/:projectId/resources/allocation',
    waiver:
      'axe-finding: aria-hidden-focus, aria-required-parent, color-contrast (all serious): focusable "Close overallocation" button inside aria-hidden content; `role="tab"` button without a tablist parent; 3.14:1 grey 12px text on white. Issue: #5417',
  },
];
