import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { delayRoute } from './fixtures/cold-load';

/**
 * Workspace Settings → System health E2E (#692 / #694, ADR-0086).
 *
 * Operator surfaces backed by GET /api/v1/health/system/ (overview) and
 * /api/v1/admin/failed-tasks/ (dead-letter inspector and its actions). Covers:
 * - Overview golden path: 5 component cards, Retention-purge "unknown", beat
 *   panel, dead-letter summary + Open inspector link.
 * - Dead-letter inspector golden path: list → select row → detail (attempt
 *   summary, last error, payload viewer).
 * - Dead-letter inspector empty state (the healthy all-clear case).
 * - Write actions (#695, ADR-0210): requeue one with backoff, drop one with a
 *   note, and bulk requeue-all over the current filter set.
 * - Action error state (#2412): a requeue the server refuses because the task
 *   was already handled keeps the dialog open with the server's reason.
 */

const FIXTURE_ME = {
  id: 'user-admin',
  username: 'admin',
  display_name: 'Admin',
  initials: 'AD',
  email: 'admin@example.com',
  // Admin+ in at least one project (ADR-0122). `RequireAdminSettings` no longer
  // admits on a verdict-less /auth/me (#3350), and `can_access_admin_settings` is a
  // declared MeSerializer field, so a payload omitting it was never representable.
  can_access_admin_settings: true,
};

const FIXTURE_HEALTH = {
  generated_at: '2026-05-25T12:00:00Z',
  components: [
    { key: 'outbox_dispatcher', label: 'Outbox dispatcher', status: 'ok', state_label: 'Healthy', meta: '0 dead, 0 stuck >10m' },
    { key: 'celery_beat', label: 'Celery Beat', status: 'ok', state_label: 'Live', meta: 'beat 8s ago' },
    { key: 'dead_letter', label: 'Dead-letter alerting', status: 'warn', state_label: '2 parked', meta: 'oldest 2h20m' },
    { key: 'notification_dispatcher', label: 'Notification dispatcher', status: 'ok', state_label: 'Draining', meta: '0 failed, 4 delivered in the last hour' },
    { key: 'retention_purge', label: 'Retention purge', status: 'unknown', state_label: 'No telemetry', meta: 'purge-run history not recorded' },
  ],
  beat: { last_heartbeat: '2026-05-25T11:59:52Z', seconds_since: 8, stale: false, stale_threshold_seconds: 120 },
  scheduled_tasks: [
    { name: 'beat-heartbeat', task: 'beat.heartbeat', cadence: 'every 30s', category: 'heartbeat' },
    { name: 'webhook-deliveries-purge-nightly', task: 'webhooks.purge_old_deliveries', cadence: 'daily 03:30 UTC', category: 'purge' },
  ],
  dead_letter: { parked: 2, oldest_age_seconds: 8400, top_cause: 'ConnectionError', by_status: { dead: 2, pending_retry: 0, dismissed: 0, retried: 5 } },
  retention: [
    { key: 'TRUEPPM_WEBHOOK_RETENTION_DAYS', label: 'Webhook deliveries', unit: 'days', value: 7, disabled: false },
    { key: 'HISTORY_RETENTION_DAYS', label: 'Event history', unit: 'days', value: 90, disabled: false },
  ],
  telemetry: {
    enabled: true,
    endpoint: 'otel-collector.internal:4317',
    endpoint_configured: true,
    protocol: 'grpc',
    service_name: 'trueppm-api',
    service_version: '0.5.0',
    edition: 'community',
    traces_enabled: true,
    metrics_enabled: true,
    sampler: 'parentbased_always_on',
    sampler_arg: '',
    live: {
      available: true,
      window_seconds: 60,
      pods_reporting: 3,
      traces: {
        state: 'healthy',
        last_success_at: '2026-05-25T11:59:52Z',
        last_success_age_seconds: 8,
        items_per_window: 1204,
        last_error: null,
        last_error_at: null,
        pods_reporting: 2,
      },
      metrics: {
        state: 'healthy',
        last_success_at: '2026-05-25T11:59:52Z',
        last_success_age_seconds: 8,
        items_per_window: 340,
        last_error: null,
        last_error_at: null,
        pods_reporting: 3,
      },
    },
  },
  // #2316: read-only rate-limiting posture sibling on the same payload.
  security: {
    rate_limiting_enabled: true,
    client_address: {
      num_proxies: 1,
      resolved: '198.51.100.23',
      remote_addr: '10.42.1.7',
      forwarded_for: ['198.51.100.23'],
      forwarded_for_entries: 1,
      status: 'ok',
      detail: 'Nothing wrong is provable from this request.',
    },
  },
};

const TELEMETRY_UNCONFIGURED = {
  enabled: false,
  endpoint: '',
  endpoint_configured: false,
  protocol: 'grpc',
  service_name: 'trueppm-api',
  service_version: '0.5.0',
  edition: 'community',
  traces_enabled: true,
  metrics_enabled: true,
  sampler: 'parentbased_always_on',
  sampler_arg: '',
  live: { available: false },
};

// Exporting, but the metrics store is unreachable — the live strip must fall back
// to a muted note and keep the config posture (#2109, ADR-0601).
const TELEMETRY_LIVE_UNAVAILABLE = {
  ...FIXTURE_HEALTH.telemetry,
  live: { available: false },
};

// Exporting, but the metrics signal has stalled (collector gone) — the strip must
// raise a red alert with the recorded error string.
const TELEMETRY_LIVE_STALLED = {
  ...FIXTURE_HEALTH.telemetry,
  live: {
    available: true,
    window_seconds: 60,
    pods_reporting: 3,
    traces: {
      state: 'idle',
      last_success_at: '2026-05-25T05:48:00Z',
      last_success_age_seconds: 22320,
      items_per_window: 0,
      last_error: null,
      last_error_at: null,
      pods_reporting: 2,
    },
    metrics: {
      state: 'stalled',
      last_success_at: '2026-05-25T05:48:00Z',
      last_success_age_seconds: 22320,
      items_per_window: 0,
      last_error: 'connection refused',
      last_error_at: '2026-05-25T11:59:00Z',
      pods_reporting: 3,
    },
  },
};

const TELEMETRY_TEST_SUCCESS = {
  mode: 'export',
  outcome: 'success',
  endpoint: 'otel-collector.internal:4317',
  protocol: 'grpc',
  duration_ms: 84,
  detail: 'Canary span accepted by the collector — the export path from this pod is working. Worker and beat pods export independently and carry most of the volume; the live export strip covers them.',
  checked_at: '2026-05-25T12:00:05Z',
};

const TELEMETRY_TEST_FAILURE = {
  mode: 'export',
  outcome: 'failure',
  endpoint: 'otel-collector.internal:4317',
  protocol: 'grpc',
  duration_ms: 5012,
  detail:
    'The collector did not accept the canary span. Check that the collector is running, that the endpoint host and port are correct, and that the endpoint port matches OTEL_EXPORTER_OTLP_PROTOCOL (4317 for grpc, 4318 for http/protobuf).',
  checked_at: '2026-05-25T12:00:05Z',
};

const FIXTURE_TASK = {
  id: 'ft-1',
  task_name: 'scheduling.recalculate_schedule',
  task_id: 'celery-abc12345-6789',
  args: [1, 2],
  kwargs: { project: 'p1' },
  exception_type: 'ConnectionError',
  exception_message: 'Connection refused by broker',
  traceback: 'Traceback (most recent call last):\n  File "tasks.py", line 1\nConnectionError',
  failure_count: 4,
  first_failed_at: '2026-05-25T09:00:00Z',
  last_failed_at: '2026-05-25T11:40:00Z',
  status: 'dead',
};

type Page = import('@playwright/test').Page;

async function setup(
  page: Page,
  opts: {
    failedTasks?: unknown[];
    healthStatus?: number;
    telemetry?: unknown;
    testResult?: unknown;
  } = {},
) {
  const failedTasks = opts.failedTasks ?? [FIXTURE_TASK];
  const healthStatus = opts.healthStatus ?? 200;
  const health = opts.telemetry
    ? { ...FIXTURE_HEALTH, telemetry: opts.telemetry }
    : FIXTURE_HEALTH;
  const testResult = opts.testResult ?? TELEMETRY_TEST_SUCCESS;
  const pj = (data: unknown) => JSON.stringify(data);

  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  // Generic fallback first; specific routes registered later take priority.
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  for (const path of ['**/api/v1/projects/', '**/api/v1/programs/']) {
    await page.route(path, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({ results: [], count: 0, next: null, previous: null }),
      }),
    );
  }
  await page.route('**/api/v1/health/system/', (r) =>
    healthStatus === 200
      ? r.fulfill({ status: 200, contentType: 'application/json', body: pj(health) })
      : r.fulfill({
          status: healthStatus,
          contentType: 'application/json',
          body: pj({ detail: 'Internal server error.' }),
        }),
  );
  // Telemetry test-export probe (#2110): POST always 200 with the outcome in body.
  await page.route('**/api/v1/health/telemetry/test/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(testResult) }),
  );
  // List + detail + the four write actions share a prefix; branch on method +
  // path so each returns its real response shape (#695, ADR-0210). One handler
  // keeps the ordering unambiguous (Playwright glob edge cases around the query
  // string are avoided by matching on pathname, which excludes the query).
  await page.route('**/api/v1/admin/failed-tasks/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (method === 'POST') {
      if (path.endsWith('/requeue-all/')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({ processed: failedTasks.length, matched: failedTasks.length, capped: false }),
        });
      }
      if (path.endsWith('/drop-all/')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({ processed: failedTasks.length, matched: failedTasks.length, capped: false }),
        });
      }
      if (path.endsWith('/requeue/')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          // The server no longer stamps `retried` at request time (#2994): the row
          // stays `dead` until the requeue workflow has re-dispatched the task.
          body: pj({ ...FIXTURE_TASK, status: 'dead', workflow_id: 'wf-abc' }),
        });
      }
      if (path.endsWith('/drop/')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({
            ...FIXTURE_TASK,
            status: 'dismissed',
            resolution_note: 'vendor relay down',
            resolved_by_display: 'Admin',
            resolved_at: '2026-05-25T12:00:00Z',
          }),
        });
      }
    }
    if (path.endsWith('/ft-1/')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_TASK) });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: failedTasks, count: failedTasks.length, next: null, previous: null }),
    });
  });
}

test.describe('Workspace Settings → System health', () => {
  test('overview shows the five components, retention-purge unknown, and beat panel', async ({ page }) => {
    await setup(page);
    await page.goto('/settings/health');

    await expect(page.getByRole('heading', { name: 'System health' })).toBeVisible();

    // One representative component card renders from the payload (the full
    // list-render is a map over the same array — asserting every label was
    // fixture-echo, not client logic).
    await expect(page.getByText('Outbox dispatcher', { exact: true })).toBeVisible();
    // Retention purge degrades to "No telemetry" (unknown), not an error — this
    // is a real client mapping (status 'unknown' → the hollow-dot state_label).
    await expect(page.getByText('No telemetry')).toBeVisible();

    // Beat heartbeat panel + scheduled-task reference table.
    await expect(page.getByRole('heading', { name: 'Celery Beat heartbeat' })).toBeVisible();
    await expect(page.getByText('beat-heartbeat')).toBeVisible();

    // Dead-letter summary + drill-in link.
    await expect(page.getByRole('link', { name: /Open inspector/i })).toBeVisible();
    // Retention config row.
    await expect(page.getByText('Webhook deliveries')).toBeVisible();

    // Telemetry export status line (#2250): System Health keeps only a one-line
    // export-status readout + cross-link; the full guided config lives on its own
    // Observability page (asserted in the Observability describe below).
    await expect(page.getByRole('heading', { name: 'Telemetry export' })).toBeVisible();
    await expect(page.getByText('Exporting')).toBeVisible();
    await expect(page.getByRole('link', { name: /Configure in Observability/i })).toBeVisible();
    // The deep config no longer renders here — it moved to /settings/observability.
    await expect(page.getByRole('button', { name: 'Test export' })).toHaveCount(0);
  });

  // The unreachable-API state below is this card's error state too: it renders no posture.
  test('overview shows how the request address was resolved (#4024)', async ({ page }) => {
    await setup(page);
    await page.goto('/settings/health');
    const card = page.getByTestId('request-security');
    await expect(card).toContainText('No problem detected');
    await expect(card).toContainText('198.51.100.23');
    await expect(card).toContainText('Nothing wrong is provable from this request.');
  });

  test('overview shows an error state with Retry when the health API 500s', async ({ page }) => {
    await setup(page, { healthStatus: 500 });
    await page.goto('/settings/health');

    // The hook is retry:false, so a 500 surfaces the error UI immediately
    // (not the fixture, not a stuck skeleton).
    //
    // Scoped to `SystemHealthErrorState`'s own block (the message's parent), not
    // the page: a page-wide Retry locator is satisfied by any other component's
    // error-state Retry, so it would keep passing even if this panel stopped
    // offering one (the #3401 defect class). The block carries no role or testid,
    // so the message node's parent is the handle. Asserting the container first
    // keeps the scoping honest — a locator that resolves to nothing fails here
    // rather than silently narrowing the assertion below to a vacuous truth.
    const errorState = page
      .getByText("Couldn't load system health — the API may be unreachable.")
      .locator('..');
    await expect(errorState).toBeVisible();
    await expect(errorState.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    // No component data leaks through in the error state.
    await expect(page.getByText('Outbox dispatcher', { exact: true })).toHaveCount(0);
  });

  test('dead-letter inspector lists tasks and opens detail on selection', async ({ page }) => {
    await setup(page);
    await page.goto('/settings/health/dead-letters');

    // List row.
    await expect(
      page.getByText('scheduling.recalculate_schedule', { exact: true }).first(),
    ).toBeVisible();

    // Select the row → detail pane loads from the {id} endpoint.
    await page.getByRole('button', { name: /scheduling\.recalculate_schedule/ }).click();

    await expect(page.getByRole('heading', { name: 'Attempt summary' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Last error' })).toBeVisible();
    await expect(page.getByText('Connection refused by broker')).toBeVisible();
    // Payload viewer renders the pretty-printed args/kwargs.
    await expect(page.getByText(/"project": "p1"/)).toBeVisible();
    // #695: the detail pane now exposes per-task Requeue + Drop actions.
    await expect(page.getByRole('button', { name: 'Requeue', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Drop', exact: true })).toBeVisible();
  });

  test('dead-letter inspector shows the all-clear empty state', async ({ page }) => {
    await setup(page, { failedTasks: [] });
    await page.goto('/settings/health/dead-letters');

    await expect(page.getByText('No dead-lettered tasks')).toBeVisible();
    await expect(page.getByText('Background processing is clean.')).toBeVisible();
  });

  test('requeue one with a backoff confirms and toasts', async ({ page }) => {
    await setup(page);
    await page.goto('/settings/health/dead-letters?selected=ft-1');

    // Gate on the detail pane having rendered before touching the action bar.
    await expect(page.getByRole('heading', { name: 'Attempt summary' })).toBeVisible();

    await page.getByRole('button', { name: 'Requeue', exact: true }).click();

    // Confirm dialog with the backoff select.
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Backoff').selectOption('300');
    await dialog.getByRole('button', { name: 'Requeue', exact: true }).click();

    // Success toast; dialog closes.
    await expect(page.getByText(/Requeued scheduling\.recalculate_schedule/)).toBeVisible();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
  });

  test('a requeue refused as already handled keeps the dialog open with the reason', async ({
    page,
  }) => {
    await setup(page);
    // Registered after setup, so it takes priority over the shared handler: the
    // task was requeued from another tab and its workflow has stamped it retried,
    // so the server refuses with the view's real 400 `{detail}` body.
    const refusal = "Cannot requeue a task with status 'retried'.";
    await page.route('**/api/v1/admin/failed-tasks/ft-1/requeue/', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ detail: refusal }),
      }),
    );
    await page.goto('/settings/health/dead-letters?selected=ft-1');
    await expect(page.getByRole('heading', { name: 'Attempt summary' })).toBeVisible();

    await page.getByRole('button', { name: 'Requeue', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Requeue', exact: true }).click();

    // The inline alert names the server's reason and the dialog stays open, so the
    // operator is not left believing the requeue went through.
    await expect(dialog.getByRole('alert')).toHaveText(refusal);
    await expect(dialog).toBeVisible();
    await expect(page.getByText(/Requeued scheduling\.recalculate_schedule/)).toHaveCount(0);
  });

  test('drop one with a note confirms and toasts', async ({ page }) => {
    await setup(page);
    await page.goto('/settings/health/dead-letters?selected=ft-1');
    await expect(page.getByRole('heading', { name: 'Attempt summary' })).toBeVisible();

    await page.getByRole('button', { name: 'Drop', exact: true }).click();

    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/Note/).fill('vendor relay down');
    await dialog.getByRole('button', { name: 'Drop', exact: true }).click();

    await expect(page.getByText(/Dropped scheduling\.recalculate_schedule/)).toBeVisible();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
  });

  test('bulk requeue-all over the current filter set confirms and toasts', async ({ page }) => {
    await setup(page);
    await page.goto('/settings/health/dead-letters');

    // The bulk bar advertises the current filter count.
    await expect(page.getByText('scheduling.recalculate_schedule', { exact: true }).first()).toBeVisible();
    await page.getByRole('button', { name: /Requeue all \(1\)/ }).click();

    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /Requeue 1/ }).click();

    await expect(page.getByText(/Requeued 1 task\./)).toBeVisible();
  });
});

// The OTLP telemetry-export config is discoverable in the settings rail (#2250) and,
// since #2298, renders inline on the consolidated page — the rail "Observability"
// item deep-links to that section (/settings#observability) rather than a separate
// page. The standalone /settings/observability route still exists for bookmarks.
test.describe('Workspace Settings → Observability (#2250)', () => {
  test('has a rail entry that deep-links to the Observability section', async ({ page }) => {
    await setup(page);
    await page.goto('/settings/health');
    await expect(page.getByRole('heading', { name: 'System health' })).toBeVisible();

    // Observability stays discoverable by name in the rail (#2250). Since #2298 it
    // is a scroll-anchor rail item (a button that deep-links to /settings#observability
    // — the target is asserted in workspaceNav.test.tsx) rather than a route departure.
    // Scope to the rail nav; the overview body also has a "Configure in Observability"
    // cross-link that would otherwise collide in strict mode.
    const rail = page.getByRole('navigation', { name: 'Settings sections' });
    await expect(rail.getByRole('button', { name: 'Observability' })).toBeVisible();
  });

  test("System Health's status line cross-links to the Observability page", async ({ page }) => {
    await setup(page);
    await page.goto('/settings/health');
    await expect(page.getByRole('heading', { name: 'System health' })).toBeVisible();

    await page.getByRole('link', { name: /Configure in Observability/i }).click();
    await expect(page).toHaveURL(/\/settings\/observability$/);
    await expect(page.getByRole('heading', { name: 'Telemetry' })).toBeVisible();
  });

  test('offers guided setup when export is unconfigured', async ({ page }) => {
    await setup(page, { telemetry: TELEMETRY_UNCONFIGURED });
    await page.goto('/settings/observability');
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();

    await expect(page.getByText('Not configured')).toBeVisible();
    await expect(page.getByText('Export is off — no collector endpoint set')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Grafana Tempo' })).toBeVisible();
    await expect(page.getByText(/OTEL_EXPORTER_OTLP_ENDPOINT=/)).toBeVisible();

    await page.getByRole('button', { name: 'Helm values' }).click();
    const helm = page.getByText(/helm upgrade trueppm/);
    await expect(helm).toBeVisible();
    // #2879: the snippet must emit the chart's observability.otlp block. A
    // top-level `envFrom:` is a LIST, and Helm replaces lists — pasting it dropped
    // the operator's trueppm-env Secret and crash-looped the migrate init container.
    await expect(helm).toContainText('observability:');
    await expect(helm).toContainText('headersSecret:');
    await expect(helm).not.toContainText('envFrom:');
    await expect(helm).not.toContainText('extraEnv');
  });

  test('Test export golden path reports a collector ACK', async ({ page }) => {
    await setup(page, { testResult: TELEMETRY_TEST_SUCCESS });
    await page.goto('/settings/observability');
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();

    await page.getByRole('button', { name: 'Test export' }).click();
    await expect(page.getByText('Collector accepted the canary span')).toBeVisible();
    await expect(page.getByText(/the export path from this pod is working/i)).toBeVisible();
  });

  test('Test export surfaces a failure outcome', async ({ page }) => {
    await setup(page, { testResult: TELEMETRY_TEST_FAILURE });
    await page.goto('/settings/observability');
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();

    await page.getByRole('button', { name: 'Test export' }).click();
    await expect(page.getByText('Export could not reach the collector')).toBeVisible();
  });

  test('shows the live export strip with per-signal counts when healthy (#2109)', async ({ page }) => {
    // Default fixture is exporting with a healthy live block on both signals.
    await setup(page);
    await page.goto('/settings/observability');
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();

    await expect(page.getByText(/Live export/)).toBeVisible();
    await expect(page.getByText(/1,204 spans/)).toBeVisible();
    await expect(page.getByText(/340 metric points/)).toBeVisible();
    // Healthy → no alert.
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('raises a stalled alert on the live strip when the collector goes silent (#2109)', async ({
    page,
  }) => {
    await setup(page, { telemetry: TELEMETRY_LIVE_STALLED });
    await page.goto('/settings/observability');
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();

    const alert = page.getByRole('alert');
    await expect(alert).toContainText(/Export stalled/);
    await expect(alert).toContainText(/connection refused/);
  });

  test('falls back to a muted note when the metrics store is unreachable (#2109)', async ({
    page,
  }) => {
    await setup(page, { telemetry: TELEMETRY_LIVE_UNAVAILABLE });
    await page.goto('/settings/observability');
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();

    await expect(page.getByText(/Live export stats are unavailable/)).toBeVisible();
    // Config posture still renders — the strip failure never blanks the card.
    await expect(page.getByText('otel-collector.internal:4317')).toBeVisible();
  });

  test('re-reads the live strip on demand (#2880)', async ({ page }) => {
    // The strip reports "8s ago · 1,204 spans" — true only when fetched. It shipped
    // onto a page pinned to poll:false, so a stall beginning after load was
    // invisible and nothing on the success path could re-read it. Counting the
    // requests is what proves the button reaches the network rather than just
    // rendering; asserting the numbers again would pass on a frozen page.
    await setup(page);
    // Registered AFTER setup on purpose: Playwright matches routes in reverse
    // registration order, so a counter added first would be shadowed by setup's
    // own handler and would sit at zero while the test still passed.
    let reads = 0;
    await page.route('**/api/v1/health/system/', async (r) => {
      reads += 1;
      await r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FIXTURE_HEALTH),
      });
    });
    await page.goto('/settings/observability');
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();
    await expect(page.getByText(/1,204 spans/)).toBeVisible();

    const before = reads;
    await page.getByRole('button', { name: 'Refresh live export stats' }).click();
    // Well under the routed page's 10s background poll, so only the click can
    // account for the increment.
    await expect.poll(() => reads, { timeout: 3000 }).toBeGreaterThan(before);
  });

  test('hides the program/project scope segments (workspace-only tool) (#2251)', async ({ page }) => {
    await setup(page);
    await page.goto('/settings/observability');
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();

    // Inapplicable scopes are hidden, not shown disabled with a false imperative.
    await expect(page.getByRole('button', { name: 'Program', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Project', exact: true })).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// #3350 — the RequireAdminSettings gate.
//
// The guard used to redirect only on a positively-resolved
// `can_access_admin_settings === false` and fall through otherwise, so a
// /auth/me that was loading, had failed, or omitted the field admitted a
// non-admin to the System Health tools. It now renders the absence instead, and
// the two halves of that absence render differently on purpose. Mirrors the
// #3330 block in `workspace-settings.spec.ts` for the sibling guard.
//
// Every route in this file is `RequireAdminSettings`-wrapped, so these run
// against the real guard rather than a stand-in.
// ---------------------------------------------------------------------------
test.describe('Workspace Settings → admin-settings gate (#3350)', () => {
  const pj = (data: unknown) => JSON.stringify(data);

  // The guard wraps THREE route groups, and a vitest that mocks the hook cannot
  // see whether a given route is actually wrapped. So the two verdicts that prove
  // the wiring — a positive refusal and a non-answer — are asserted per route,
  // over the two this spec can reach. (`/programs/:id/settings`, the third, is
  // covered in `program-general-settings.spec.ts`, which has the program mocks.)
  // The render-state tests below are route-independent and run once.
  const GUARDED_ROUTES = [
    { path: '/settings/health', heading: 'System health' },
    { path: '/settings/observability', heading: 'Observability' },
  ] as const;
  // Non-zero denominator: a loop over an emptied array passes silently.
  test('GUARDED_ROUTES lists both admin-settings routes', () => {
    expect(GUARDED_ROUTES).toHaveLength(2);
  });

  for (const { path, heading } of GUARDED_ROUTES) {
    test(`redirects a non-admin off ${path}`, async ({ page }) => {
      await setup(page);
      // Registered after setup so it wins (last-registered route).
      await page.route('**/api/v1/auth/me/', (r) =>
        r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({ ...FIXTURE_ME, can_access_admin_settings: false }),
        }),
      );

      await page.goto(path);

      await expect(page).toHaveURL(/\/me\/settings\/notifications/);
      await expect(page.getByRole('heading', { name: heading })).toHaveCount(0);
    });

    test(`a payload omitting can_access_admin_settings is not a yes on ${path}`, async ({
      page,
    }) => {
      await setup(page);
      // The exact shape ~30 specs mocked before this issue, and the one the old
      // guard admitted on. `can_access_admin_settings` is a declared MeSerializer
      // field, so this payload is unrepresentable in production — but the guard
      // must not treat an absent verdict as a positive one.
      const meWithoutField: Record<string, unknown> = { ...FIXTURE_ME };
      delete meWithoutField.can_access_admin_settings;
      await page.route('**/api/v1/auth/me/', (r) =>
        r.fulfill({ status: 200, contentType: 'application/json', body: pj(meWithoutField) }),
      );

      await page.goto(path);

      await expect(
        page.getByRole('alert').filter({ hasText: "Couldn't confirm your settings access." }),
      ).toBeVisible();
      await expect(page.getByRole('heading', { name: heading })).toHaveCount(0);
    });
  }

  test('a slow /auth/me holds a skeleton, then admits the admin — never a flash-redirect', async ({
    page,
  }) => {
    await setup(page);
    // Registered after setup so it only defers the response, not its body.
    await delayRoute(page, '**/api/v1/auth/me/');

    await page.goto('/settings/health');

    const skeleton = page.getByRole('status', { name: 'Loading settings…' });
    await expect(skeleton).toBeVisible();
    // The whole point of the decision: a slow read is not a verdict, so the real
    // admin stays put and gets the page once the answer lands.
    await expect(skeleton).toHaveCount(0, { timeout: 10_000 });
    await expect(page).toHaveURL(/\/settings\/health$/);
    await expect(page.getByRole('heading', { name: 'System health' })).toBeVisible();
  });

  test('a failed /auth/me shows an error with a retry — not the tools, not a redirect, not an endless skeleton', async ({
    page,
  }) => {
    await setup(page);
    let meCalls = 0;
    await page.route('**/api/v1/auth/me/', (r) => {
      meCalls += 1;
      return r.fulfill({ status: 500, contentType: 'application/json', body: pj({}) });
    });

    await page.goto('/settings/health');

    const alert = page
      .getByRole('alert')
      .filter({ hasText: "Couldn't confirm your settings access." });
    await expect(alert).toBeVisible();
    // Fail closed: the tools never render behind the error.
    await expect(page.getByRole('heading', { name: 'System health' })).toHaveCount(0);
    // …and fail closed without locking a real admin out: no bounce off the route.
    await expect(page).toHaveURL(/\/settings\/health$/);
    // Rule 246 / #3298 — a terminal failure must not read as "still loading".
    await expect(page.getByRole('status', { name: 'Loading settings…' })).toHaveCount(0);

    // `retry: false` on the query makes one failure terminal, so Retry is the
    // only way back short of a page reload. Assert it actually re-reads.
    const before = meCalls;
    await alert.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.poll(() => meCalls).toBeGreaterThan(before);
  });
});
