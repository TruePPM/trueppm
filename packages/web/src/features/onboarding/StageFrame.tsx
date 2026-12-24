import type { ReactNode, Ref } from 'react';
import { Button } from '@/components/Button';
import { WarningIcon } from '@/components/Icons';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { ONBOARDING_STAGES } from './onboardingStages';

/** Every setup button clears the 44px touch floor. */
export const STAGE_BUTTON = 'min-h-[44px] min-w-[44px] px-5 text-sm';
/** The step's main button: taller, and as wide as its row allows, where the rail collapses. */
export const STAGE_PRIMARY =
  'min-h-[52px] min-w-[44px] grow px-5 text-sm lg:min-h-[44px] lg:grow-0';

export interface StageFrameProps {
  title: string;
  sub: string;
  /** Zero-based stage number, for "Step N of 3". */
  index: number;
  busy: boolean;
  error?: string | null;
  onSetUpLater: () => void;
  /** Null disables Back (the first stage). */
  onBack: (() => void) | null;
  /** "Skip" where the step has one, then the primary action (`STAGE_PRIMARY`). */
  actions: ReactNode;
  /**
   * The step's answer in one line, kept above the buttons where a `lead` aside is stacked
   * below the form: the primary button is always on screen there, and the preview may not be.
   */
  note?: string | null;
  /** The right-hand live preview. */
  aside?: ReactNode;
  /**
   * `beside` drops the aside on narrow screens, where it would only repeat the form.
   * `lead` gives it the wider column and stacks it below the form instead, for the step
   * whose whole point is the preview.
   */
  asideRole?: 'beside' | 'lead';
  headingRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}

/**
 * The page body every setup stage shares: heading, content, live preview, error, footer.
 *
 * Below `lg` the footer stays on screen because the content scrolls above it, not because
 * it is `sticky`: a sticky bar would cover the field a keyboard user has just tabbed to.
 */
export function StageFrame({
  title,
  sub,
  index,
  busy,
  error,
  onSetUpLater,
  onBack,
  actions,
  note,
  aside,
  asideRole = 'beside',
  headingRef,
  children,
}: StageFrameProps) {
  const online = useOnlineStatus();
  const lead = asideRole === 'lead';
  const width = aside ? 'max-w-xl xl:max-w-6xl' : 'max-w-xl';
  // Full-bleed under the scrolling content, so its rule spans the screen; column-wide beside the rail.
  const lgWidth = aside ? 'lg:max-w-xl xl:max-w-6xl' : 'lg:max-w-xl';
  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col lg:px-16 lg:py-8">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-2 md:px-6 lg:overflow-visible lg:p-0">
        <div className="flex justify-end">
          <Button variant="ghost" className={STAGE_BUTTON} onClick={onSetUpLater} disabled={busy}>
            Set up later
          </Button>
        </div>
        <div className={`mx-auto w-full pt-2 lg:pt-6 ${width}`}>
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="font-display text-2xl font-bold text-neutral-text-primary focus:outline-none"
          >
            {title}
          </h1>
          <p className="mt-1 text-sm text-neutral-text-secondary">{sub}</p>
          <div
            className={
              aside
                ? `mt-6 grid grid-cols-1 gap-8 lg:mt-8 ${lead ? 'xl:grid-cols-[17.5rem_minmax(0,1fr)]' : 'xl:grid-cols-[minmax(0,1fr)_20rem]'}`
                : 'mt-6 lg:mt-8'
            }
          >
            <div className="min-w-0">{children}</div>
            {aside && <div className={lead ? 'min-w-0' : 'hidden min-w-0 xl:block'}>{aside}</div>}
          </div>
        </div>
      </div>
      <div
        className={`mx-auto w-full shrink-0 border-t border-neutral-border px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 md:px-6 lg:mt-8 lg:px-0 lg:pb-0 lg:pt-4 ${lgWidth}`}
      >
        {/* Not the shell's banner: nothing here is queued for later, so its "edits sync" would
            be untrue. The region stays mounted so going offline is announced. */}
        <p role="status" className={online ? 'sr-only' : 'mb-3 text-sm text-semantic-at-risk'}>
          {!online && (
            <>
              <WarningIcon
                className="mr-1 inline-block h-3.5 w-3.5 align-[-0.125em]"
                aria-hidden="true"
              />
              You’re offline. Setup needs a connection, so keep this page open until you’re back
              online.
            </>
          )}
        </p>
        {error && (
          <p role="alert" className="mb-3 text-sm font-medium text-semantic-critical">
            {error}
          </p>
        )}
        {note && (
          <p className="mb-2 text-sm font-semibold text-neutral-text-primary xl:hidden">{note}</p>
        )}
        {/* Wraps on a phone, so the primary button drops to a full-width row of its own
            under Back and Skip, and the reading order stays the visual order. */}
        <footer className="flex flex-wrap items-center gap-2 lg:justify-between lg:gap-3">
          <Button
            variant="secondary"
            className={STAGE_BUTTON}
            onClick={() => onBack?.()}
            disabled={busy || onBack === null}
          >
            ← Back
          </Button>
          <span className="tppm-mono hidden text-xs text-neutral-text-secondary lg:inline">
            Step {index + 1} of {ONBOARDING_STAGES.length}
          </span>
          <div className="contents lg:flex lg:items-center lg:gap-2">{actions}</div>
        </footer>
      </div>
    </main>
  );
}
