/**
 * What a saved view holds, and how it is opened on each project view (ADR-1795).
 *
 * Pure. A view's filters are handled as the URL keys they become, because the URL is where
 * every view already reads its filters from.
 */
import {
  SHARED_FILTER_KEYS,
  parseSharedFilters,
  serializeSharedFilters,
  withSharedFilters,
  NO_FILTERS,
} from '@/components/filters/shared/sharedFilters';
import { UNASSIGNED } from '@/features/board/boardFacets';
import { parseGroomingFilters } from '@/features/project/backlog/filter';
import type { ApiViewConfig, SavedViewHome } from '@/hooks/useBoardSavedViews';

export const HOME_LABEL: Record<SavedViewHome, string> = {
  board: 'Board',
  grid: 'Grid',
  schedule: 'Schedule',
  backlog: 'Product backlog',
};

/**
 * The views that open and save views here. The redesigned Board offers none, a recorded
 * decision (board.md); a view saved on the classic Board still opens on these.
 */
export type SavedViewPage = Exclude<SavedViewHome, 'board'>;

/** Filters as URL keys and values; an unset key is absent. */
export type FilterParams = Readonly<Record<string, string>>;

const SHARED: readonly string[] = SHARED_FILTER_KEYS;
/** Filter keys each view applies. */
const KEYS: Record<SavedViewPage, readonly string[]> = {
  grid: SHARED,
  schedule: SHARED,
  backlog: ['q', 'label', 'dor', 'unestimated'],
};

/** What to call a filter this view cannot apply. */
const KEY_LABEL: Record<string, string> = {
  owner: 'Owner',
  status: 'Status',
  governance_class: 'Governance label',
  due: 'Overdue',
  sprint: 'Sprint',
  epic: 'Epic',
  critical: 'Critical',
  blocked: 'Blocked',
  leaf: 'No phases or subtasks',
  fa: 'Unassigned only',
  fp: 'Priority',
  fd: 'Due this week',
  dor: 'Readiness',
  unestimated: 'Unestimated only',
};

const defined = (entries: [string, string | null | undefined | false][]): FilterParams =>
  Object.fromEntries(entries.filter((e): e is [string, string] => Boolean(e[1])));

/** A saved view's filters as URL keys, in the form `parseSharedFilters` would give back. */
export function savedFilterParams(saved: ApiViewConfig): FilterParams {
  const assignees = saved.filter_assignees ?? [];
  const due = saved.filter_due ?? [];
  const raw = new URLSearchParams(
    defined([
      ['q', saved.filter_q],
      ['owner', assignees.filter((v) => v !== UNASSIGNED).join(',')],
      ['status', saved.filter_status?.join(',')],
      ['label', saved.filter_labels?.join(',')],
      ['governance_class', saved.filter_governance?.join(',')],
      ['due', due.includes('overdue') && 'overdue'],
      ['sprint', saved.filter_sprint],
      ['epic', saved.filter_epic],
      ['critical', saved.filter_critical && '1'],
      ['blocked', saved.filter_blocked && '1'],
      ['leaf', saved.filter_leaf && '1'],
    ]),
  );
  return {
    ...serializeSharedFilters(parseSharedFilters(raw).filters),
    ...defined([
      ['fa', assignees.includes(UNASSIGNED) && UNASSIGNED],
      ['fp', saved.filter_priority?.join(',')],
      ['fd', due.includes('this_week') && 'this_week'],
      ['dor', saved.filter_readiness?.join(',')],
      ['unestimated', saved.filter_unestimated && '1'],
    ]),
  };
}

/** The filters in force on a view, read from its URL. */
export function currentFilterParams(here: SavedViewPage, params: URLSearchParams): FilterParams {
  const shared: FilterParams = serializeSharedFilters(parseSharedFilters(params).filters);
  if (here !== 'backlog') return defined(KEYS[here].map((key) => [key, shared[key]]));
  // The backlog's own reader decides what is on: a value it ignores is not a filter here,
  // and saving one would be refused by the API.
  const grooming = parseGroomingFilters(params);
  return defined([
    ['q', grooming.query.trim()],
    ['label', shared.label],
    ['dor', grooming.dorStates.join(',')],
    ['unestimated', grooming.unestimatedOnly && '1'],
  ]);
}

export interface OpenedView {
  /** What this view will apply. */
  applied: FilterParams;
  /** Names of the filters it cannot. */
  skipped: string[];
}

/** Splits a saved view's filters into what `here` applies and what it must name as left out. */
export function openSavedView(saved: ApiViewConfig, here: SavedViewPage): OpenedView {
  const all = savedFilterParams(saved);
  const skipped = Object.keys(all)
    .filter((key) => !KEYS[here].includes(key))
    .map((key) => KEY_LABEL[key] ?? key);
  // A classic Board setting that no current view has, but that changes which cards show.
  if (saved.risk_linked_only) skipped.push('Risk-linked only');
  return { applied: defined(KEYS[here].map((key) => [key, all[key]])), skipped };
}

/** The query string after opening a view: its filters replace the ones on screen. */
export function withSavedView(
  prev: URLSearchParams,
  view: { id: string; saved: ApiViewConfig },
  here: SavedViewPage,
): URLSearchParams {
  const next = withSharedFilters(prev, NO_FILTERS);
  for (const key of KEYS[here]) next.delete(key);
  for (const [key, value] of Object.entries(openSavedView(view.saved, here).applied)) {
    next.set(key, value);
  }
  next.set('view', view.id);
  return next;
}

/** The `config` to save for what is on screen. The card settings are the Board's defaults. */
export function toSavedConfig(here: SavedViewPage, filters: FilterParams): ApiViewConfig {
  const list = (key: string) => filters[key]?.split(',') ?? [];
  return {
    sort: 'priority',
    show_wip: true,
    show_col_tints: true,
    evm_mode: 'off',
    show_cost: false,
    risk_linked_only: false,
    filter_assignees: list('owner'),
    filter_priority: [],
    filter_due: list('due'),
    filter_labels: list('label'),
    home_view: here,
    filter_q: filters.q ?? '',
    filter_status: list('status'),
    filter_governance: list('governance_class'),
    filter_sprint: filters.sprint ?? null,
    filter_epic: filters.epic ?? null,
    filter_critical: filters.critical === '1',
    filter_blocked: filters.blocked === '1',
    filter_leaf: filters.leaf === '1',
    filter_readiness: list('dor'),
    filter_unestimated: filters.unestimated === '1',
  };
}

export function sameFilters(a: FilterParams, b: FilterParams): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => a[key] === b[key]);
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** One line saying what a view filters by. Owners and labels are counted, not named. */
export function describeSavedView(saved: ApiViewConfig): string {
  const all = savedFilterParams(saved);
  const size = (key: string) => all[key]?.split(',').length ?? 0;
  return [
    all.q && `“${all.q}”`,
    all.owner && (all.owner === 'me' ? 'Mine' : count(size('owner'), 'owner')),
    all.status && count(size('status'), 'status').replace(/statuss$/, 'statuses'),
    all.label && count(size('label'), 'label'),
    ...Object.keys(KEY_LABEL).map(
      (key) => !['owner', 'status'].includes(key) && all[key] && KEY_LABEL[key],
    ),
  ]
    .filter(Boolean)
    .join(' · ');
}
