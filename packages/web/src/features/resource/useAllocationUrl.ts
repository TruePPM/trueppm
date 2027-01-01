import { useMemo } from 'react';
import { STATUS_FACET_ORDER } from '@/components/filters/statusFilter';
import { OWNER_ME } from '@/components/filters/shared/sharedFilters';
import { useDebouncedSearchValue } from '@/hooks/useDebouncedSearchValue';
import { useUrlWriter } from '@/hooks/useUrlSettings';
import { addDays, defaultWindow, formatISODate, parseUTCDate } from './resourceUtils';

const DEFAULT_STATUSES = ['NOT_STARTED', 'IN_PROGRESS'];
/** Spells "no status filter", because a missing key means the default pair. */
const ALL_STATUSES = 'all';
/** A longer window in a hand-edited link would ask the server for years of days. */
const MAX_WINDOW_DAYS = 3 * 366;

interface DateWindow {
  start: string;
  end: string;
}

const isIsoDate = (raw: string | null): raw is string =>
  raw !== null &&
  /^\d{4}-\d{2}-\d{2}$/.test(raw) &&
  !Number.isNaN(parseUTCDate(raw).getTime()) &&
  formatISODate(parseUTCDate(raw)) === raw;

function linkedWindow(params: URLSearchParams): DateWindow | null {
  const start = params.get('from');
  const end = params.get('to');
  if (!isIsoDate(start) || !isIsoDate(end) || start > end) return null;
  const last = formatISODate(addDays(parseUTCDate(start), MAX_WINDOW_DAYS));
  return end <= last ? { start, end } : null;
}

function linkedStatuses(raw: string | null): string[] {
  if (raw === null) return DEFAULT_STATUSES;
  if (raw === ALL_STATUSES) return [];
  const known = raw
    .split(',')
    .map((v) => v.trim().toUpperCase())
    .filter((v) => (STATUS_FACET_ORDER as string[]).includes(v));
  return known.length > 0 ? [...new Set(known)] : DEFAULT_STATUSES;
}

const isDefaultStatuses = (statuses: string[]) =>
  statuses.length === DEFAULT_STATUSES.length &&
  DEFAULT_STATUSES.every((s) => statuses.includes(s));

/**
 * The Allocation tab's date window and filters, kept only in the address bar (#3886).
 * Defaults are left out, so an untouched link keeps opening on the current weeks.
 */
export function useAllocationUrl() {
  const [searchParams, write] = useUrlWriter();
  const window = useMemo(() => linkedWindow(searchParams) ?? defaultWindow(), [searchParams]);
  const statusParam = searchParams.get('status');
  const statusFilters = useMemo(() => linkedStatuses(statusParam), [statusParam]);
  // Typing filters at once; only the URL write waits.
  const { local: resourceSearch, emit: setResourceSearch } = useDebouncedSearchValue(
    searchParams.get('q') ?? '',
    (q) => write({ q: q || null }),
    200,
  );
  return {
    window,
    /** `null` goes back to the current weeks. */
    setWindow: (next: DateWindow | null) =>
      write({ from: next?.start ?? null, to: next?.end ?? null }),
    myAllocationActive: searchParams.get('owner') === OWNER_ME,
    setMyAllocationActive: (on: boolean) => write({ owner: on ? OWNER_ME : null }),
    statusFilters,
    setStatusFilters: (next: string[]) =>
      write({
        status: isDefaultStatuses(next) ? null : next.length === 0 ? ALL_STATUSES : next.join(','),
      }),
    resourceSearch,
    setResourceSearch,
  };
}
