import { useEffect, useRef, useState, useId, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { queryClient } from '@/lib/queryClient';
import type { CurrentUser } from '@/hooks/useCurrentUser';
import { ONBOARDING_PATH, safeLandingPath } from '@/features/me/landing';
import { useFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { HOME_PATH } from '@/features/shell2/homeModel';
import { LogoMark } from '@/components/Icons';
import { OSSChip } from '@/components/OSSChip';
import { discoverSsoProviders, ssoLoginUrl, type SsoProviderSummary } from '@/hooks/ssoLogin';
import { useApiReachability } from '@/hooks/useApiReachability';
import { useDemoMode } from '@/hooks/useDemoMode';
import { editionQueryOptions } from '@/hooks/useEdition';
import { docsUrl } from '@/lib/docsUrl';
import { useRateLimitCooldown } from '@/hooks/useRateLimitCooldown';
import { retryAfterSeconds, waitPhrase, isRateLimited } from '@/lib/rateLimit';
import { extractFormLevelMessage } from '@/lib/apiError';
import { clearSsoNext, stashSsoNext } from './ssoNext';
import { DemoLoginHint } from './DemoLoginHint';
import { requestSession } from './demoSession';
import { clearDemoSessionMarker, markDemoSession } from './demoMarker';
import { DemoModePanelNote } from './DemoModePanelNote';

/**
 * Post-login destination. A safe `next` deep link always wins, unchanged: a
 * shared board link must land on the board, not on Overview (#2061).
 *
 * When there is no safe `next`, defer to the server-resolved app front door
 * (ADR-0129) — `me.landing.path`, guarded by the same allowlist — instead
 * of the bare root. This means a contributor lands on My Work, a PM on a project
 * Overview, etc. directly, rather than bouncing through `/`'s RootRedirect.
 *
 * `next` is attacker-controllable via the query string, so it is validated as
 * a same-origin relative path before use to prevent an open redirect (#899):
 * anything not starting with a single `/`, any protocol-relative (`//`) or
 * backslash-smuggled (`/\`) value, and anything that resolves off-origin falls
 * through to the landing path (then `/` if that is also unavailable).
 */
export function loginRedirectDest(next: string, landingPath?: string): string {
  const fallback = landingPath ? safeLandingPath(landingPath) : '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return fallback;
  try {
    const u = new URL(next, window.location.origin);
    if (u.origin !== window.location.origin) return fallback;
  } catch {
    return fallback;
  }
  return next;
}

/**
 * Where sign-in lands when there is no safe `next` deep link.
 *
 * A workspace that has not finished first-run setup sends its admin to
 * `/onboarding` first. The server derives `onboarding_required` (workspace
 * ADMIN+ on a pending workspace), so the client only reads it. This is passed
 * as the landing, not the destination, so a safe `next` deep link still wins in
 * `loginRedirectDest`: setup never hijacks a link the user was following.
 * Otherwise shell v2's front door is `/home` (except on the read-only demo, which
 * keeps its curated landing) and v1 keeps the server's
 * `landing.path`.
 */
export function postLoginLanding(
  me: Pick<CurrentUser, 'onboarding_required' | 'landing'>,
  shellV2: boolean,
  demoReadOnly = false,
): string | undefined {
  if (me.onboarding_required === true) return ONBOARDING_PATH;
  // The read-only demo keeps its curated landing under shell v2 too.
  return shellV2 && !demoReadOnly ? HOME_PATH : me.landing?.path;
}

// Decorative mini-Gantt rows for the marketing panel.
const GANTT_ROWS = [
  { label: 'Engine integration', widthPct: 70, offsetPct: 10, variant: 'critical' as const },
  { label: 'Telemetry firmware', widthPct: 55, offsetPct: 18, variant: 'at-risk' as const },
  { label: 'Avionics PCBA', widthPct: 65, offsetPct: 25, variant: 'on-track' as const },
  { label: 'FAT review', widthPct: 4, offsetPct: 70, variant: 'milestone' as const },
] as const;

const MONTH_LABELS = ['MAY', 'JUN', 'JUL', 'AUG'];

const BAR_COLOR: Record<(typeof GANTT_ROWS)[number]['variant'], string> = {
  critical: 'bg-semantic-critical',
  'at-risk': 'bg-semantic-at-risk',
  'on-track': 'bg-semantic-on-track',
  milestone: '',
};

/**
 * Decorative static mini-Gantt used in the marketing panel.
 * The entire element is aria-hidden — it conveys no functional information.
 */
function MiniGantt() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-2">
      {GANTT_ROWS.map((row) => (
        <div key={row.label} className="flex items-center gap-3 h-5">
          <span className="text-xs text-chrome-text-secondary w-36 shrink-0 truncate">
            {row.label}
          </span>
          <div className="relative flex-1 h-4">
            {row.variant === 'milestone' ? (
              <div
                className="absolute top-0 h-4 w-4 flex items-center justify-center"
                style={{ left: `${row.offsetPct}%`, transform: 'translateX(-50%)' }}
              >
                {/* Milestone diamond — brand-accent amber, matching the Gantt
                    milestone color (rule 234). */}
                <div className="w-3 h-3 rotate-45 bg-brand-accent" />
              </div>
            ) : (
              <div
                className={`absolute top-0 h-full rounded-chip ${BAR_COLOR[row.variant]} opacity-80`}
                style={{ left: `${row.offsetPct}%`, width: `${row.widthPct}%` }}
              />
            )}
          </div>
        </div>
      ))}

      {/* Month axis */}
      <div className="flex mt-1" aria-hidden="true">
        {/* Spacer matching label width */}
        <div className="w-36 shrink-0" />
        <div className="flex-1 flex justify-between">
          {MONTH_LABELS.map((m) => (
            <span key={m} className="tppm-mono text-xs text-chrome-text-secondary">
              {m}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

export function LoginPage() {
  const [searchParams] = useSearchParams();
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);
  // After accepting a workspace invite (#2035) the user arrives here with their
  // just-set username pre-filled and a one-shot `welcome` flag, so they land on a
  // sign-in form that already knows who they are rather than a blank dead-end.
  const justAccepted = searchParams.get('welcome') === '1';
  const [email, setEmail] = useState(() => searchParams.get('u') ?? '');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(false);
  const cooldown = useRateLimitCooldown();
  const [error, setError] = useState<string | null>(null);
  // Which attempt produced the current `error`, so the email/password inputs are
  // marked `aria-invalid` only when the credential the visitor typed was refused —
  // a demo-sourced refusal says nothing about those (usually empty) fields (#4156).
  const [errorSource, setErrorSource] = useState<'demo' | 'credentials' | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Multi-provider SSO (#2108, ADR-0517). The login screen renders a button per
  // *enabled* provider, discovered on mount (domain-level only — no account
  // enumeration). `redirectingSlug` marks the provider we are handing off to.
  const [ssoProviders, setSsoProviders] = useState<SsoProviderSummary[]>([]);
  // Discovery has settled (success or degraded-to-empty). Gates the demo SSO docs link so
  // it never flashes before a configured provider's buttons replace it.
  const [ssoDiscovered, setSsoDiscovered] = useState(false);
  const [redirectingSlug, setRedirectingSlug] = useState<string | null>(null);

  const emailId = useId();
  const passwordId = useId();
  const rememberMeId = useId();
  const errorId = useId();

  const navigate = useNavigate();
  const pageQueryClient = useQueryClient();
  // Which control's sign-in is in flight — so only that button says it is busy.
  const [demoSigningIn, setDemoSigningIn] = useState(false);

  // Read-only demo mode (ADR-1197 D3). Both facts, never either alone: no published
  // credential means nothing for a visitor to sign in with, so a panel announcing a
  // demo they cannot enter would be worse than silence — and gating on the hint alone
  // would print a credential for any server that emits one, which is the free half of
  // the belt-and-braces the server's own emission gate already wears. The read costs
  // one public GET on this route and warms the cache the post-login shell reads.
  const { isDemoReadOnly, loginHint } = useDemoMode();
  const demoHint = isDemoReadOnly ? loginHint : null;

  // The web server answers minutes before the API does on a first install, so this
  // page can load while nobody can sign in. `recoveries` counts each time the API
  // came back, and `wasReachable` tells an outage from a first start.
  const { status: apiStatus, recheck: recheckApi } = useApiReachability();
  const [recoveries, setRecoveries] = useState(0);
  const [wasReachable, setWasReachable] = useState(false);
  const previousApiStatus = useRef(apiStatus);
  useEffect(() => {
    const recovered = previousApiStatus.current === 'unreachable' && apiStatus === 'reachable';
    previousApiStatus.current = apiStatus;
    if (apiStatus === 'reachable') setWasReachable(true);
    if (!recovered) return;
    setRecoveries((n) => n + 1);
    // `/edition/` settles once per session, failures included, so a read that failed
    // during startup would hide the demo's sign-in button until a reload.
    if (pageQueryClient.getQueryState(editionQueryOptions.queryKey)?.status === 'error') {
      void pageQueryClient.refetchQueries({ queryKey: editionQueryOptions.queryKey });
    }
  }, [apiStatus, pageQueryClient]);

  // Discover the enabled providers on mount so the screen can render a sign-in
  // button per provider, and again when the API comes back, since the first read
  // failed with it. `discoverSsoProviders` never throws — a failure degrades to an
  // empty list, leaving the password form as the only path.
  useEffect(() => {
    let active = true;
    void discoverSsoProviders().then((res) => {
      if (active) {
        setSsoProviders(res.providers);
        setSsoDiscovered(true);
      }
    });
    return () => {
      active = false;
    };
  }, [recoveries]);

  /**
   * Obtain a token, resolve the landing, and navigate. Shared by the password form
   * and the demo's one-click "Explore the demo" (#4153), which posts the published
   * credential to the SAME endpoint — no demo-only auth path exists, so D2's
   * allowlist, D1's method fence and D6's throttles apply to it unchanged.
   *
   * `source` attributes a 401 to the attempt that produced it (#4156): the demo
   * button submits a credential the visitor never typed, so blaming "your
   * password" is wrong for that attempt specifically. It is a call argument, not
   * component state, so there is nothing left over for a later, different-source
   * attempt to misread — each call's catch block only ever sees its own source.
   */
  async function signIn(
    username: string,
    pass: string,
    remember: boolean,
    source: 'demo' | 'credentials',
  ) {
    setError(null);
    setErrorSource(null);
    setIsSubmitting(true);

    try {
      const access = await requestSession(username, pass, remember);
      // Remember whether THIS browser now holds the shared demo account, so a later
      // failed refresh renews only a demo session and never swaps a real one (#4500).
      if (source === 'demo') markDemoSession();
      else clearDemoSessionMarker();

      // Resolve the server-decided front door (ADR-0129) for the no-`next` case.
      // Use bare axios with the just-minted access token (apiClient's interceptor
      // hasn't observed the new token yet, and importing apiClient here would
      // couple login to its module init). A network hiccup must not block
      // sign-in — fall back to bare `/`, whose RootRedirect resolves the same
      // landing once `me` is fetched into the cache.
      let landingPath: string | undefined;
      try {
        const me = await axios.get<CurrentUser>('/api/v1/auth/me/', {
          headers: { Authorization: `Bearer ${access}` },
        });
        queryClient.setQueryData(['current-user'], me.data);
        landingPath = postLoginLanding(me.data, shellV2, isDemoReadOnly);
      } catch {
        /* offline / slow — RootRedirect resolves the landing after navigation */
      }

      const next = searchParams.get('next') ?? '';
      void navigate(loginRedirectDest(next, landingPath), { replace: true });
    } catch (err: unknown) {
      // A 403 is a policy refusal that retrying cannot fix, so the server's own reason is
      // the useful text. Null for a proxy's HTML body, which takes the generic branch.
      const refusal =
        axios.isAxiosError(err) && err.response?.status === 403
          ? extractFormLevelMessage(err)
          : null;
      if (isRateLimited(err)) {
        // The stacked login throttles answer 429 with a Retry-After (#3563). Say it is
        // a wait, not a fault, and hold the form for that long so the user is not left
        // resubmitting into the same refusal.
        cooldown.start(err);
        setError(`Too many attempts. Try again ${waitPhrase(retryAfterSeconds(err))}.`);
        setErrorSource(source);
      } else if (axios.isAxiosError(err) && err.response?.status === 401) {
        if (source === 'demo') {
          // The shared demo credential is only ever refused when a sample reset
          // (#4152) is mid-cycle — the visitor typed nothing, so "Invalid email or
          // password" would blame them for a credential they never entered. Say
          // what actually happened and what to do about it.
          setError('The demo is resetting. Wait a minute, then try Explore the demo again.');
          setErrorSource('demo');
        } else {
          // Name BOTH identifiers the server actually checks (#3468). The field is
          // labeled Email because that is what an invited user has in hand, but the
          // token endpoint matches the username first and falls back to the email —
          // so a refusal that mentions only "email" sends the one user who signs in
          // with a username away from the identifier that would have worked.
          setError('Invalid email or password. You can also sign in with your username.');
          setErrorSource('credentials');
        }
      } else if (refusal) {
        setError(refusal);
        setErrorSource(source);
      } else {
        setError('An unexpected error occurred. Please try again.');
        setErrorSource(source);
        // The API may have gone away since the last check; if so, say that now.
        recheckApi();
      }
    } finally {
      setIsSubmitting(false);
      setDemoSigningIn(false);
    }
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void signIn(email, password, rememberMe, 'credentials');
  }

  /**
   * One click from the demo's front door to the demo (ADR-1197 Amendment 2026-09-26).
   * Session-only (`remember_me: false`): the account is shared, and a 30-day refresh
   * cookie on a borrowed machine is not something the visitor chose.
   */
  function exploreDemo() {
    if (!demoHint) return;
    setDemoSigningIn(true);
    void signIn(demoHint.username, demoHint.password, false, 'demo');
  }

  /**
   * Begin SSO for a specific provider. The handoff is a top-level browser
   * navigation (not a fetch) so the browser follows the 302 to the IdP and
   * carries the single-use `state` cookie the login endpoint sets (login-CSRF
   * binding, ADR-0517 §3.5).
   */
  function startSso(slug: string) {
    setRedirectingSlug(slug);
    // `?next=` is lost across the IdP round-trip; park the validated target for
    // SsoCompletePage to pick up (#3563). No (or an unsafe) target clears any stale one.
    const dest = loginRedirectDest(searchParams.get('next') ?? '');
    if (dest !== '/') stashSsoNext(dest);
    else clearSsoNext();
    window.location.assign(ssoLoginUrl(slug));
  }

  const canSubmit = email.trim() !== '' && password !== '' && !isSubmitting && !cooldown.active;

  return (
    <div className="min-h-screen grid grid-cols-1 md:grid-cols-2 bg-neutral-surface">
      {/* ── Left column: form ── */}
      <div className="flex flex-col justify-center px-10 py-16 md:px-20 gap-8">
        {/* Brand — duotone mark + two-color wordmark (brand v1.0, ADR-0103) */}
        <div className="flex items-center gap-2.5" role="img" aria-label="TruePPM">
          <LogoMark size={36} className="flex-shrink-0" />
          <span className="font-display text-2xl font-bold tracking-[-0.02em] leading-none">
            <span className="text-navy-700 dark:text-reversed">True</span>
            <span className="text-brand-primary">PPM</span>
          </span>
        </div>

        {/* Hero copy */}
        <div className="flex flex-col gap-1">
          <h1 className="text-[32px] font-semibold text-neutral-text-primary tracking-tight leading-tight">
            Welcome back
          </h1>
          <p className="text-sm text-neutral-text-secondary leading-relaxed">
            Sign in to keep your launch on schedule.
          </p>
        </div>

        {/* Post-invite welcome banner (#2035) — confirms the account is ready so
            the redirect from the invite screen reads as a success, not a bounce. */}
        {justAccepted && (
          <div
            role="status"
            className="rounded border border-semantic-on-track bg-semantic-on-track-bg p-3 text-sm text-neutral-text-primary"
          >
            Your account is ready. Sign in to get started.
          </div>
        )}

        {/* Always mounted, so the text is announced as a change to a region that was
            already there (rule 429). In the form column because the right-hand panel,
            which carries the status line, is hidden on a phone. */}
        <div
          role="status"
          data-testid="api-status"
          className="empty:sr-only rounded border border-semantic-warning bg-semantic-warning-bg p-3 text-sm text-neutral-text-primary"
        >
          {apiStatus === 'unreachable' &&
            (wasReachable
              ? 'The TruePPM server is not answering. This page keeps checking, so you do not need to reload.'
              : 'TruePPM is still starting. This can take a few minutes on a first install. This page keeps checking, so you do not need to reload.')}
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
          {/* Read-only demo entry (ADR-1197 D3, amended by #4153) — FIRST in the form
              and visible at every width: on the demo the bare origin lands on this
              screen, and one click into the demo is its primary action. The password
              form below stays usable for anyone who prefers it. */}
          {demoHint && (
            <DemoLoginHint
              hint={demoHint}
              onExplore={exploreDemo}
              disabled={isSubmitting}
              isSigningIn={demoSigningIn}
            />
          )}

          {/* Email */}
          <div className="flex flex-col gap-1">
            <label htmlFor={emailId} className="text-sm font-medium text-neutral-text-primary">
              Email
            </label>
            {/* `type="text"`, not `email`, because the server accepts a username
                here too (#3468) — `type="email"` puts a browser validation bubble and
                a red invalid state on a perfectly good username. `autoComplete` is the
                standard `username` token, which is what password managers key the
                identifier field on, whether the stored value is an email or not;
                `email` would stop a manager offering a saved username. */}
            <input
              id={emailId}
              type="text"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={isSubmitting}
              aria-invalid={error !== null && errorSource === 'credentials'}
              aria-describedby={error !== null ? errorId : undefined}
              placeholder="anna.khoury@example.com"
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="
                h-10 px-3 rounded border border-neutral-border
                bg-neutral-surface text-neutral-text-primary text-sm
                placeholder:text-neutral-text-secondary
                focus-visible:outline-none focus-visible:border-brand-primary
                focus-visible:ring-[3px] focus-visible:ring-brand-primary/20
                disabled:opacity-50 disabled:cursor-not-allowed
              "
            />
          </div>

          {/* Password — Forgot? link sits below the input so the keyboard tab
              order goes Email → Password → checkbox → Sign in without a detour
              through the recovery link in the middle of the credentials. */}
          <div className="flex flex-col gap-1">
            <label htmlFor={passwordId} className="text-sm font-medium text-neutral-text-primary">
              Password
            </label>
            <input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={isSubmitting}
              aria-invalid={error !== null && errorSource === 'credentials'}
              aria-describedby={error !== null ? errorId : undefined}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="
                h-10 px-3 rounded border border-neutral-border
                bg-neutral-surface text-neutral-text-primary text-sm font-mono
                focus-visible:outline-none focus-visible:border-brand-primary
                focus-visible:ring-[3px] focus-visible:ring-brand-primary/20
                disabled:opacity-50 disabled:cursor-not-allowed
              "
            />
            <div className="flex justify-end">
              {/* Self-service password reset (issue 765). Links to the public
                  /forgot-password flow; sits below the password input so the
                  keyboard tab order stays Email → Password → Forgot? → Keep me
                  signed in → Sign in without a detour through the recovery link in
                  the middle of the credentials. */}
              <Link
                to="/forgot-password"
                aria-label="Forgot password?"
                className="text-xs font-medium text-brand-primary hover:text-brand-primary-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded"
              >
                Forgot?
              </Link>
            </div>
          </div>

          {/* Remember me */}
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <div className="relative flex items-center justify-center w-4 h-4 shrink-0">
                <input
                  id={rememberMeId}
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="
                    w-4 h-4 rounded-chip border border-neutral-border
                    bg-neutral-surface text-brand-primary
                    checked:bg-brand-primary checked:border-brand-primary
                    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
                    cursor-pointer
                  "
                />
              </div>
              <label
                htmlFor={rememberMeId}
                className="text-xs text-neutral-text-secondary cursor-pointer select-none"
              >
                Keep me signed in for 30 days
              </label>
            </div>
            {/* Make the unchecked (session-only) behavior explicit for shared machines (#2246). */}
            <p className="text-xs text-neutral-text-secondary">
              Leave off on shared devices — you’ll be signed out when you close your browser.
            </p>
          </div>

          {/* Error */}
          {error !== null && (
            <p id={errorId} role="alert" className="text-sm text-semantic-critical">
              {error}
            </p>
          )}

          {/* Sign in button */}
          {/* In demo mode "Explore the demo" is the primary action, so Sign in takes
              the secondary recipe — one primary button per screen. */}
          <button
            type="submit"
            disabled={!canSubmit}
            // not a placeholder (rule 122 scope): disabled until the required input is provided, while the request is pending, or during a cooldown (boundary)
            className={
              demoHint
                ? `h-11 w-full rounded border border-neutral-border
              bg-neutral-surface-raised text-neutral-text-primary
              text-sm font-medium
              hover:bg-neutral-surface-sunken
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
              disabled:opacity-50 disabled:cursor-not-allowed
              transition-colors`
                : `h-11 w-full rounded bg-brand-primary text-neutral-text-inverse
              text-sm font-semibold
              hover:bg-brand-primary-dark
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
              disabled:opacity-50 disabled:cursor-not-allowed
              transition-colors`
            }
          >
            {isSubmitting && !demoSigningIn ? 'Signing in…' : 'Sign in'}
          </button>

          {/* SSO — basic OIDC/OAuth login against the operator's own IdP(s)
              (#2108, ADR-0517). Part of the Apache-2.0 community edition: the auth
              carve-out gates identity *governance* (SAML/SCIM/directory sync), not
              login federation — hence the OSS chip. One button per enabled
              provider; each is a top-level navigation to the RP login endpoint,
              which 302s to that IdP. The whole block is hidden when no provider is
              configured, so a password-only install shows no dangling divider. */}
          {ssoProviders.length > 0 && (
            <>
              <div className="flex items-center gap-3" aria-hidden="true">
                <div className="flex-1 h-px bg-neutral-border" />
                <span className="text-xs text-neutral-text-secondary">OR</span>
                <div className="flex-1 h-px bg-neutral-border" />
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex justify-center">
                  <OSSChip />
                </div>
                {ssoProviders.map((p) => (
                  <button
                    key={p.slug}
                    type="button"
                    onClick={() => startSso(p.slug)}
                    disabled={redirectingSlug !== null}
                    // not a placeholder (rule 122 scope): disabled while the request is pending
                    className="
                      h-11 w-full rounded border border-neutral-border
                      bg-neutral-surface-raised text-neutral-text-primary
                      text-sm font-medium
                      hover:bg-neutral-surface-sunken
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
                      disabled:opacity-50 disabled:cursor-not-allowed
                      transition-colors
                    "
                  >
                    {redirectingSlug === p.slug
                      ? 'Redirecting you securely…'
                      : `Continue with ${p.display_name}`}
                  </button>
                ))}
                {/* Polite live region so a screen-reader user hears the handoff. */}
                {redirectingSlug !== null && (
                  <p
                    role="status"
                    aria-live="polite"
                    className="text-xs text-neutral-text-secondary text-center"
                  >
                    Redirecting you to your identity provider securely…
                  </p>
                )}
              </div>
            </>
          )}

          {/* The public demo seeds no IdP (one shared credential, ADR-1197), so the block
              above renders nothing and an evaluator never learns SSO exists (#3972). Point
              at the docs instead. Demo-only: a password-only install keeps showing nothing. */}
          {demoHint && ssoDiscovered && ssoProviders.length === 0 && (
            <p className="text-xs text-neutral-text-secondary text-center">
              SSO/OIDC login is supported —{' '}
              <a
                href={docsUrl('administration/single-sign-on/')}
                target="_blank"
                rel="noopener noreferrer"
                className="text-brand-primary underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
              >
                see the docs
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            </p>
          )}
        </form>

        {/* Footer: TruePPM is self-hosted and invite-based, so there is no
            self-service signup. Direct the user to their admin rather than to a
            nonexistent /signup route. Team invites are tracked in issue 1410. */}
        <p className="text-xs text-neutral-text-secondary w-fit">
          Need access? Ask your workspace admin to invite you.
        </p>
      </div>

      {/* ── Right column: marketing panel ── */}
      <div className="hidden md:flex flex-col justify-between bg-chrome-surface relative overflow-hidden px-16 py-16">
        {/* Decorative grid overlay */}
        <svg
          aria-hidden="true"
          className="absolute inset-0 w-full h-full pointer-events-none"
          style={{ opacity: 0.35 }}
        >
          <defs>
            <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
              <path
                d="M 32 0 L 0 0 0 32"
                fill="none"
                stroke="currentColor"
                strokeWidth="0.5"
                className="text-chrome-text-secondary"
              />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#grid)" />
        </svg>

        {/* Content */}
        <div className="relative flex flex-col gap-8">
          {/* Status pill — theme-aware brand token; sage-400 (#66B998) is a
              dark-only weight (rule 143) and failed contrast (~2.5:1) on the
              light-mode chrome surface (#2183). */}
          <div className="inline-flex items-center gap-2 self-start">
            <div className="px-3 py-1 rounded-full text-xs font-semibold tracking-widest uppercase bg-brand-primary/10 text-brand-primary">
              <span
                className="inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle bg-brand-primary"
                aria-hidden="true"
              />
              CPM v{__APP_VERSION__} live
            </div>
          </div>

          {/* Headline */}
          <div className="flex flex-col gap-3">
            <h2 className="text-[28px] font-semibold text-chrome-text-primary leading-snug tracking-tight max-w-sm">
              Schedules that hold under pressure.
            </h2>
            <p className="text-sm text-chrome-text-secondary leading-relaxed max-w-sm">
              Critical-path scheduling, three-point estimates, and Monte Carlo forecasting — built
              for teams that ship to a launch window.
            </p>
          </div>

          {/* Mini Gantt */}
          <MiniGantt />
        </div>

        {/* Read-only demo announcement (ADR-1197 D3). Third flex child, so
            `justify-between` seats it below the mini-Gantt and above the footer. */}
        {demoHint && <DemoModePanelNote />}

        {/* Panel footer */}
        <p className="relative tppm-mono text-xs text-chrome-text-secondary">
          v{__APP_VERSION__} · build {__BUILD_SHA__}
          {apiStatus === 'reachable' && ' · status: operational'}
          {apiStatus === 'unreachable' && ' · status: not answering'}
        </p>
      </div>
    </div>
  );
}
