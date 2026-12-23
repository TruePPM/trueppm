import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Project Settings → Lifecycle → Export bundle E2E (#1266, ADR-0219).
 *
 * The async export bundle card: click "Export bundle…" → POST enqueues a job →
 * the card polls the job endpoint → once ready it offers "Download bundle". Also
 * covers the failure state (job status: failed → error alert). All backend calls
 * are mocked via page.route() so no running backend is required.
 */

const SEED_DOC = {
  schema_version: '1.0',
  program: { slug: 'apollo', name: 'Apollo', methodology: 'HYBRID' },
  projects: [{ slug: 'apollo', name: 'Apollo', methodology: 'HYBRID' }],
};

const ME_ID = 'user-alice';
const PROJECT_ID = 'e2e-export-00000000-0000-0000-0000-000000001266';
const JOB_ID = 'job-00000000-0000-0000-0000-000000001266';

const FIXTURE_ME = {
  can_access_admin_settings: true,
  id: ME_ID,
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
};

const FIXTURE_PROJECT = {
  id: PROJECT_ID,
  server_version: 1,
  name: 'Atlas Migration',
  code: 'atlas',
  start_date: '2026-01-01',
  calendar: 'default',
  methodology: 'HYBRID',
};

const ADMIN_MEMBERSHIP = {
  id: 'mem-self',
  server_version: 1,
  project: PROJECT_ID,
  user: ME_ID,
  user_detail: { id: ME_ID, username: 'alice', email: 'alice@example.com' },
  role: 300,
  role_label: 'Project Admin',
};

type Page = import('@playwright/test').Page;

function job(status: string, extra: Record<string, unknown> = {}) {
  return {
    id: JOB_ID,
    project: PROJECT_ID,
    status,
    file_size: status === 'success' ? 4096 : null,
    error_detail: '',
    expires_at: null,
    created_at: '2026-07-05T00:00:00Z',
    started_at: null,
    completed_at: null,
    download_url:
      status === 'success'
        ? `/api/v1/projects/${PROJECT_ID}/export/jobs/${JOB_ID}/download/`
        : null,
    ...extra,
  };
}

interface SetupOptions {
  /** `encryption_mode` the mocked jobs report (issue 2400). */
  encryption?: 'none' | 'passphrase';
  /** Collects each POST body so a spec can assert what was sent. */
  posted?: unknown[];
  /** Answer the POST with a 400 field error instead of a job. */
  rejectStart?: boolean;
}

async function setup(page: Page, jobStatus: 'success' | 'failed', opts: SetupOptions = {}) {
  const encryption = { encryption_mode: opts.encryption ?? 'none' };
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  const pj = (data: unknown) => JSON.stringify(data);

  await setupCatchAll(page);

  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [FIXTURE_PROJECT], count: 1, next: null, previous: null }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_PROJECT) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([ADMIN_MEMBERSHIP]) }),
  );

  // POST enqueue → 202 pending. GET (sync seed) → a small JSON doc.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/export/`, async (route) => {
    if (route.request().method() === 'POST') {
      opts.posted?.push(route.request().postDataJSON());
      if (opts.rejectStart) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: pj({ encryption: { passphrase: ['Use a passphrase of at least 12 characters.'] } }),
        });
        return;
      }
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: pj(job('pending', encryption)),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: pj(SEED_DOC) });
  });

  // Poll + download (registered AFTER the export/ route so it wins for jobs URLs).
  await page.route(`**/api/v1/projects/${PROJECT_ID}/export/jobs/**`, async (route) => {
    if (route.request().url().endsWith('/download/')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/gzip',
        body: Buffer.from([0x1f, 0x8b, 0x08, 0x00]),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj(
        job(jobStatus, {
          ...encryption,
          ...(jobStatus === 'failed' ? { error_detail: 'disk full' } : {}),
        }),
      ),
    });
  });
}

test.describe('Project export bundle card', () => {
  test('golden path — queue then download the async bundle', async ({ page }) => {
    await setup(page, 'success');
    await page.goto(`/projects/${PROJECT_ID}/settings/lifecycle`);

    const startButton = page.getByRole('button', { name: 'Export bundle…' });
    await expect(startButton).toBeVisible();
    await startButton.click();

    // Once the (first) poll resolves to success the button flips to Download.
    const downloadButton = page.getByRole('button', { name: 'Download bundle' });
    await expect(downloadButton).toBeVisible();

    // Clicking it triggers an authenticated blob download.
    const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()]);
    expect(download.suggestedFilename()).toBe('project-atlas.tar.gz');
  });

  test('failure state — a failed job surfaces an error alert', async ({ page }) => {
    await setup(page, 'failed');
    await page.goto(`/projects/${PROJECT_ID}/settings/lifecycle`);

    await page.getByRole('button', { name: 'Export bundle…' }).click();

    // Scoped by text: other settings cards render their own role="alert" when
    // their (unmocked) reads fail, so a bare getByRole('alert') is a strict-mode
    // violation whenever one of them resolves first.
    const alert = page.getByRole('alert').filter({ hasText: 'Export failed' });
    await expect(alert).toBeVisible();
  });

  test('encrypted bundle — passphrase is sent once and the download is named .age', async ({
    page,
  }) => {
    const posted: unknown[] = [];
    await setup(page, 'success', { encryption: 'passphrase', posted });
    await page.goto(`/projects/${PROJECT_ID}/settings/lifecycle`);

    await page.getByRole('radio', { name: 'Passphrase' }).check();
    const startButton = page.getByRole('button', { name: 'Export bundle…' });
    await expect(startButton).toBeDisabled();
    await page.getByLabel(/Choose a passphrase/).fill('correct horse battery');
    await page.getByLabel('Confirm passphrase').fill('correct horse battery');
    await page.getByRole('checkbox', { name: /lost passphrase can’t be recovered/ }).check();
    await startButton.click();

    // The POST leaves a tick after click() resolves, so poll for it rather than read it at once.
    await expect
      .poll(() => posted)
      .toEqual([{ encryption: { mode: 'passphrase', passphrase: 'correct horse battery' } }]);
    await expect(page.getByTestId('export-encryption-state')).toHaveText(
      'Encrypted with a passphrase',
    );
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download bundle' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('project-atlas.tar.gz.age');
  });

  test('encrypted bundle — a refused start surfaces an error', async ({ page }) => {
    await setup(page, 'success', { rejectStart: true });
    await page.goto(`/projects/${PROJECT_ID}/settings/lifecycle`);

    await page.getByRole('radio', { name: 'Passphrase' }).check();
    await page.getByLabel(/Choose a passphrase/).fill('correct horse battery');
    await page.getByLabel('Confirm passphrase').fill('correct horse battery');
    await page.getByRole('checkbox', { name: /lost passphrase can’t be recovered/ }).check();
    await page.getByRole('button', { name: 'Export bundle…' }).click();

    await expect(
      page.getByRole('alert').filter({ hasText: 'Request failed with status code 400' }),
    ).toBeVisible();
  });
});
