import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/** A toast Undo pressed offline is refused and comes back with the connection (#5618). */
const pj = (d: unknown) => JSON.stringify(d);
const list = (results: unknown[]) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});
const json = (d: unknown) => ({ status: 200, contentType: 'application/json', body: pj(d) });

for (const viewport of [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test(`muting from the inbox: offline Undo, then retry (${viewport.name})`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize(viewport);
    const patches: unknown[] = [];
    await page.addInitScript(() => {
      localStorage.setItem(
        'trueppm-auth',
        JSON.stringify({
          state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
          version: 0,
        }),
      );
    });
    await setupCatchAll(page);
    await page.route('**/api/v1/auth/me/', (r) =>
      r.fulfill(
        json({
          id: 'user-priya',
          username: 'priya',
          display_name: 'Priya',
          initials: 'PR',
          email: 'priya@example.com',
          max_project_role: 100,
          workspace_role: 100,
          can_access_admin_settings: false,
          default_landing: 'auto',
          landing: { intent: 'my_work', path: '/me/work', resolved_by: 'fallback' },
          hidden_views: [],
          role_context: 'unified',
          dnd_enabled: false,
        }),
      ),
    );
    await page.route('**/api/v1/me/notifications/**', (r) =>
      r.fulfill(
        json(
          list([
            {
              id: 'n1',
              recipient: 'user-priya',
              mention: null,
              event_type: 'task.assigned',
              subject: 'You were assigned a task',
              body: 'Pour footings',
              project: null,
              is_read: false,
              read_at: null,
              is_archived: false,
              snoozed_until: null,
              created_at: '2026-04-01T12:00:00Z',
            },
          ]),
        ),
      ),
    );
    const pref = {
      id: 1,
      event_type: 'task.assigned',
      channel: 'in_app',
      enabled: true,
      updated_at: '2026-04-01T00:00:00Z',
    };
    await page.route('**/api/v1/me/notification-preferences/', (r) =>
      r.fulfill(json(list([pref]))),
    );
    await page.route('**/api/v1/me/notification-preferences/1/', (r) => {
      patches.push(r.request().postDataJSON());
      return r.fulfill(json(pref));
    });

    await page.goto('/me/notifications');
    await page.getByRole('button', { name: 'Mute notifications like this' }).click();
    const undo = page.getByRole('button', { name: 'Undo mute' });
    await expect(undo).toBeVisible();

    await context.setOffline(true);
    await undo.click();
    await expect(
      page.getByText('You’re offline — nothing was changed. Undo comes back when you reconnect.'),
    ).toBeVisible();
    await expect(undo).toBeHidden();
    expect(patches).toEqual([{ enabled: false }]);

    await context.setOffline(false);
    await undo.click();
    await expect.poll(() => patches).toEqual([{ enabled: false }, { enabled: true }]);
  });
}
