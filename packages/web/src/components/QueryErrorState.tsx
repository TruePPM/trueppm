import { FOCUS_RING } from './page2/classes';
import { TYPE } from './page2/typeScale';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { classifyQueryError } from '@/lib/queryErrorKind';

interface BaseQueryErrorStateProps {
  /** Short failure message — defaults to a generic load error. */
  message?: ReactNode;
  /**
   * Retry handler. Defaults to a full page reload (matching the historical
   * Grid/Schedule banners). Pass a query `refetch` when the host hook exposes
   * one so the retry re-runs just the failed request instead of the whole app.
   */
  onRetry?: () => void;
  /**
   * `fill` (default) centers in a full-height surface — for whole-page/whole-pane
   * failures (Board, Grid, Schedule). `inline` renders a compact bordered card
   * sized to sit inside a section placeholder (Overview widgets).
   */
  variant?: 'fill' | 'inline';
  /** Extra container classes. */
  className?: string;
  /**
   * The query's `error`. When given, the state tells a permission refusal (403 —
   * no Retry, it would fail identically forever) and a throttle (429 — counts
   * down and retries itself) apart from a generic failure (#3874, #3621).
   */
  error?: unknown;
}

interface PageQueryErrorStateProps {
  /**
   * `page` — the shell v2 Pass 2 error state (rule 439): neutral, not red; it
   * says what still works and carries a short support code. Red is reserved for
   * critical and blocked (rule 440) — a failed request is neither, and a red
   * page told people their PROJECT was in trouble when only a fetch was.
   */
  variant: 'page';
  /** One sentence on what failed. */
  message?: string;
  /**
   * What still works while this is down — required, because "everything is
   * broken" is almost never true and is what a bare error implies.
   */
  stillWorks: string;
  /** Short code support can match to a log line — see `lib/supportCode`. */
  supportCode: string;
  onRetry?: () => void;
  className?: string;
  /** See {@link BaseQueryErrorStateProps.error}. */
  error?: unknown;
}

export type QueryErrorStateProps = BaseQueryErrorStateProps | PageQueryErrorStateProps;

/** Copy for the two server verdicts that are not "something broke". */
const FORBIDDEN_MESSAGE = "You don't have access to this.";
const FORBIDDEN_HELP = 'Your access may have changed. Ask a workspace admin if you need it back.';

/**
 * Counts down a 429's wait and fires `retry` once at zero. One automatic retry
 * per mount of the error state: if it throttles again the query re-renders this
 * component with a fresh error and the countdown restarts, so a sustained
 * throttle backs off at the server's pace instead of hammering it.
 */
function useThrottleCountdown(
  seconds: number | null,
  retry: () => void,
  error: unknown,
): number | null {
  const [remaining, setRemaining] = useState(seconds);
  const retryRef = useRef(retry);
  retryRef.current = retry;
  useEffect(() => {
    if (seconds === null) return;
    setRemaining(seconds);
    const id = window.setInterval(() => {
      setRemaining((r) => {
        if (r === null) return r;
        if (r <= 1) {
          window.clearInterval(id);
          retryRef.current();
          return 0;
        }
        return r - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
    // `error` identity, not just `seconds`: a repeat 429 carries the same Retry-After,
    // so `seconds` alone never changes and the countdown would stall at 0.
  }, [seconds, error]);
  return seconds === null ? null : remaining;
}

/**
 * Shared "couldn't load — Retry" state for TanStack Query fetch failures
 * (issue #1764).
 *
 * Single source for the error-banner-with-retry that Grid and Schedule grew
 * inline. Consolidating it means Board and Project Overview — which previously
 * swallowed fetch errors and rendered as empty/perpetual-skeleton — surface a
 * failure identically to every other primary surface, so users and support can
 * tell "the app is broken" from "there's nothing here yet."
 *
 * `role="alert"` announces the failure to assistive tech; the Retry control is a
 * real button with a visible focus ring.
 */
export function QueryErrorState(props: QueryErrorStateProps) {
  if (props.variant === 'page') return <PageQueryErrorState {...props} />;
  return <BaseQueryErrorState {...props} />;
}

function BaseQueryErrorState({
  message = "Couldn't load data.",
  onRetry,
  variant = 'fill',
  className = '',
  error,
}: BaseQueryErrorStateProps) {
  const retry = onRetry ?? (() => window.location.reload());
  const { kind, retryAfterSeconds } = classifyQueryError(error);
  // Auto-retry only through a caller-supplied refetch: the default retry is a full
  // page reload, which must never fire on a timer.
  const remaining = useThrottleCountdown(
    kind === 'throttled' && onRetry ? retryAfterSeconds : null,
    retry,
    error,
  );
  const isFill = variant === 'fill';

  // `fill` is the whole surface the user navigated to — a dead page is an
  // assertive alert. `inline` is one widget on a still-working page, so it
  // announces politely (role="status") to avoid four widgets all interrupting
  // each other on a total outage. Offset color tracks the container surface so
  // the focus ring's gap renders in the right background. (frontend rule: query
  // fetch errors use this component, never an empty/skeleton state — #1764.)
  const container = isFill
    ? `flex h-full items-center justify-center bg-neutral-surface ${className}`
    : `flex min-h-24 items-center justify-center rounded-card border border-neutral-border bg-neutral-surface-raised px-4 py-6 ${className}`;
  // `focus:`, not `focus-visible:` (rule 4's standalone-control carve-out, rule
  // 288(c)). Retry is frequently the ONLY focusable in its container — inside the
  // health chip's popover it is the sole control, so the dialog's focus trap seats
  // it with a SCRIPTED `.focus()`, which Firefox and desktop Safari routinely
  // decline to match `:focus-visible` against. Paired with `outline-none` that
  // left the one control in a modal with no visible indicator at all (#3525).
  const offset = isFill
    ? 'focus:ring-offset-neutral-surface'
    : 'focus:ring-offset-neutral-surface-raised';

  return (
    <div role={isFill ? 'alert' : 'status'} className={container}>
      <p className="text-sm text-semantic-critical">
        {kind === 'forbidden' ? (
          <>
            {FORBIDDEN_MESSAGE} {FORBIDDEN_HELP}
          </>
        ) : kind === 'throttled' ? (
          <>
            {remaining !== null
              ? `Too many requests. Retrying in ${remaining}s.`
              : 'Too many requests. Wait a moment, then retry.'}{' '}
          </>
        ) : (
          <>{message} </>
        )}
        {kind !== 'forbidden' && (
          <button
            type="button"
            className={`underline focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 ${offset}`}
            onClick={retry}
          >
            {kind === 'throttled' && remaining !== null ? 'Retry now' : 'Retry'}
          </button>
        )}
      </p>
    </div>
  );
}

/**
 * Pass 2 page error: left-aligned like the empty state, in ink and hairline
 * rather than red. `role="alert"` because the surface the person navigated to
 * did not load — the same reason the `fill` variant is assertive.
 */
function PageQueryErrorState({
  message = "This page couldn't load.",
  stillWorks,
  supportCode,
  onRetry,
  className = '',
  error,
}: PageQueryErrorStateProps) {
  const retry = onRetry ?? (() => window.location.reload());
  const { kind, retryAfterSeconds } = classifyQueryError(error);
  const remaining = useThrottleCountdown(
    kind === 'throttled' && onRetry ? retryAfterSeconds : null,
    retry,
    error,
  );
  const retryLead =
    remaining !== null ? `Retrying in ${remaining}s. ` : 'Wait a moment, then retry. ';
  return (
    <div
      role="alert"
      data-testid="query-error-state"
      data-variant="page"
      className={`flex flex-col items-start gap-2 border-t border-p1-hairline py-8 text-left ${className}`}
    >
      <p className={`${TYPE.section} text-p1-text-1`}>
        {kind === 'forbidden'
          ? FORBIDDEN_MESSAGE
          : kind === 'throttled'
            ? 'Too many requests.'
            : message}
      </p>
      <p className={`max-w-[480px] ${TYPE.body} text-p1-text-2`}>
        {kind === 'forbidden'
          ? `${FORBIDDEN_HELP} ${stillWorks}`
          : kind === 'throttled'
            ? `${retryLead}${stillWorks}`
            : stillWorks}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {kind !== 'forbidden' && (
          <button
            type="button"
            onClick={retry}
            className={`inline-flex h-8 items-center rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 font-medium text-p1-text-1 hover:bg-p1-surface-2 [@media(pointer:coarse)]:h-11 max-md:h-11 ${TYPE.body} ${FOCUS_RING}`}
          >
            {kind === 'throttled' && remaining !== null ? 'Retry now' : 'Retry'}
          </button>
        )}
        <span className="text-xs text-p1-text-3">
          Support code <span className="font-mono tabular-nums text-p1-text-2">{supportCode}</span>
        </span>
      </div>
    </div>
  );
}
