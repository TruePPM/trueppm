import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { FieldHelp } from '@/components/FieldHelp';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import type { ProjectTemplatePreview } from '@/api/types';
import { useRateLimitCooldown } from '@/hooks/useRateLimitCooldown';
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';
import { DEMO_DISABLED_NOTE, isDemoReadOnlyRefusal } from '@/lib/demoReadOnly';
import { forecastFlatGuidance, mapForecastDiagnostic } from '@/lib/forecastFlatMessage';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { isRateLimited, waitPhrase } from '@/lib/rateLimit';
import { GanttPreview } from './GanttPreview';

const STILL_CREATE = 'You can still create the project without a preview.';

function Figure({
  label,
  date,
  atDayStart,
  delta,
}: {
  label: string;
  date: string;
  atDayStart: boolean | null;
  delta?: number | null;
}) {
  return (
    <div>
      <dt className="text-xs text-neutral-text-secondary">{label}</dt>
      <dd className="tppm-mono text-sm font-semibold text-neutral-text-primary">
        {date}
        {atDayStart && <span className="font-normal"> (start of day)</span>}
        {delta !== null && delta !== undefined && (
          <span className="block text-xs font-normal text-neutral-text-secondary">
            {delta === 0
              ? 'same day as planned'
              : `${Math.abs(delta)} calendar ${Math.abs(delta) === 1 ? 'day' : 'days'} ${delta > 0 ? 'after' : 'before'} planned`}
          </span>
        )}
      </dd>
    </div>
  );
}

/**
 * The first number a new admin sees. P80 leads when the template has ranges to sample.
 * When it has none, the planned finish leads and the missing P80 is explained: repeating
 * the planned date as a P80 would claim a confidence nobody computed.
 */
function LeadFigure({ preview }: { preview: ProjectTemplatePreview }) {
  const guidance = forecastFlatGuidance(mapForecastDiagnostic(preview.forecast_diagnostic));
  if (preview.cpm_finish === null) {
    return (
      <p className="text-sm text-neutral-text-primary">
        This template has nothing to schedule, so there is no finish date yet.
      </p>
    );
  }
  const planned = fmtUtcMedium(preview.cpm_finish);
  if (preview.p80 !== null) {
    return (
      <div>
        <p className="flex items-center gap-1 text-xs font-semibold text-neutral-text-secondary">
          First forecast: P80 finish
          <FieldHelp
            label="P80"
            body="TruePPM runs the schedule many times with each task's best and worst case. Eight runs in ten end by the P80 date; five in ten end by the P50 date."
            docHref="features/monte-carlo/"
          />
        </p>
        <p className="font-display text-3xl font-bold text-neutral-text-primary">
          {fmtUtcMedium(preview.p80)}
          {preview.p80_at_day_start && <span className="text-sm font-normal"> (start of day)</span>}
        </p>
        <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2">
          {preview.p50 !== null && (
            <Figure
              label="P50 finish"
              date={fmtUtcMedium(preview.p50)}
              atDayStart={preview.p50_at_day_start}
              delta={preview.delta_vs_cpm.p50}
            />
          )}
          <Figure
            label="Planned finish (CPM)"
            date={planned}
            atDayStart={preview.cpm_finish_at_day_start}
          />
        </dl>
      </div>
    );
  }
  return (
    <div>
      <p className="text-xs font-semibold text-neutral-text-secondary">Planned finish (CPM)</p>
      <p className="font-display text-3xl font-bold text-neutral-text-primary">
        {planned}
        {preview.cpm_finish_at_day_start && (
          <span className="text-sm font-normal"> (start of day)</span>
        )}
      </p>
      <p className="mt-3 text-sm text-neutral-text-primary">
        <span className="font-semibold">No P80 yet.</span>{' '}
        {preview.forecast_diagnostic.reason === 'no_estimates' &&
          'Each task in this template has a single duration, so there is one finish date and no range. You can change that once the project exists. '}
        {guidance}
      </p>
    </div>
  );
}

/** Why there is no preview, and whether asking again could help. */
function PreviewError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const cooldown = useRateLimitCooldown();
  const { start } = cooldown;
  useEffect(() => {
    start(error);
  }, [error, start]);

  if (isDemoReadOnlyRefusal(error)) {
    return <p className="text-sm text-neutral-text-secondary">{DEMO_DISABLED_NOTE}</p>;
  }
  if (isRateLimited(error)) {
    // A preview is a server compute, so it waits to be asked: no timed retry.
    return (
      <div>
        <p role="alert" className="text-sm text-neutral-text-primary">
          {cooldown.active
            ? `That was a lot of previews in a row. Try again ${waitPhrase(cooldown.waitSeconds)}. `
            : 'You can preview again now. '}
          {STILL_CREATE}
        </p>
        {cooldown.active && (
          <p aria-hidden="true" className="tppm-mono mt-1 text-xs text-neutral-text-secondary">
            {cooldown.remaining}s
          </p>
        )}
        <Button variant="secondary" className="mt-3 min-h-[44px] px-4 text-sm" onClick={onRetry}>
          Retry now
        </Button>
      </div>
    );
  }
  const refused = isClientRejection(error);
  return (
    <div>
      <p role="alert" className="text-sm text-neutral-text-primary">
        {refused
          ? extractValidationMessage(error, 'This template can’t be previewed.')
          : 'We couldn’t work out the schedule just now.'}{' '}
        {STILL_CREATE}
      </p>
      {!refused && (
        <Button variant="secondary" className="mt-3 min-h-[44px] px-4 text-sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** The lead figure in one line, for the places that cannot show the whole preview. */
export function finishLine(preview: ProjectTemplatePreview | undefined): string | null {
  if (preview?.p80) return `P80 finish ${fmtUtcMedium(preview.p80)}`;
  if (preview?.cpm_finish) return `Planned finish ${fmtUtcMedium(preview.cpm_finish)}`;
  return null;
}

interface Props {
  preview: ProjectTemplatePreview | undefined;
  error: unknown;
  /** The shown answer is for an earlier start or calendar while the new one computes. */
  isStale: boolean;
  onRetry: () => void;
}

/** A template's schedule as the server computed it: finish, forecast, and the bars. */
export function SchedulePreview({ preview, error, isStale, onRetry }: Props) {
  const [announced, setAnnounced] = useState('');
  const finish = finishLine(preview);
  useEffect(() => {
    if (finish !== null && !isStale) setAnnounced(finish);
  }, [finish, isStale]);

  return (
    <div>
      <p aria-live="polite" className="sr-only">
        {announced}
      </p>
      {error ? (
        <PreviewError error={error} onRetry={onRetry} />
      ) : preview === undefined ? (
        <LoadingSkeleton label="Loading schedule preview…" variant="rows" rows={6} />
      ) : (
        <>
          <div className={isStale ? 'opacity-[0.55]' : undefined}>
            <LeadFigure preview={preview} />
            <GanttPreview tasks={preview.tasks} />
            {preview.warnings.length > 0 && (
              <details className="mt-4 text-sm text-neutral-text-primary">
                <summary className="flex min-h-[44px] cursor-pointer items-center">
                  {preview.warnings.length}{' '}
                  {preview.warnings.length === 1 ? 'link is' : 'links are'} left out
                </summary>
                <ul className="list-disc pl-5 text-xs text-neutral-text-secondary">
                  {preview.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
          <p className="mt-4 text-xs text-neutral-text-secondary">
            {isStale ? 'Updating… ' : ''}
            Calendar: {preview.calendar.name ?? 'Monday to Friday, no holidays'}. As of{' '}
            {fmtUtcMedium(preview.status_date)}.
            {preview.start < preview.status_date &&
              ' That start date has passed, so work is scheduled from today.'}
          </p>
        </>
      )}
    </div>
  );
}
