import axios from 'axios';
import { honorKillSwitch } from '@/lib/pwa/registerServiceWorker';
import type { AxiosRequestConfig } from 'axios';
import { clearSessionCache, useAuthStore } from '@/stores/authStore';
// Imported from the module, not the barrel: the barrel also exports `ToastHost`, and
// pulling a React component into the API client's module graph is a cycle waiting to
// happen.
import { toast } from '@/components/Toast/toast';
import { subscribeAuthMessages } from '@/lib/authBroadcast';
import { clearUserData, onUserDataCleared, queryClient } from '@/lib/queryClient';
import { isSameUser } from '@/lib/userId';
import type { CurrentUser } from '@/hooks/useCurrentUser';
import { DEMO_REFUSAL_TOAST, DEMO_TRY_LABEL, isDemoReadOnlyRefusal } from '@/lib/demoReadOnly';
import { DEMO_INSTALL_HREF } from '@/lib/demoInstall';
import { isDemoReadOnlySync } from '@/hooks/useDemoMode';
import { withChangesetHints } from '@/lib/changesetHints';
import { recordServerAck } from '@/stores/syncStatusStore';

declare module 'axios' {
  interface AxiosRequestConfig {
    /**
     * Set by a caller that renders the read-only demo's refusal on a surface of its
     * own (ADR-1197 D3) — today only the Schedule commit popover, which is already
     * anchored at the moved bar. The global toast below stands down for it so the
     * visitor is not told the same thing twice in two places.
     */
    demoRefusalHandled?: boolean;
    /**
     * Send with exactly this access token instead of the one the store holds now.
     * The PWA outbox replay pins the token `/auth/me/` confirmed belongs to the user
     * who queued the write, so a refresh elsewhere in the tab cannot change whose
     * session the write goes out under between the check and the send.
     */
    pinnedAccessToken?: string;
    /**
     * On a 401, reject with the original error instead of refreshing and replaying
     * the request. The refresh stores whatever token the shared cookie mints, which
     * after a sign-in in a sibling tab can be ANOTHER user's, and the replay would
     * then send this write as them. The outbox replay sets it, treats the 401 as
     * transient, and confirms identity again through `/auth/me/` before its next send.
     */
    skipAuthRefresh?: boolean;
  }
}

export const apiClient = axios.create({
  baseURL: '/api/v1',
  headers: {
    'Content-Type': 'application/json',
  },
  // Bound every request so a stalled response (proxy black-hole, half-open
  // connection — plausible on the flaky networks this product targets) surfaces
  // as an error instead of an infinite `role="status"` skeleton (#2051). A
  // timeout becomes an Axios error → a TanStack Query error → the existing
  // QueryErrorState retry, rather than a spinner that never resolves. Long,
  // user-initiated import/export and file-upload calls opt out per-request with
  // an inline `timeout: 0` in their config — a large MSP import, an export
  // bundle download, or an attachment upload legitimately exceeds this, and a
  // hang there is already visible via that flow's own progress affordance.
  timeout: 30_000,
  // Send the httpOnly refresh cookie on same-origin requests so the refresh
  // endpoint receives it (#897). The cookie is Path-scoped to the refresh
  // endpoint, so it is only actually attached to refresh requests.
  withCredentials: true,
});

/**
 * Mark the session as expired and notify listeners.
 *
 * Single helper so every 401-recovery failure path clears tokens, flips the
 * `sessionExpired` store flag, and dispatches the legacy DOM event in one
 * step. The store flag drives the SessionExpiredBanner render; the event
 * survives for tests / non-React code that listens for it.
 *
 * `confirmed` says the server itself refused the session (a 401), as opposed to a
 * refresh that failed on a network error, a timeout or a 5xx. Only a confirmed
 * refusal is told to sibling tabs (#4296): they share the refresh cookie, so a
 * real refusal is theirs too, but a server blip seen here says nothing about the
 * cookie and must not sign out every healthy tab of the origin. This tab's own
 * behavior is the same either way.
 */
function expireSession(confirmed: boolean): void {
  useAuthStore.getState().markSessionExpired({ broadcast: confirmed });
  window.dispatchEvent(new CustomEvent('auth:sessionExpired'));
}

/** No HTTP response while the browser reports no network at all. */
function isOfflineFailure(error: unknown): boolean {
  return (
    axios.isAxiosError(error) &&
    error.response === undefined &&
    typeof navigator !== 'undefined' &&
    navigator.onLine === false
  );
}

/** The server answered 401: the session itself was refused, not merely unreachable. */
function isConfirmedRefusal(error: unknown): boolean {
  return axios.isAxiosError(error) && error.response?.status === 401;
}

// Attach JWT access token to every request — and short-circuit when the
// session has already been marked expired so queued mutations don't burn
// retry budget bouncing through the 401 → refresh → fail → expire loop (#352).
apiClient.interceptors.request.use((config) => {
  const { accessToken, sessionExpired } = useAuthStore.getState();
  if (sessionExpired) {
    // Synchronous abort: surface as a generic, cause-agnostic error to the
    // caller's onError — this message reaches SyncStatusModal's "Last error"
    // text verbatim (via useSyncStatus/readError), so it must not claim
    // "expired" any more than the banner copy does (#4256).
    return Promise.reject(new Error('Signed out'));
  }
  const token = config.pinnedAccessToken ?? accessToken;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  // A write about to go out on a token a 401 refresh minted that no identity check has
  // confirmed yet: check it now, before it leaves the tab, or a retried edit would go
  // out as whoever the shared cookie belongs to with no 401 to stop it. A pinned token
  // is the outbox's, already confirmed. Synchronous otherwise, as before.
  //
  // The changeset grouping hints (ADR-1477 §3) are attached only to a write that is
  // certain to be sent, so after the check: attaching them consumes the "start a new
  // group" boundary, and a refused write must leave it for the next one that goes out.
  if (
    token &&
    config.pinnedAccessToken === undefined &&
    unverifiedTokens.has(token) &&
    isWriteMethod(config.method)
  ) {
    return confirmIdentityForWrite(token).then(() => withChangesetHints(config));
  }
  return withChangesetHints(config);
});

// Track whether a token refresh is already in-flight to prevent concurrent retries.
let refreshPromise: Promise<string> | null = null;

/**
 * Whether a 401 is waiting on the in-flight refresh. Its token is then unverified
 * whoever started the refresh: the 401 interceptor, `bootstrapAccessToken` or
 * `adoptSiblingSession`.
 */
let refreshServes401 = false;

/** The token the in-flight refresh has already put in the store, until it ends. */
let refreshStoredToken: string | null = null;

/** Every refresh ends here, so the next one starts from a clean slate. */
function endRefreshFlight(): void {
  refreshPromise = null;
  refreshServes401 = false;
  refreshStoredToken = null;
}

/**
 * Put a freshly minted token in the store. A token a 401 is waiting for is marked
 * unverified BEFORE the store holds it, so no write can pick it up unmarked, not even
 * one a store subscriber issues synchronously.
 */
function storeMintedToken(token: string, options?: { broadcast?: boolean }): void {
  if (refreshServes401) markUnverified(token);
  refreshStoredToken = token;
  useAuthStore.getState().setAccessToken(token, options);
}

/**
 * Tell the in-flight refresh, if any, that a 401 now waits on it. A refresh that has
 * already stored its token (but not ended) has that token marked here instead, so the
 * mark never depends on which of the two happened first.
 */
function claimRefreshFor401(): void {
  refreshServes401 = true;
  if (refreshStoredToken !== null) markUnverified(refreshStoredToken);
}

/** Web Lock name that serializes cookie refreshes across every tab of this origin. */
export const REFRESH_LOCK_NAME = 'trueppm-auth-refresh';

/**
 * How long to wait before the single retry of a refused refresh. Long enough for a
 * sibling tab's in-flight rotation response (and its `Set-Cookie`) to land.
 */
export const REFRESH_RETRY_DELAY_MS = 300;

const REFRESH_TIMEOUT_MS = 30_000;

function postCookieRefresh() {
  // The refresh token lives in an httpOnly cookie (#897), not in the store or
  // the request body. `withCredentials` sends that cookie; the server reads it,
  // rotates it (sets a fresh cookie), and returns only a new access token. We
  // never see or send the refresh token from JavaScript.
  //
  // Bounded like every apiClient call: this request runs while holding the
  // cross-tab refresh lock, so a hung response would otherwise stall the refresh
  // of every tab of the origin, not just this one.
  return axios.post<{ access: string }>(
    '/api/v1/auth/token/refresh/',
    {},
    { withCredentials: true, timeout: REFRESH_TIMEOUT_MS },
  );
}

/**
 * One cookie refresh, tolerant of a sibling tab having just rotated the cookie.
 *
 * Every tab shares ONE refresh cookie, and the server rotates it and blacklists
 * the value it consumed (ROTATE_REFRESH_TOKENS + BLACKLIST_AFTER_ROTATION). A tab
 * whose request carries the value a sibling has just rotated is refused with 401
 * even though the session is alive — that refusal surfaced as a false "Your
 * session expired" on reload (#4247). The retry re-sends with whatever the jar now
 * holds, which is the sibling's rotated value. Only a 401 is retried, and only
 * once: a genuinely dead session (logout, revocation, TTL) is refused again and
 * still expires. No server-side grace for the consumed token is needed, so the
 * #2999 revocation guarantee is untouched.
 */
async function postCookieRefreshWithSiblingRetry() {
  try {
    return await postCookieRefresh();
  } catch (error: unknown) {
    if (!axios.isAxiosError(error) || error.response?.status !== 401) throw error;
    await new Promise((resolve) => setTimeout(resolve, REFRESH_RETRY_DELAY_MS));
    return postCookieRefresh();
  }
}

/**
 * Run `fn` while holding the cross-tab refresh lock, when the browser has one.
 *
 * `refreshPromise` only coalesces refreshes within ONE tab. The Web Lock extends
 * that to every tab of the origin: a reloading tab waits for a sibling's in-flight
 * rotation to finish (its response, and therefore its `Set-Cookie`, has landed by
 * the time the lock is released) and then refreshes with the rotated cookie,
 * instead of racing it with the stale one (#4247). Browsers without the Locks API
 * fall back to the retry in `postCookieRefreshWithSiblingRetry`.
 */
function withCrossTabRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  // The DOM lib types `navigator.locks` as always present; it is not (jsdom, older
  // embedded WebViews), so this check is load-bearing at runtime.
  const locks: LockManager | undefined =
    typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return fn();
  return requestRefreshLock(locks, fn);
}

/** Wait on a sibling's refresh this long before saying so in the status bar (#4296). */
export const LOCK_STALL_NOTICE_MS = 1_000;

/**
 * Give up waiting for the lock after this long and refresh anyway (#4296). A hung
 * refresh in one tab holds the lock for up to `REFRESH_TIMEOUT_MS`, and every other
 * tab used to sit silent behind it for that whole time. Shorter than the hold, so a
 * waiter always outlives the stall. The worst case of falling through is the race
 * the lock exists to prevent, which `postCookieRefreshWithSiblingRetry` already absorbs.
 */
export const LOCK_WAIT_MS = 6_000;

async function requestRefreshLock<T>(locks: LockManager, fn: () => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let acquired = false;
  const setWaiting = useAuthStore.getState().setWaitingOnSiblingTab;
  const noticeTimer = setTimeout(() => setWaiting(true), LOCK_STALL_NOTICE_MS);
  const giveUpTimer = setTimeout(() => controller.abort(), LOCK_WAIT_MS);
  try {
    return await (locks.request(REFRESH_LOCK_NAME, { signal: controller.signal }, () => {
      acquired = true;
      clearTimeout(noticeTimer);
      clearTimeout(giveUpTimer);
      setWaiting(false);
      return fn();
    }) as Promise<T>);
  } catch (error: unknown) {
    // Only an abort of the WAIT falls through; an error from `fn` itself propagates.
    if (!acquired && error instanceof DOMException && error.name === 'AbortError') {
      setWaiting(false);
      return fn();
    }
    throw error;
  } finally {
    clearTimeout(noticeTimer);
    clearTimeout(giveUpTimer);
    setWaiting(false);
  }
}

async function refreshAccessToken(): Promise<string> {
  const response = await withCrossTabRefreshLock(postCookieRefreshWithSiblingRetry);
  const newAccessToken = response.data.access;
  storeMintedToken(newAccessToken);
  return newAccessToken;
}

/**
 * Re-mint this tab's token after a sibling tab signed in (#4296).
 *
 * The sibling may have signed in as a DIFFERENT user, and this tab's cache still
 * holds the previous user's reads. So before the token is stored (which lifts the
 * expired state and puts the cache back on screen as live), ask `/auth/me/` with
 * the new token who it belongs to, and clear the cache unless it is provably the
 * same user. A failed or impossible identity check counts as "changed": clearing costs a refetch,
 * keeping the wrong user's data costs a disclosure. Plain `axios`, not `apiClient`:
 * the latter refuses every request while `sessionExpired` is still true.
 */
async function adoptSiblingSession(): Promise<string> {
  const previous = queryClient.getQueryData<CurrentUser>(['current-user']);
  const response = await withCrossTabRefreshLock(postCookieRefreshWithSiblingRetry);
  const token = response.data.access;
  // No cached identity to compare against (the shell's `/auth/me/` read never
  // landed) proves nothing either way, so it is treated as a change too.
  let sameUser = false;
  if (previous) {
    try {
      const me = await axios.get<CurrentUser>('/api/v1/auth/me/', {
        headers: { Authorization: `Bearer ${token}` },
        timeout: REFRESH_TIMEOUT_MS,
      });
      sameUser = isSameUser(me.data.id, previous.id);
    } catch {
      sameUser = false;
    }
  }
  // The offline My Work copy goes too: it is read only where identity cannot be checked.
  if (!sameUser) clearUserData();
  // The sibling already announced the sign-in; do not echo it back.
  storeMintedToken(token, { broadcast: false });
  return token;
}

/**
 * Mint an access token from the httpOnly refresh cookie on app bootstrap.
 *
 * Since #897 the access token is in memory only, so on a fresh page load,
 * reload, or deep-link it starts null even when `isAuthenticated` is true (the
 * persisted hint). Without this, the first wave of data queries would all fire
 * unauthenticated, take a 401, and recover only via the reactive per-request
 * refresh-retry — a 401 storm that also thrashes the WebSocket as the token
 * flips null→fresh, and that does not reliably hydrate a page within a normal
 * timeout (#911). Calling this once before the protected app renders restores
 * the pre-#897 invariant that a valid token is present after hydration.
 *
 * Shares the single-flight `refreshPromise` with the 401 interceptor so a
 * concurrent reactive refresh and this bootstrap refresh coalesce into one
 * network call. Returns true on success; on failure marks the session expired
 * (mirroring the interceptor's terminal path) and returns false.
 */
export async function bootstrapAccessToken(): Promise<boolean> {
  try {
    refreshPromise ??= refreshAccessToken().finally(endRefreshFlight);
    await refreshPromise;
    return true;
  } catch (error: unknown) {
    // Cold launch with no network (the installed app opened on a job site,
    // ADR-1523 §4): the session was not refused, it is unreachable. Expiring it
    // would put the sign-in modal over the offline shell. Leave it alone; the
    // first request after reconnecting gets a 401 and refreshes as usual.
    if (isOfflineFailure(error)) return false;
    expireSession(isConfirmedRefusal(error));
    return false;
  }
}

/** The token last checked by {@link confirmIdentityForWrite}, and its verdict. */
let identityVerdict: { token: string; verdict: Promise<'same' | 'different' | 'unknown'> } | null =
  null;

/** The id of the user this tab held when a token was marked; `null` when it held none. */
type HeldUserId = CurrentUser['id'] | null;

/**
 * How many unverified tokens are remembered. A tab that only reads never confirms one,
 * so each refresh adds an entry; the oldest is dropped past this. A dropped token is
 * many refreshes old and long expired, so a write carrying it gets a 401 and a new,
 * marked token rather than going out.
 */
const MAX_UNVERIFIED_TOKENS = 16;

/**
 * Every token a 401 waited for that no identity check has confirmed as the user this
 * tab already held, with that user's id as of the moment the token arrived.
 *
 * A token is added when the refresh a 401 waits on stores it (the read-triggered
 * refresh included, and a `bootstrapAccessToken` or `adoptSiblingSession` refresh a 401
 * coalesced onto), and removed ONLY by a `same` verdict for that exact token. Nothing
 * else moves a mark: a refusal for an older token leaves the tab's current token marked,
 * however the refresh and the check interleave. The minted token stays the tab's token
 * so reads keep working, and the request interceptor checks every write that would
 * carry a marked one. A token nobody 401'd onto (page load, sign-in, SSO, the demo
 * session) is a different string and is never marked: a fresh tab holds no earlier
 * identity, and its paused mutations do not survive a reload.
 *
 * The held id is recorded here, not read from the cache at check time, because reads
 * keep working on an unverified token: the shell's own `/auth/me/` read can refetch
 * under it and overwrite the cached identity with the token's owner, after which a
 * comparison against the cache would pass for anyone.
 */
const unverifiedTokens = new Map<string, HeldUserId>();

/**
 * Mark `token` unverified, recording who this tab held. When the tab's current token
 * is itself unverified, its recorded user carries over: the cache may already describe
 * that token's owner.
 */
function markUnverified(token: string): void {
  if (unverifiedTokens.has(token)) return;
  const current = useAuthStore.getState().accessToken;
  const inherited = current === null ? undefined : unverifiedTokens.get(current);
  unverifiedTokens.set(
    token,
    inherited === undefined
      ? (queryClient.getQueryData<CurrentUser>(['current-user'])?.id ?? null)
      : inherited,
  );
  if (unverifiedTokens.size > MAX_UNVERIFIED_TOKENS) {
    const oldest = unverifiedTokens.keys().next();
    if (!oldest.done) unverifiedTokens.delete(oldest.value);
  }
}

/** Test seam: forget every unverified-token mark between cases. */
export function resetUnverifiedTokenForTests(): void {
  unverifiedTokens.clear();
  refreshServes401 = false;
  refreshStoredToken = null;
}

function isWriteMethod(method: string | undefined): boolean {
  const verb = (method ?? 'get').toLowerCase();
  return verb !== 'get' && verb !== 'head';
}

/** Forget the cached verdict: a sign-out or user switch makes it describe a past session. */
export function resetIdentityVerdictCache(): void {
  identityVerdict = null;
}
onUserDataCleared(resetIdentityVerdictCache);
// The user this tab held is gone with their data (sign-out, a proven mismatch, a
// sibling's sign-in as someone else), so no marked token has an earlier user to protect
// any more. The marks stay: each is compared with the identity the cache holds next,
// and its writes are refused until one lands.
onUserDataCleared(() => {
  for (const token of unverifiedTokens.keys()) unverifiedTokens.set(token, null);
});

const IDENTITY_UNCONFIRMED_MESSAGE =
  'Could not confirm who you are signed in as, so the change was not sent';

/**
 * Whether sending a write under the refresh-minted `token` keeps it the same user's.
 * Runs on the 401 replay of a write and, while `token` is still unverified, on every
 * later write that would carry it (see {@link unverifiedTokens}). Reads never come
 * here: they carry no authority to misattribute.
 *
 * The token's owner is compared with the user this tab held when the token arrived
 * (recorded with the mark), or with the cached identity when none was recorded: the tab
 * held nobody then, or their data has been cleared since.
 *
 * Fails closed, like `adoptSiblingSession`: a write is refused when there is no
 * identity to compare against (the shell's `/auth/me/` read never landed), when the
 * check itself fails, and when the token belongs to someone else. A write cannot be
 * issued before sign-in (login and SSO completion use plain `axios`, not this client),
 * and a signed-in token is a different string from any marked one, so refusing here
 * cannot break the first-login flow. Only a proven MISMATCH clears the user's data: a
 * transient check failure refuses just this write and leaves the cache and every other
 * paused offline edit intact, because the failure proves nothing about who the cookie
 * belongs to and wiping would silently drop unrelated queued work. A refused token
 * keeps its mark (only a `same` verdict removes one) and its failed verdict is not
 * cached, so the next write that would carry it is checked again. One check serves
 * every write coalesced onto the same token.
 */
async function confirmIdentityForWrite(token: string): Promise<void> {
  const heldId =
    unverifiedTokens.get(token) ?? queryClient.getQueryData<CurrentUser>(['current-user'])?.id;
  if (heldId === undefined) throw new Error(IDENTITY_UNCONFIRMED_MESSAGE);
  if (identityVerdict?.token !== token) {
    const verdict = axios
      .get<CurrentUser>('/api/v1/auth/me/', {
        headers: { Authorization: `Bearer ${token}` },
        timeout: REFRESH_TIMEOUT_MS,
      })
      .then((me): 'same' | 'different' => (isSameUser(me.data.id, heldId) ? 'same' : 'different'))
      .catch((): 'unknown' => 'unknown');
    identityVerdict = { token, verdict };
  }
  const result = await identityVerdict.verdict;
  if (result === 'same') {
    unverifiedTokens.delete(token);
    return;
  }
  if (result === 'unknown') {
    if (identityVerdict?.token === token) identityVerdict = null;
    throw new Error(IDENTITY_UNCONFIRMED_MESSAGE);
  }
  // Paused OR pending: `resumePausedMutations` flips each resumed mutation's
  // `isPaused` to false (TanStack's `continue` action) before its request reaches
  // this check, so a paused-only count reads ~0 at exactly this moment. That makes the
  // count an upper bound, and the toast says so: a pending mutation whose request
  // already left on a token that was still valid is counted too, though it was sent.
  const dropped = queryClient
    .getMutationCache()
    .getAll()
    .filter((m) => m.state.isPaused || m.state.status === 'pending').length;
  clearUserData();
  if (dropped > 0) {
    toast.error(
      `Up to ${dropped} unsent ${dropped === 1 ? 'change was' : 'changes were'} discarded because another user signed in`,
    );
  }
  throw new Error('Signed in as a different user');
}

// 401 interceptor with single-flight token refresh and original request retry
apiClient.interceptors.response.use(
  (response) => response,
  async (error: unknown) => {
    // The read-only demo's refusal is a designed surface, not an error (ADR-1197 D3):
    // an `info` toast, never the red one, and only for writes that have no anchored
    // affordance of their own. The rejection still propagates below — every downstream
    // `onError` (the preview overlay's write included) depends on it.
    // Gated on BOTH facts, like the overlay write in `useTaskMutations`: the code is
    // the server's word for this refusal, and `isDemoReadOnlySync()` is what says this
    // deployment is actually the demo. Without the second, any future 403 carrying
    // that code on a real install would tell the user their change "wasn't saved
    // because this is a read-only demo" when it was refused for a real reason — D3's
    // failure mode, inverted.
    if (
      isDemoReadOnlyRefusal(error) &&
      isDemoReadOnlySync() &&
      error.config?.demoRefusalHandled !== true
    ) {
      toast.linked(DEMO_REFUSAL_TOAST, { label: DEMO_TRY_LABEL, href: DEMO_INSTALL_HREF });
    }
    if (!axios.isAxiosError(error) || error.response?.status !== 401) {
      const err = error instanceof Error ? error : new Error(String(error));
      throw err;
    }

    const originalRequest = error.config as AxiosRequestConfig & { _retried?: boolean };

    // The caller handles its own 401 (see `skipAuthRefresh`): no refresh, no replay,
    // and no sign-out — a 401 on a pinned token says that token is stale, not that
    // the session is gone.
    if (originalRequest.skipAuthRefresh) throw error;

    // Prevent infinite retry loops
    if (originalRequest._retried) {
      // A freshly minted token was refused: the server's own answer.
      expireSession(true);
      throw new Error('Signed out');
    }

    originalRequest._retried = true;

    let newAccessToken: string;
    try {
      // The token this 401 waits for is unverified until a check says otherwise,
      // however the refresh was triggered and whoever started it: a read's 401 mints
      // the same shared-cookie token a later write would carry.
      claimRefreshFor401();
      // Coalesce concurrent 401s onto a single refresh attempt
      refreshPromise ??= refreshAccessToken().finally(endRefreshFlight);

      newAccessToken = await refreshPromise;
    } catch (refreshError: unknown) {
      expireSession(isConfirmedRefusal(refreshError));
      throw new Error('Signed out');
    }

    // Outside the try on purpose: the session is proven valid once the refresh
    // succeeds, so a failure of the replayed request (500, network, 403) is that
    // request's own error and must not sign the user out. A second 401 is
    // handled by the `_retried` guard above.
    // A WRITE is replayed under the token the shared cookie just minted, which after a
    // sibling tab's sign-in can be another user's. This is the path a paused offline
    // mutation (ADR-0205) takes when its token expired while it waited, so confirm the
    // minted token still belongs to the user this tab held before sending it.
    if (isWriteMethod(originalRequest.method)) await confirmIdentityForWrite(newAccessToken);

    originalRequest.headers ??= {};
    (originalRequest.headers as Record<string, string>)['Authorization'] =
      `Bearer ${newAccessToken}`;

    return apiClient(originalRequest);
  },
);

/**
 * Mirror session changes made in a sibling tab (#4296). Messages carry no token: a
 * restored tab re-mints its own from the shared refresh cookie. Each branch only
 * acts when this tab is in a state the message changes, which also ends any
 * ping-pong between tabs.
 */
subscribeAuthMessages((type) => {
  const state = useAuthStore.getState();
  switch (type) {
    case 'expired':
      // A tab sitting on /login holds no session to lose.
      if (state.isAuthenticated && !state.sessionExpired)
        state.markSessionExpired({ broadcast: false });
      break;
    case 'readonly':
      // Honor the choice only where this tab has content to keep viewing.
      if (state.sessionExpired && state.sessionExpiredCanView)
        state.enterReadOnlyMode({ broadcast: false });
      break;
    case 'cleared':
      // Same as this tab's own menu sign-out: the tokens AND the previous user's
      // cached reads go, so nothing of theirs stays in this tab's memory.
      if (state.isAuthenticated || state.sessionExpired) {
        state.clearTokens({ broadcast: false });
        clearSessionCache();
      }
      break;
    case 'restored':
      if (state.sessionExpired) {
        // Failure leaves this tab expired: its own Sign in is still there, and a
        // failed attempt here must not re-expire the tab that just signed in.
        refreshPromise ??= adoptSiblingSession().finally(endRefreshFlight);
        void refreshPromise.catch(() => undefined);
      }
      break;
  }
});

// Service-worker kill switch (ADR-1523 §2): any API response, success or error,
// carrying `X-TruePPM-Service-Worker: disable` unregisters the worker and drops its
// caches. Registered LAST (tests index the earlier interceptors by position) and never
// alters the response: it sees the final outcome, after any 401 refresh-and-retry.
apiClient.interceptors.response.use(
  (response) => {
    honorKillSwitch(response.headers);
    if (isWriteMethod(response.config?.method)) recordServerAck(response.headers.date);
    return response;
  },
  (error: unknown) => {
    if (axios.isAxiosError(error)) honorKillSwitch(error.response?.headers);
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  },
);
