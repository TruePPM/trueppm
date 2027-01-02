import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Project Settings → Integrations E2E (#638 / #600, ADR-0076).
 *
 * Covers the webhook + API-token CRUD UI that replaced the read-only summary:
 *   - golden path: both managers render their lists
 *   - opening the webhook editor (format picker + real-11-event picker)
 *   - API-token one-time reveal on create
 *   - empty + error states
 *   - the multi-project redirect shim at /settings/integrations
 */

const PROJECT_ID = 'e2e-integrations-00000000-0000-0000-0000-000000000569';
const PROJECT_ID_TWO = 'e2e-integrations-00000000-0000-0000-0000-000000000570';

const FIXTURE_PROJECT = {
  id: PROJECT_ID,
  name: 'Integrations Test Project',
  description: '',
  start_date: '2026-01-01',
  calendar: 'default',
  methodology: 'HYBRID',
};

const FIXTURE_PROJECT_TWO = { ...FIXTURE_PROJECT, id: PROJECT_ID_TWO, name: 'Second Project' };

const FIXTURE_ME = {
  can_access_admin_settings: true,
  id: 'user-alice',
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
};

const WEBHOOK = {
  id: 'wh-1',
  project: PROJECT_ID,
  program: null,
  user: null,
  url: 'https://hooks.slack.com/services/X/Y/Z',
  events: ['task.created'],
  format: 'slack',
  is_active: true,
  secret_set: true,
  consecutive_failures: 0,
  last_failure_at: null,
  last_failure_reason: '',
  disabled_at: null,
  disabled_reason: '',
  created_at: '2026-05-20T12:00:00Z',
  created_by: null,
};

const TOKEN = {
  id: 'tok-1',
  project: PROJECT_ID,
  program: null,
  name: 'CI Pipeline',
  token_prefix: 'tppm_a1b',
  status_map: {},
  created_by: null,
  created_at: '2026-05-15T00:00:00Z',
  last_used_at: '2026-05-20T11:00:00Z',
  revoked_at: null,
  is_revoked: false,
};

const pj = (data: unknown) => JSON.stringify(data);
const page1 = (results: unknown[]) =>
  pj({ count: results.length, next: null, previous: null, results });

async function commonRoutes(page: Page, projects: (typeof FIXTURE_PROJECT)[]) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  // Catch-all so no unmocked /api/v1 call 401s into the session-expired loop
  // (registered first; the specific routes below override it — last wins).
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);

  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: page1(projects) }),
  );
  for (const p of projects) {
    await page.route(`**/api/v1/projects/${p.id}/`, (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(p) }),
    );
  }
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/projects/*/presence/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  await page.route('**/api/v1/programs/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ results: [] }) }),
  );
}

/** Wire the webhook + token LIST endpoints with the given rows. */
async function listRoutes(
  page: Page,
  { webhooks, tokens }: { webhooks: unknown[]; tokens: unknown[] },
) {
  await page.route(`**/api/v1/projects/${PROJECT_ID}/webhooks/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: page1(webhooks) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/api-tokens/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: page1(tokens) }),
  );
}

/**
 * Open the page and wait for both integration lists to be answered.
 *
 * The first assertion after a bare `goto` has to cover the app boot and the whole
 * consolidated settings page inside the 5 s expect window. On a loaded runner
 * (the MR soak job: 8 workers on 4 cores) that is not enough, and the test fails
 * with "element(s) not found" on a page that has not rendered yet. The list
 * responses are the signal that the Integrations section has mounted.
 */
async function openIntegrations(page: Page) {
  const lists = ['webhooks', 'api-tokens'].map((kind) =>
    page.waitForResponse(
      (r) => r.url().endsWith(`/projects/${PROJECT_ID}/${kind}/`) && r.request().method() === 'GET',
    ),
  );
  await page.goto(`/projects/${PROJECT_ID}/settings/integrations`);
  await Promise.all(lists);
}

test.describe('Project Integrations — CRUD UI', () => {
  test('renders both managers with their lists', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [WEBHOOK], tokens: [TOKEN] });

    await openIntegrations(page);

    // exact: the shell's sr-only page <h1> reads "Project settings: Integrations
    // Test Project" (#2204), which substring-matches a bare "Integrations".
    await expect(page.getByRole('heading', { name: 'Integrations', exact: true })).toBeVisible();
    await expect(page.getByText('Outbound webhooks')).toBeVisible();
    await expect(page.getByText('Inbound API tokens')).toBeVisible();
    await expect(page.getByText('https://hooks.slack.com/services/X/Y/Z')).toBeVisible();
    await expect(page.getByText('CI Pipeline')).toBeVisible();
    await expect(page.getByRole('button', { name: 'New webhook' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create token' })).toBeVisible();
    // Connector catalog (#588, corrected in #1622): shipped connectors under
    // "Available now", genuinely-future ones under "Coming soon".
    await expect(page.getByRole('heading', { name: 'Available now' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Coming soon' })).toBeVisible();
  });

  test('opens the webhook editor with the real event catalog', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [], tokens: [] });

    await openIntegrations(page);
    await page.getByRole('button', { name: 'New webhook' }).click();

    const dialog = page.getByRole('dialog', { name: 'New webhook' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('task.assigned')).toBeVisible();
    // Every backend event is offered, not just the task cohort — the picker
    // shipped 11 of 19 for two releases (#2883). A pytest gate
    // (test_web_event_catalog_covers_every_backend_event) binds events.ts to
    // WebhookEventType; these spot-checks assert the picker actually renders them.
    await expect(dialog.getByText('sprint.closed', { exact: true })).toBeVisible();
    await expect(dialog.getByText('risk.escalated', { exact: true })).toBeVisible();
    await expect(dialog.getByText('baseline.captured', { exact: true })).toBeVisible();
    await expect(dialog.getByText('comment.created', { exact: true })).toBeVisible();
    // The most recent cohort carries a "new" badge.
    await expect(dialog.getByText('new').first()).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Create webhook' })).toBeVisible();
  });

  test('preserves a subscription the picker cannot render (#2883)', async ({ page }) => {
    // The regression this guards: the modal narrowed a saved webhook to its own
    // catalog and PATCHed the narrowed list, so editing an API-created webhook
    // silently deleted the subscriptions the picker did not know about.
    const WIDE = { ...WEBHOOK, events: ['task.created', 'portfolio.rebalanced'] };
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [WIDE], tokens: [] });
    await page.route(`**/api/v1/projects/${PROJECT_ID}/webhooks/${WIDE.id}/`, (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WIDE) }),
    );

    await openIntegrations(page);
    await page.getByRole('button', { name: 'Edit' }).first().click();

    const dialog = page.getByRole('dialog', { name: 'Edit webhook' });
    await expect(dialog.getByText('Other subscriptions')).toBeVisible();
    await expect(dialog.getByText('2 selected')).toBeVisible();

    const patchReq = page.waitForRequest(
      (req) => req.url().includes(`/webhooks/${WIDE.id}/`) && req.method() === 'PATCH',
    );
    // Save is gated on a change (web-rule 217): fix the URL, the story this guards.
    await dialog.getByPlaceholder(/hooks\.slack\.com/).fill('https://example.com/fixed');
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    const body = (await (await patchReq).postDataJSON()) as { events: string[] };
    expect(body.events).toContain('portfolio.rebalanced');
  });

  test('generates a signing secret and shows it exactly once (#2885)', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [], tokens: [] });

    let postBody: Record<string, unknown> = {};
    await page.route(`**/api/v1/projects/${PROJECT_ID}/webhooks/`, async (r) => {
      if (r.request().method() === 'POST') {
        postBody = r.request().postDataJSON() as Record<string, unknown>;
        await r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: pj({ ...WEBHOOK, id: 'wh-new', secret: 'generated-256-bit-value' }),
        });
        return;
      }
      await r.fulfill({ status: 200, contentType: 'application/json', body: page1([]) });
    });

    await openIntegrations(page);
    await page.getByRole('button', { name: 'New webhook' }).click();

    const dialog = page.getByRole('dialog', { name: 'New webhook' });
    await dialog.getByPlaceholder('hooks.slack.com/services').fill('https://example.com/hooks/ci');
    await dialog.getByText('task.assigned', { exact: true }).click();
    // Generation is the default, so no secret field is even rendered.
    await expect(dialog.getByPlaceholder('whsec_')).toBeHidden();
    await dialog.getByRole('button', { name: 'Create webhook' }).click();

    // The 201 echoes the secret once — the modal must show it, not discard it.
    await expect(page.getByRole('heading', { name: 'Webhook created' })).toBeVisible();
    await expect(page.getByLabel('Generated signing secret')).toHaveValue(
      'generated-256-bit-value',
    );
    expect(postBody).not.toHaveProperty('secret');
  });

  test('creates a webhook — POST dispatched and the new row appears', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [], tokens: [] });

    const NEW_WEBHOOK = { ...WEBHOOK, id: 'wh-new', url: 'https://example.com/hooks/ci' };
    // Stateful: GET returns [] until the POST lands, then the new row (the create
    // hook invalidates + refetches the list).
    let created = false;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/webhooks/`, (r) => {
      if (r.request().method() === 'POST') {
        created = true;
        return r.fulfill({ status: 201, contentType: 'application/json', body: pj(NEW_WEBHOOK) });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: page1(created ? [NEW_WEBHOOK] : []),
      });
    });

    await openIntegrations(page);
    await page.getByRole('button', { name: 'New webhook' }).click();

    const dialog = page.getByRole('dialog', { name: 'New webhook' });
    await dialog.getByPlaceholder('hooks.slack.com/services').fill('https://example.com/hooks/ci');
    // Opt out of the generated secret to exercise the hand-typed path. The value
    // must clear the 32-character server floor, which the modal now checks
    // client-side (#2885).
    await dialog.getByLabel(/Generate a secret for me/).uncheck();
    await dialog.getByPlaceholder('whsec_').fill(`whsec_${'a'.repeat(40)}`);
    await dialog.getByText('task.assigned', { exact: true }).click(); // subscribe to ≥1 event

    const postReq = page.waitForRequest(
      (req) => req.url().includes(`/projects/${PROJECT_ID}/webhooks/`) && req.method() === 'POST',
    );
    await dialog.getByRole('button', { name: 'Create webhook' }).click();
    await postReq;

    await expect(dialog).toBeHidden();
    const section = page.locator('[data-settings-section="integrations"]');
    await expect(section.getByText('https://example.com/hooks/ci')).toBeVisible();
  });

  test('deletes a webhook — confirm dispatches DELETE and the row disappears', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [], tokens: [] });

    let deleted = false;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/webhooks/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: page1(deleted ? [] : [WEBHOOK]),
      }),
    );
    await page.route(`**/api/v1/projects/${PROJECT_ID}/webhooks/${WEBHOOK.id}/`, (r) => {
      if (r.request().method() === 'DELETE') {
        deleted = true;
        return r.fulfill({ status: 204, contentType: 'application/json', body: '' });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WEBHOOK) });
    });

    await openIntegrations(page);
    const section = page.locator('[data-settings-section="integrations"]');
    const row = section.getByRole('listitem').filter({ hasText: WEBHOOK.url });
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: 'Delete' }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Delete webhook?' });
    await expect(confirm).toBeVisible();

    const delReq = page.waitForRequest(
      (req) => req.url().includes(`/webhooks/${WEBHOOK.id}/`) && req.method() === 'DELETE',
    );
    await confirm.getByRole('button', { name: 'Delete webhook' }).click();
    await delReq;

    // Assert the confirm dialog closed before checking the row is gone: its body
    // ("This stops deliveries to {url}…") also contains WEBHOOK.url, so a broad
    // section-scoped getByText(url) matched both the row span and the dialog <p>
    // mid-close — a strict-mode collision that raced green and only failed under
    // CI shard load. Scope to the listitem row (the dialog <p> is not a listitem).
    await expect(confirm).toBeHidden();
    await expect(row).toBeHidden();
    await expect(section.getByText(/No webhooks yet/i)).toBeVisible();
  });

  test('reveals a new API token exactly once', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [], tokens: [] });
    await page.route(`**/api/v1/projects/${PROJECT_ID}/api-tokens/`, (r) => {
      if (r.request().method() === 'POST') {
        return r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: pj({ ...TOKEN, id: 'tok-new', token: 'tppm_THE_RAW_SECRET_VALUE' }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: page1([]) });
    });

    await openIntegrations(page);
    await page.getByRole('button', { name: 'Create token' }).click();

    const dialog = page.getByRole('dialog', { name: 'Create API token' });
    await dialog.getByPlaceholder('e.g. Jira Production').fill('My CI token');
    await dialog.getByRole('button', { name: 'Create token' }).click();

    await expect(page.getByText(/only time you.ll see this token/i)).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'New API token' })).toHaveValue(
      'tppm_THE_RAW_SECRET_VALUE',
    );
  });

  test('mints a read-only token with an expiry, and shows a server refusal', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [], tokens: [] });
    const bodies: unknown[] = [];
    await page.route(`**/api/v1/projects/${PROJECT_ID}/api-tokens/`, (r) => {
      if (r.request().method() !== 'POST') {
        return r.fulfill({ status: 200, contentType: 'application/json', body: page1([]) });
      }
      bodies.push(r.request().postDataJSON());
      return bodies.length === 1
        ? r.fulfill({
            status: 400,
            contentType: 'application/json',
            body: pj({ expires_at: ['expires_at must be within 365 days for an api:read token.'] }),
          })
        : r.fulfill({
            status: 201,
            contentType: 'application/json',
            body: pj({
              ...TOKEN,
              id: 'tok-read',
              scopes: ['api:read'],
              token: 'tppm_THE_READ_ONLY_VALUE',
            }),
          });
    });

    await openIntegrations(page);
    await page.getByRole('button', { name: 'Create token' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create API token' });
    await dialog.getByPlaceholder('e.g. Jira Production').fill('Status dashboard');
    await expect(
      page.getByText(/full schedule, including task notes, as MS Project XML/),
    ).toBeVisible();
    await dialog.getByRole('radio', { name: /Read-only/ }).check();
    const submit = dialog.getByRole('button', { name: 'Create token' });

    await submit.click();
    await expect(dialog.getByRole('alert')).toHaveText(/must expire/);
    expect(bodies).toHaveLength(0);

    const expiry = dialog.getByLabel(/Expiration/);
    await expiry.fill((await expiry.getAttribute('min'))!);
    await submit.click();
    await expect(dialog.getByRole('alert')).toHaveText(/within 365 days/);

    await submit.click();
    await expect(page.getByRole('textbox', { name: 'New API token' })).toHaveValue(
      'tppm_THE_READ_ONLY_VALUE',
    );
    expect(bodies[1]).toMatchObject({ name: 'Status dashboard', scopes: ['api:read'] });
    expect((bodies[1] as { expires_at: string }).expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test('does not offer mcp:read at project scope; points at Personal Settings (#2890)', async ({
    page,
  }) => {
    // This spec used to assert the opposite — that the project surface mints an
    // mcp:read token and reveals a claude_desktop_config.json snippet. That token
    // has a null owner, and TokenIsOwnerScoped (#1712) 401s exactly those on the
    // MCP read surface, so the generated config failed at the MCP server's
    // boot-time verify_auth() with nothing pointing at why. The 201 mock hid it:
    // the real API now rejects the scope here.
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [], tokens: [] });

    await openIntegrations(page);
    await page.getByRole('button', { name: 'Create token' }).click();

    const dialog = page.getByRole('dialog', { name: 'Create API token' });
    await expect(dialog.getByRole('radio', { name: /Read-only for AI assistants/i })).toHaveCount(
      0,
    );
    await expect(dialog.getByLabel('claude_desktop_config.json snippet')).toHaveCount(0);

    // The signpost: this is the page a user looks on for "connect an AI assistant".
    await expect(dialog.getByRole('link', { name: /Personal Settings/i })).toHaveAttribute(
      'href',
      '/me/settings/api-tokens',
    );
  });

  test('shows empty states when there are no integrations', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await listRoutes(page, { webhooks: [], tokens: [] });

    await openIntegrations(page);

    await expect(page.getByText(/No webhooks yet/i)).toBeVisible();
    await expect(page.getByText(/No tokens yet/i)).toBeVisible();
  });

  test('shows an error + Retry when the webhook list fails', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT]);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/webhooks/`, (r) =>
      r.fulfill({ status: 500, contentType: 'application/json', body: pj({ detail: 'boom' }) }),
    );
    await page.route(`**/api/v1/projects/${PROJECT_ID}/api-tokens/`, (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: page1([]) }),
    );

    await openIntegrations(page);

    // Scope to the Integrations section: the consolidated page (ADR-0146) mounts
    // every section, and sibling sections backed only by the catch-all mock
    // render their own "Retry" error states — so an unscoped Retry collides.
    const section = page.locator('[data-settings-section="integrations"]');
    await expect(section.getByText(/Couldn.t load webhooks/i)).toBeVisible();
    await expect(section.getByRole('button', { name: 'Retry' })).toBeVisible();
  });
});

test.describe('Workspace integrations redirect shim', () => {
  test('renders multi-project picker when the user has 2+ projects', async ({ page }) => {
    await commonRoutes(page, [FIXTURE_PROJECT, FIXTURE_PROJECT_TWO]);

    await page.goto('/settings/integrations');

    await expect(
      page.getByRole('heading', { name: /Which project's integrations/i }),
    ).toBeVisible();
    // The workspace `/settings/integrations` shim (IntegrationsRedirect) renders
    // OUTSIDE SettingsShell now (ADR-0146) — it's a standalone redirect page, not
    // a consolidated section — so there's no `settings-content-scroll` panel.
    // Scope to the main content region to keep the picker links disambiguated
    // from the redesigned sidebar (#959) project rows.
    const picker = page.getByRole('main');
    await expect(
      picker.getByRole('link', { name: 'Integrations Test Project', exact: true }),
    ).toBeVisible();
    await expect(picker.getByRole('link', { name: 'Second Project', exact: true })).toBeVisible();
  });
});
