import type { OnboardingStage } from '@/api/types';
import { Logo } from '@/features/shell/Logo';
import { ONBOARDING_STAGES, progressPercent, stageIndex, stepState } from './onboardingStages';

/**
 * The persistent dark setup rail (first-run onboarding, Variation B). The rail is
 * dark in BOTH themes on purpose: it is chrome furniture like the Gantt surface,
 * so it uses the `gantt-*` inverse tokens rather than the theme-following neutrals.
 * The same reason puts the reversed brand lockup here in both themes, over the
 * faint `tppm-rail-grid` texture (#5248).
 */
export function SetupRail({ stage }: { stage: OnboardingStage }) {
  const current = stageIndex(stage);
  const percent = progressPercent(stage);
  return (
    <aside
      aria-label="Setup progress"
      className="tppm-rail-grid hidden lg:flex lg:w-[360px] shrink-0 flex-col justify-between bg-gantt-surface text-gantt-text-primary p-10"
    >
      <div>
        <div className="flex">
          <Logo reversed />
        </div>
        {/* A styled paragraph, not a heading: the rail precedes the page's h1 in
            DOM order, and an h2 there would put the outline out of order. */}
        <p className="mt-10 font-display text-3xl font-bold leading-tight">
          Let&apos;s get your workspace ready.
        </p>
        <p className="mt-3 text-sm text-gantt-text-secondary">Three quick steps. About a minute.</p>
        <ol className="mt-10 space-y-6">
          {ONBOARDING_STAGES.map((s, i) => {
            const state = stepState(i, current);
            return (
              <li
                key={s.key}
                data-state={state}
                aria-current={state === 'active' ? 'step' : undefined}
                className="flex items-start gap-4"
              >
                <span
                  aria-hidden="true"
                  className={
                    'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-sm font-semibold ' +
                    (state === 'done'
                      ? 'border-gantt-semantic-on-track bg-gantt-semantic-on-track text-gantt-surface'
                      : state === 'active'
                        ? 'border-2 border-gantt-text-primary text-gantt-text-primary'
                        : 'border-gantt-text-secondary text-gantt-text-secondary')
                  }
                >
                  {state === 'done' ? '✓' : i + 1}
                </span>
                <span>
                  <span
                    className={
                      'block text-sm font-semibold ' +
                      (state === 'upcoming'
                        ? 'text-gantt-text-secondary'
                        : 'text-gantt-text-primary')
                    }
                  >
                    {s.label}
                    {state === 'done' && <span className="sr-only"> (done)</span>}
                    {state === 'active' && <span className="sr-only"> (current step)</span>}
                  </span>
                  <span className="block text-xs text-gantt-text-secondary">{s.caption}</span>
                </span>
              </li>
            );
          })}
        </ol>
      </div>
      <div>
        <div className="flex items-baseline justify-between text-xs text-gantt-text-secondary">
          <span id="setup-progress-label">Setup progress</span>
          <span className="tppm-mono">{percent}%</span>
        </div>
        <div
          role="progressbar"
          aria-labelledby="setup-progress-label"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-gantt-text-secondary/30"
        >
          <div
            className="h-full rounded-full bg-gantt-semantic-on-track"
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>
    </aside>
  );
}

/** The rail's narrow-screen form: one bar segment per stage, with the stage named in words. */
export function CompactProgress({ stage }: { stage: OnboardingStage }) {
  const current = stageIndex(stage);
  return (
    <div
      role="group"
      aria-label="Setup progress"
      className="shrink-0 bg-gantt-surface px-4 py-3 text-gantt-text-primary lg:hidden"
    >
      <div aria-hidden="true" className="flex gap-1.5">
        {ONBOARDING_STAGES.map((s, i) => {
          const state = stepState(i, current);
          return (
            <span
              key={s.key}
              data-state={state}
              className={
                'h-1.5 flex-1 rounded-full ' +
                (state === 'upcoming' ? 'bg-gantt-text-secondary/30' : 'bg-gantt-semantic-on-track')
              }
            />
          );
        })}
      </div>
      <p className="mt-2 flex items-baseline justify-between gap-3 text-xs">
        <span className="font-semibold">{ONBOARDING_STAGES[current]?.label}</span>
        <span className="text-gantt-text-secondary">
          Step {current + 1} of {ONBOARDING_STAGES.length}
        </span>
      </p>
    </div>
  );
}
