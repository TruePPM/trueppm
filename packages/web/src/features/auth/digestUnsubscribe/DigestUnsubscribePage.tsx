import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import axios from 'axios';
import { AuthShell } from '../passwordReset/AuthShell';

type Outcome = 'idle' | 'pending' | 'done' | 'invalid' | 'error';

const COPY: Record<Outcome, { title: string; subtitle: string }> = {
  idle: {
    title: 'Stop this weekly email?',
    subtitle:
      'You’ll stop getting this program’s weekly health email, and nobody else can add you again. Your account and program access stay the same.',
  },
  pending: { title: 'Stop this weekly email?', subtitle: 'Stopping the email…' },
  done: {
    title: 'The email is stopped',
    subtitle: 'You won’t get this program’s weekly health email again.',
  },
  invalid: {
    title: 'This link isn’t valid',
    subtitle: 'Open the link from your most recent weekly email and try again.',
  },
  error: {
    title: 'Couldn’t stop the email',
    subtitle: 'Nothing changed. Check your connection, wait a minute and try again.',
  },
};

/**
 * Where a program digest's unsubscribe link lands (ADR-1738). Works signed out.
 *
 * Opening the page changes nothing: mail scanners follow every link in a message, so only
 * the button sends the request. The token is in the URL fragment, which no server and no
 * `Referer` ever receives. Bare `axios`, not `apiClient`, so nobody's session is attached.
 */
export function DigestUnsubscribePage() {
  const { hash } = useLocation();
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token') ?? '';
  const [state, setState] = useState<Outcome>('idle');
  const outcome: Outcome = token ? state : 'invalid';
  const resultRef = useRef<HTMLDivElement>(null);

  // The button goes away with its outcome, so focus moves to the text that replaced it.
  useEffect(() => {
    if (state === 'done' || state === 'invalid' || state === 'error') resultRef.current?.focus();
  }, [state]);

  async function stop() {
    setState('pending');
    try {
      await axios.post('/api/v1/digest-unsubscribe/', { token });
      setState('done');
    } catch (err) {
      setState(axios.isAxiosError(err) && err.response?.status === 400 ? 'invalid' : 'error');
    }
  }

  const { title, subtitle } = COPY[outcome];
  return (
    <div ref={resultRef} tabIndex={-1} className="focus:outline-none" aria-live="polite">
      <AuthShell title={title} subtitle={subtitle}>
        {(outcome === 'idle' || outcome === 'pending' || outcome === 'error') && (
          <button
            type="button"
            onClick={() => void stop()}
            aria-disabled={outcome === 'pending'}
            disabled={outcome === 'pending'}
            className="
              h-11 w-full rounded bg-brand-primary text-neutral-text-inverse
              text-sm font-semibold flex items-center justify-center
              hover:bg-brand-primary-dark
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
              transition-colors
            "
          >
            {outcome === 'error' ? 'Try again' : 'Stop the email'}
          </button>
        )}
      </AuthShell>
    </div>
  );
}
