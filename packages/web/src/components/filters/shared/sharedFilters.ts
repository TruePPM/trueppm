/**
 * The one task-filter vocabulary shared by the Grid, Board and Schedule (ADR-1697).
 *
 * This module is the only place that reads or writes the shared URL keys, so a link
 * means the same thing on all three views. It is pure: no React, no network. What a
 * key *matches* is answered by the server (`GET /tasks/?ids_only=1`); nothing here
 * evaluates a task.
 *
 * It also holds the capability table: which values a view cannot apply. The API has no
 * view, so "not applied here" exists only on this side.
 */
import type { GovernanceClass, TaskStatus } from '@/types';
import { STATUS_FACET_ORDER } from '@/components/filters/statusFilter';
import { GOVERNANCE_CLASSES } from '@/lib/taskClassification';

/** Canonical URL keys, in chip order. The same names are the API's query parameters. */
export const SHARED_FILTER_KEYS = [
  'q',
  'owner',
  'status',
  'label',
  'governance_class',
  'due',
  'sprint',
  'epic',
  'critical',
  'blocked',
  'leaf',
] as const;

export type SharedFilterKey = (typeof SHARED_FILTER_KEYS)[number];

/** `owner` value that resolves to the signed-in user on the server. */
export const OWNER_ME = 'me';
/** `sprint` value for "in no sprint". */
export const SPRINT_NONE = 'none';
/** The API refuses a longer `q`. */
export const MAX_QUERY_LENGTH = 200;

export interface SharedFilters {
  q: string;
  /** `me`, resource UUIDs, or user ids. */
  owner: string[];
  status: TaskStatus[];
  label: string[];
  /** Governance labels, `hybrid` included: it is how the rows still holding it are found. */
  governance: GovernanceClass[];
  overdue: boolean;
  /** Sprint UUID or `none`; null when the key is absent. */
  sprint: string | null;
  epic: string | null;
  critical: boolean;
  blocked: boolean;
  /**
   * Leaf work only: no phases and no drawer subtasks. The Critical and Late counts on
   * Overview and Today leave both out, so a link from one of them carries this to list
   * exactly what it counted.
   */
  leaf: boolean;
}

export const NO_FILTERS: SharedFilters = {
  q: '',
  owner: [],
  status: [],
  label: [],
  governance: [],
  overdue: false,
  sprint: null,
  epic: null,
  critical: false,
  blocked: false,
  leaf: false,
};

export interface ParsedSharedFilters {
  filters: SharedFilters;
  /** Raw values that no key can take. The UI drops them and says so once. */
  invalid: { key: SharedFilterKey; value: string }[];
  /**
   * `?owner=<person's name>` tokens. Links made before owners were ids carry these;
   * only a caller holding the project roster can turn one into an id.
   */
  ownerNames: string[];
  /** True when the query string is not already in canonical form (alias, casing, bad value). */
  needsRewrite: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ID = /^\d{1,18}$/;

/** v1 Board facet keys whose values now live under a canonical key. */
const LEGACY_LABEL = 'fl';
const LEGACY_ASSIGNEE = 'fa';
const LEGACY_DUE = 'fd';
/** The v1 Schedule's "Critical path" toggle (`crit=1`), which is `critical=1` everywhere else. */
const LEGACY_CRITICAL = 'crit';
/** The v1 Board's "no assignee" token. It has no canonical key and stays Board-local. */
const LEGACY_UNASSIGNED = '__unassigned__';

function tokens(params: URLSearchParams, key: string): string[] {
  return params
    .getAll(key)
    .flatMap((raw) => raw.split(','))
    .map((part) => part.trim())
    .filter(Boolean);
}

const unique = <T>(values: T[]): T[] => [...new Set(values)];

/** Read the shared filters out of a query string. Never throws; see {@link ParsedSharedFilters}. */
export function parseSharedFilters(params: URLSearchParams): ParsedSharedFilters {
  const invalid: ParsedSharedFilters['invalid'] = [];
  const ownerNames: string[] = [];
  const refuse = (key: SharedFilterKey, value: string) => {
    invalid.push({ key, value });
  };

  const rawQuery = (params.get('q') ?? '').trim();
  let q = rawQuery;
  if (rawQuery.length > MAX_QUERY_LENGTH) {
    refuse('q', rawQuery);
    q = '';
  }

  const legacyAssignees = tokens(params, LEGACY_ASSIGNEE).filter((v) => v !== LEGACY_UNASSIGNED);
  const owner: string[] = [];
  for (const value of [...tokens(params, 'owner'), ...legacyAssignees]) {
    if (value.toLowerCase() === OWNER_ME) owner.push(OWNER_ME);
    else if (UUID.test(value)) owner.push(value.toLowerCase());
    else if (USER_ID.test(value)) owner.push(value);
    else ownerNames.push(value);
  }

  const status: TaskStatus[] = [];
  for (const value of tokens(params, 'status')) {
    const upper = value.toUpperCase();
    if ((STATUS_FACET_ORDER as string[]).includes(upper)) status.push(upper as TaskStatus);
    else refuse('status', value);
  }

  const label: string[] = [];
  for (const value of [...tokens(params, 'label'), ...tokens(params, LEGACY_LABEL)]) {
    if (UUID.test(value)) label.push(value.toLowerCase());
    else refuse('label', value);
  }

  const governance: GovernanceClass[] = [];
  for (const value of tokens(params, 'governance_class')) {
    const lower = value.toLowerCase() as GovernanceClass;
    if (GOVERNANCE_CLASSES.includes(lower)) governance.push(lower);
    else refuse('governance_class', value);
  }

  const legacyOverdue = tokens(params, LEGACY_DUE).includes('overdue');
  let overdue = legacyOverdue;
  for (const value of tokens(params, 'due')) {
    if (value.toLowerCase() === 'overdue') overdue = true;
    else refuse('due', value);
  }

  // One sprint and one epic at a time: a second value has no single right reading.
  const single = (key: 'sprint' | 'epic', extra?: string): string | null => {
    const values = unique(tokens(params, key));
    let accepted: string | null = null;
    for (const value of values) {
      const lower = value.toLowerCase();
      if (accepted === null && (UUID.test(value) || lower === extra)) accepted = lower;
      else refuse(key, value);
    }
    return accepted;
  };
  const sprint = single('sprint', SPRINT_NONE);
  const epic = single('epic');

  const flag = (key: 'critical' | 'blocked' | 'leaf'): boolean => {
    let on = false;
    for (const value of tokens(params, key)) {
      if (value === '1' || value.toLowerCase() === 'true') on = true;
      else refuse(key, value);
    }
    return on;
  };
  const legacyCritical = params.get(LEGACY_CRITICAL) === '1';
  const critical = flag('critical') || legacyCritical;
  const blocked = flag('blocked');
  const leaf = flag('leaf');

  const filters: SharedFilters = {
    q,
    owner: unique(owner),
    status: unique(status),
    label: unique(label),
    governance: unique(governance),
    overdue,
    sprint,
    epic,
    critical,
    blocked,
    leaf,
  };
  const canonical = serializeSharedFilters(filters);
  const needsRewrite =
    ownerNames.length > 0 ||
    legacyAssignees.length > 0 ||
    legacyOverdue ||
    legacyCritical ||
    params.has(LEGACY_LABEL) ||
    SHARED_FILTER_KEYS.some((key) => {
      const present = params.getAll(key);
      const expected = canonical[key];
      return expected === undefined
        ? present.length > 0
        : present.length !== 1 || present[0] !== expected;
    });
  return { filters, invalid, ownerNames: unique(ownerNames), needsRewrite };
}

/**
 * True when the query string carries any filter key, shared, legacy or Board-local
 * (`fp`), valid or not. A link like that says what to show.
 */
export function hasFilterKeys(params: URLSearchParams): boolean {
  return [
    ...SHARED_FILTER_KEYS,
    LEGACY_LABEL,
    LEGACY_ASSIGNEE,
    LEGACY_DUE,
    LEGACY_CRITICAL,
    'fp',
  ].some((key) => params.has(key));
}

/** The canonical `key → value` pairs for a filter set. Unset keys are absent. */
export function serializeSharedFilters(
  filters: SharedFilters,
): Partial<Record<SharedFilterKey, string>> {
  const out: Partial<Record<SharedFilterKey, string>> = {};
  if (filters.q.trim()) out.q = filters.q.trim();
  if (filters.owner.length > 0) out.owner = filters.owner.join(',');
  if (filters.status.length > 0) out.status = filters.status.join(',');
  if (filters.label.length > 0) out.label = filters.label.join(',');
  if (filters.governance.length > 0) out.governance_class = filters.governance.join(',');
  if (filters.overdue) out.due = 'overdue';
  if (filters.sprint) out.sprint = filters.sprint;
  if (filters.epic) out.epic = filters.epic;
  if (filters.critical) out.critical = '1';
  if (filters.blocked) out.blocked = '1';
  if (filters.leaf) out.leaf = '1';
  return out;
}

/**
 * A copy of `params` holding exactly `filters` for the shared keys. Every other
 * parameter is kept, including the two Board-local values that share a legacy key.
 */
export function withSharedFilters(
  params: URLSearchParams,
  filters: SharedFilters,
): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete(LEGACY_LABEL);
  next.delete(LEGACY_CRITICAL);
  const keepLocal = (key: string, local: string[]) => {
    if (!next.has(key)) return;
    if (local.length > 0) next.set(key, local.join(','));
    else next.delete(key);
  };
  keepLocal(
    LEGACY_ASSIGNEE,
    tokens(params, LEGACY_ASSIGNEE).filter((v) => v === LEGACY_UNASSIGNED),
  );
  keepLocal(
    LEGACY_DUE,
    tokens(params, LEGACY_DUE).filter((v) => v !== 'overdue'),
  );
  const canonical = serializeSharedFilters(filters);
  for (const key of SHARED_FILTER_KEYS) {
    const value = canonical[key];
    if (value === undefined) next.delete(key);
    else next.set(key, value);
  }
  return next;
}

// ---------------------------------------------------------------------------
// What each view can apply
// ---------------------------------------------------------------------------

export type FilterViewKey = 'schedule' | 'grid' | 'board';

/** What one view does with the shared filters. Built by the constants below. */
export interface FilterViewCapability {
  view: FilterViewKey;
  /** Used in "not applied on {label}". */
  label: string;
  /** Noun closing the result line: "9 of 41 {noun}". */
  noun: string;
  /** Appended to the result line on a phone, where the dimming is not explained elsewhere. */
  phoneNote?: string;
  /** Short reason a value has no effect here ("not on Schedule"), or null when it applies. */
  cannotApply: (key: SharedFilterKey, value: string) => string | null;
  /**
   * The view scopes itself to a sprint with its own switcher. A sprint id is then
   * that scope: it is not a chip, not cleared by Clear all, and not sent to the match read.
   */
  ownsSprint: boolean;
}

export const GRID_FILTERS: FilterViewCapability = {
  view: 'grid',
  label: 'Grid',
  noun: 'rows',
  cannotApply: () => null,
  ownsSprint: false,
};

export const SCHEDULE_FILTERS: FilterViewCapability = {
  view: 'schedule',
  label: 'Schedule',
  noun: 'match',
  phoneNote: 'others dimmed',
  cannotApply: (key, value) => (key === 'status' && value === 'BACKLOG' ? 'not on Schedule' : null),
  ownsSprint: false,
};

const BOARD_FILTERS: FilterViewCapability = {
  view: 'board',
  label: 'Board',
  noun: 'cards',
  cannotApply: () => null,
  ownsSprint: true,
};
const SPRINT_BOARD_FILTERS: FilterViewCapability = {
  ...BOARD_FILTERS,
  cannotApply: (key, value) => (key === 'status' && value === 'BACKLOG' ? 'not in a sprint' : null),
};

/** The Board loses "Status: Backlog" while it is scoped to one sprint. */
export function boardFilters(sprintScoped: boolean): FilterViewCapability {
  return sprintScoped ? SPRINT_BOARD_FILTERS : BOARD_FILTERS;
}

/** True when `sprint` is the Board switcher's scope rather than a filter. */
function isSprintScope(filters: SharedFilters, capability: FilterViewCapability): boolean {
  return capability.ownsSprint && filters.sprint !== null && filters.sprint !== SPRINT_NONE;
}

/**
 * The query parameters for the match read: the shared keys minus what this view
 * cannot apply. An empty object means nothing is filtering here.
 *
 * `leaf` is the one key the API spells differently: it is two row-kind filters there.
 */
export function appliedFilterParams(
  filters: SharedFilters,
  capability: FilterViewCapability,
): Record<string, string> {
  const { leaf, ...applied } = serializeSharedFilters({
    ...filters,
    status: filters.status.filter((s) => capability.cannotApply('status', s) === null),
    sprint: isSprintScope(filters, capability) ? null : filters.sprint,
  });
  return leaf ? { ...applied, is_cpm_rollup: 'false', is_subtask: 'false' } : applied;
}

/** One active filter value. The chip row and the popover's Active section both render these. */
export interface FilterEntry {
  id: string;
  key: SharedFilterKey;
  value: string;
  /** Why the value has no effect on this view, or null. */
  inactiveReason: string | null;
}

/** Active values in canonical key order, one entry per value, minus the Board's sprint scope. */
export function filterEntries(
  filters: SharedFilters,
  capability: FilterViewCapability,
): FilterEntry[] {
  const canonical = serializeSharedFilters(filters);
  return SHARED_FILTER_KEYS.flatMap((key) => {
    const raw = canonical[key];
    if (raw === undefined) return [];
    if (key === 'sprint' && isSprintScope(filters, capability)) return [];
    const values = key === 'q' ? [raw] : raw.split(',');
    return values.map((value) => ({
      id: `${key}:${value}`,
      key,
      value,
      inactiveReason: capability.cannotApply(key, value),
    }));
  });
}

/** `filters` without one value. */
export function withoutEntry(
  filters: SharedFilters,
  { key, value }: Pick<FilterEntry, 'key' | 'value'>,
): SharedFilters {
  switch (key) {
    case 'q':
      return { ...filters, q: '' };
    case 'owner':
      return { ...filters, owner: filters.owner.filter((v) => v !== value) };
    case 'status':
      return { ...filters, status: filters.status.filter((v) => v !== value) };
    case 'label':
      return { ...filters, label: filters.label.filter((v) => v !== value) };
    case 'governance_class':
      return { ...filters, governance: filters.governance.filter((v) => v !== value) };
    case 'due':
      return { ...filters, overdue: false };
    case 'sprint':
      return { ...filters, sprint: null };
    case 'epic':
      return { ...filters, epic: null };
    case 'critical':
      return { ...filters, critical: false };
    case 'blocked':
      return { ...filters, blocked: false };
    case 'leaf':
      return { ...filters, leaf: false };
  }
}

/** Clear all: every shared key, except a sprint that is the Board's own scope. */
export function clearedFilters(
  filters: SharedFilters,
  capability: FilterViewCapability,
): SharedFilters {
  return { ...NO_FILTERS, sprint: isSprintScope(filters, capability) ? filters.sprint : null };
}

// ---------------------------------------------------------------------------
// Carrying filters between views
// ---------------------------------------------------------------------------

const FILTER_VIEWS: ReadonlySet<string> = new Set<FilterViewKey>(['schedule', 'grid', 'board']);

/**
 * The query string a link from one project view to another should carry: `?…` or `''`.
 *
 * Only the three filtered views take part. Other routes reuse some of these names for
 * something else (`/sprints?sprint=`, `/resources?q=`), so carrying to or from them
 * would turn one page's selection into another page's filter.
 */
export function carriedFilterSearch(fromView: string, toView: string, search: string): string {
  if (!FILTER_VIEWS.has(fromView) || !FILTER_VIEWS.has(toView)) return '';
  const { filters, ownerNames } = parseSharedFilters(new URLSearchParams(search));
  const next = withSharedFilters(new URLSearchParams(), filters);
  // An owner name the current view has not resolved yet still travels, so a fast
  // click cannot drop it.
  if (ownerNames.length > 0) next.set('owner', [...filters.owner, ...ownerNames].join(','));
  const query = next.toString();
  return query ? `?${query}` : '';
}
