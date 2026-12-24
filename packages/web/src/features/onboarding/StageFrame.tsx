import type { ReactNode, Ref } from 'react';
import { Button } from '@/components/Button';
import { ONBOARDING_STAGES } from './onboardingStages';

/** Every setup button clears the 44px touch floor. */
export const STAGE_BUTTON = 'min-h-[44px] min-w-[44px] px-5 text-sm';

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
  /** The primary action, and "Skip" beside it where the step has one. */
  actions: ReactNode;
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

/** The page body every setup stage shares: heading, content, live preview, error, footer. */
export function StageFrame({
  title,
  sub,
  index,
  busy,
  error,
  onSetUpLater,
  onBack,
  actions,
  aside,
  asideRole = 'beside',
  headingRef,
  children,
}: StageFrameProps) {
  const lead = asideRole === 'lead';
  const width = aside ? 'max-w-xl xl:max-w-6xl' : 'max-w-xl';
  return (
    <main className="flex min-w-0 flex-1 flex-col px-6 py-8 lg:px-16">
      <div className="flex justify-end">
        <Button variant="ghost" className={STAGE_BUTTON} onClick={onSetUpLater} disabled={busy}>
          Set up later
        </Button>
      </div>
      <div className={`mx-auto w-full flex-1 pt-6 ${width}`}>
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
              ? `mt-8 grid grid-cols-1 gap-8 ${lead ? 'xl:grid-cols-[17.5rem_minmax(0,1fr)]' : 'xl:grid-cols-[minmax(0,1fr)_20rem]'}`
              : 'mt-8'
          }
        >
          <div className="min-w-0">{children}</div>
          {aside && <div className={lead ? 'min-w-0' : 'hidden min-w-0 xl:block'}>{aside}</div>}
        </div>
        {error && (
          <p role="alert" className="mt-4 text-sm font-medium text-semantic-critical">
            {error}
          </p>
        )}
      </div>
      <footer
        className={`mx-auto mt-8 flex w-full items-center justify-between gap-3 border-t border-neutral-border pt-4 ${width}`}
      >
        <Button
          variant="secondary"
          className={STAGE_BUTTON}
          onClick={() => onBack?.()}
          disabled={busy || onBack === null}
        >
          ← Back
        </Button>
        <span className="tppm-mono text-xs text-neutral-text-secondary">
          Step {index + 1} of {ONBOARDING_STAGES.length}
        </span>
        <div className="flex items-center gap-2">{actions}</div>
      </footer>
    </main>
  );
}
