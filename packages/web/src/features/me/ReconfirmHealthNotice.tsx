import { useProjectsHealthSummary, type ProjectHealthRow } from '@/hooks/useProjectsHealthSummary';
import { useReconfirmHealth } from '@/hooks/useReconfirmHealth';
import { announcePolite } from '@/components/emptyStateAnnouncements';
import { HEALTH_BAND_LABEL } from '@/lib/healthBand';
import { healthReportAgeText, needsReconfirm } from '@/lib/healthReport';

/**
 * One prompt for every health report of yours that is 14 days old or older (ADR-1464 §2),
 * so a project manager with many reports answers once instead of once per project.
 *
 * It lists each project with the band and age being confirmed: confirming is putting
 * your name to them again, so what you are signing has to be on screen. Only reports the
 * reader may confirm are listed. It states no health across them.
 */
export function ReconfirmHealthNotice() {
  const { data } = useProjectsHealthSummary();
  const now = new Date();
  const stale = (data ?? []).filter(
    (r) =>
      r.healthBandSource === 'reported' &&
      r.canReportHealth === true &&
      needsReconfirm(r.healthReportedAt, now),
  );
  return stale.length === 0 ? null : <StaleReports stale={stale} now={now} />;
}

function StaleReports({ stale, now }: { stale: ProjectHealthRow[]; now: Date }) {
  const reconfirm = useReconfirmHealth();
  const failed =
    reconfirm.isError || (reconfirm.data?.some((r) => r.status !== 'reconfirmed') ?? false);

  return (
    <section
      aria-labelledby="reconfirm-health-title"
      data-testid="reconfirm-health"
      className="mx-auto w-full max-w-[1100px] px-4 md:px-6"
    >
      <div className="flex flex-col gap-2 rounded-card border border-neutral-border bg-neutral-surface px-4 py-3">
        <h2
          id="reconfirm-health-title"
          className="text-sm font-semibold text-neutral-text-primary"
        >
          Are these health reports still right?
        </h2>
        <ul className="flex flex-col gap-1 text-sm text-neutral-text-secondary">
          {stale.map((r) => (
            <li key={r.id}>
              <span className="text-neutral-text-primary">{r.name}</span>:{' '}
              {HEALTH_BAND_LABEL[r.healthBand]}. {healthReportAgeText(r.healthReportedAt ?? null, now)}.
            </li>
          ))}
        </ul>
        {failed && (
          <p role="alert" className="text-sm text-semantic-critical">
            Some reports couldn&apos;t be confirmed. Try again.
          </p>
        )}
        <button
          type="button"
          disabled={reconfirm.isPending}
          onClick={() =>
            reconfirm.mutate(
              stale.map((r) => r.id),
              {
                onSuccess: (results) => {
                  const n = results.filter((r) => r.status === 'reconfirmed').length;
                  // The section unmounts once nothing is stale, so it cannot announce itself.
                  if (n > 0) {
                    announcePolite(`${n} health ${n === 1 ? 'report' : 'reports'} confirmed.`);
                  }
                },
              },
            )
          }
          // not a placeholder (rule 122 scope): disabled while the request is pending
          className="h-11 self-start rounded-control border border-neutral-border px-3 text-sm font-medium text-neutral-text-primary hover:bg-neutral-surface-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-50 md:h-9"
        >
          {reconfirm.isPending
            ? 'Confirming…'
            : stale.length === 1
              ? 'Reconfirm report'
              : `Reconfirm all ${stale.length}`}
        </button>
      </div>
    </section>
  );
}
