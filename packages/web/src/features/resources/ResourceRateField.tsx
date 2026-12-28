import { Link } from 'react-router';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { ratesPersonPath } from '@/features/people/peoplePath';
import { useRateAccess } from '@/features/people/rates/useRateAccess';
import { useRateCoverage } from '@/features/people/rates/useRates';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import type { OrgResource } from '@/hooks/useResources';
import { useFeatureFlag } from '@/lib/featureFlags';
import { formatMoney } from '@/lib/formatMoney';

const ACTION =
  'inline-flex min-h-11 md:min-h-7 items-center rounded text-xs text-brand-primary underline focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1';

/**
 * The person's hourly rate, read-only, on their Directory record (#5590).
 *
 * Mount it only when the server sent `cost_rate`: the server omits the key for
 * everyone who may not see rates (ADR-1462), so its presence is the permission
 * and `null` means "No rate". The currency comes from the rate-coverage read, which
 * has the same readers; no amount is drawn without it.
 */
export function ResourceRateField({ resource }: { resource: OrgResource }) {
  const coverage = useRateCoverage();
  const access = useRateAccess();
  const v2 = useFeatureFlag(SHELL_V2_FLAG);
  const { isPathOff } = useCapabilities();
  // Rates is a shell v2 tab. Only an admin can list a deactivated person there.
  const canOpenRates =
    v2 &&
    !isPathOff('/people') &&
    access.status === 'allowed' &&
    (!resource.isDeleted || access.isAdmin);

  return (
    <div>
      <p className="block text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-1">
        Hourly rate
      </p>
      <div className="flex flex-wrap items-center gap-3 min-h-8 text-xs text-neutral-text-primary">
        {resource.costRate === null ? (
          <span>No rate</span>
        ) : coverage.data ? (
          <span className="font-mono tabular-nums">
            {formatMoney(resource.costRate ?? '', coverage.data.currency)}/h
          </span>
        ) : coverage.isError ? (
          <span role="alert">
            Couldn&rsquo;t load the rate&rsquo;s currency.{' '}
            <button type="button" className={ACTION} onClick={() => void coverage.refetch()}>
              Retry
            </button>
          </span>
        ) : (
          <span className="text-neutral-text-secondary">Loading…</span>
        )}
        {canOpenRates && (
          <Link to={ratesPersonPath(resource.id, resource.isDeleted)} className={ACTION}>
            Edit in Rates
          </Link>
        )}
      </div>
    </div>
  );
}
