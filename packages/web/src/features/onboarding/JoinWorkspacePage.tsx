import { useEffect, useId, useState, type FormEvent } from 'react';
import axios, { isAxiosError } from 'axios';
import { Button } from '@/components/Button';

type Outcome = 'idle' | 'sent' | 'invalid' | 'bad_email' | 'rate_limited' | 'error';

/** Token from `#<token>`; the fragment never reaches a server or its logs. */
export function tokenFromHash(hash: string): string {
  return hash.startsWith('#') ? hash.slice(1) : hash;
}

/**
 * Public landing page for a shared invite link (`/join#<token>`). Redeeming the
 * link only asks the server to email an invite to the address typed here; the
 * account is created from that email's accept link, so this page never takes a
 * password. Bare axios, like the other public auth pages: there is no session.
 */
export function JoinWorkspacePage() {
  const emailId = useId();
  const [token] = useState(() => tokenFromHash(window.location.hash));
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(token ? 'idle' : 'invalid');

  // The token is a bearer secret: once read, drop it from the address bar and
  // the history entry so it is not left for a shoulder-surfer, a screenshot or
  // the back button. `replaceState` keeps the router's own location untouched.
  useEffect(() => {
    if (window.location.hash) {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + window.location.search,
      );
    }
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await axios.post('/api/v1/workspace/invites/accept/link/', { token, email: email.trim() });
      setOutcome('sent');
    } catch (err: unknown) {
      const status = isAxiosError(err) ? err.response?.status : undefined;
      // A 400 naming `email` is a typo the person can fix; the token is kept in
      // memory (the hash is already gone), so the form stays and resubmits.
      const data: unknown = isAxiosError(err) ? err.response?.data : undefined;
      const emailError =
        status === 400 && typeof data === 'object' && data !== null && 'email' in data;
      setOutcome(
        status === 429
          ? 'rate_limited'
          : emailError
            ? 'bad_email'
            : status === 400
              ? 'invalid'
              : 'error',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-neutral-surface px-6">
      <div className="w-full max-w-sm">
        <h1 className="font-display text-2xl font-bold text-neutral-text-primary">
          Join the workspace
        </h1>
        {outcome === 'sent' ? (
          <p role="status" className="mt-4 text-sm text-neutral-text-primary">
            Check your email. If that address can join, an invitation is on its way with a link to
            create your account.
          </p>
        ) : outcome === 'invalid' ? (
          <p role="alert" className="mt-4 text-sm font-medium text-semantic-critical">
            This invite link is invalid or has expired. Ask whoever shared it for a new one.
          </p>
        ) : (
          <form className="mt-4 space-y-4" onSubmit={(e) => void onSubmit(e)}>
            <p className="text-sm text-neutral-text-secondary">
              Enter your work email and we’ll send you an invitation.
            </p>
            <div>
              <label
                htmlFor={emailId}
                className="block text-sm font-semibold text-neutral-text-primary"
              >
                Email
              </label>
              <input
                id={emailId}
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="mt-2 h-11 w-full rounded-md border border-neutral-border bg-neutral-surface px-3 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
              />
            </div>
            {outcome === 'bad_email' && (
              <p role="alert" className="text-sm font-medium text-semantic-critical">
                That email address doesn’t look right. Check it and try again.
              </p>
            )}
            {(outcome === 'rate_limited' || outcome === 'error') && (
              <p role="alert" className="text-sm font-medium text-semantic-critical">
                {outcome === 'rate_limited'
                  ? 'Too many tries. Wait a minute and try again.'
                  : 'Something went wrong. Try again.'}
              </p>
            )}
            <Button type="submit" className="min-h-[44px] w-full text-sm" disabled={busy}>
              Send me an invite
            </Button>
          </form>
        )}
      </div>
    </main>
  );
}
