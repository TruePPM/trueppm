import { useEffect } from 'react';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { setActiveDateFormat } from '@/lib/formatUtcDate';
import { setActiveTimeZone } from '@/lib/formatUserDateTime';

/**
 * Syncs the current user's `date_format` preference (#1953, ADR-0410) into the
 * module-level default read by the bare `fmtUtcShort`/`fmtUtcLong` calendar-date
 * formatters — so every forecast/CPM/schedule date already routing through
 * `formatUtcDate` (web-rule 189) reflects the user's chosen style with no
 * per-call-site change. Renders nothing.
 *
 * Timezone is synced separately, for instants formatted outside React
 * (`formatRelative`); components use the reactive `useUserDateFormat` hook. A
 * calendar date is never re-timezoned (the ADR-0144 invariant).
 *
 * Must be mounted inside the QueryClientProvider (it reads `useCurrentUser`).
 * Before the user resolves, the module default stays `'us'`, byte-identical to
 * the pre-#1953 behavior.
 */
export function DisplayFormatSync(): null {
  const { user } = useCurrentUser();
  const dateFormat = user?.date_format;
  const timeZone = user?.timezone;
  useEffect(() => {
    setActiveDateFormat(dateFormat ?? 'us');
  }, [dateFormat]);
  useEffect(() => {
    setActiveTimeZone(timeZone);
  }, [timeZone]);
  return null;
}
