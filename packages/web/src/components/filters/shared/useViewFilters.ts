import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ResourceKind } from '@/api/types';
import { nameWithKind } from '@/features/resources/resourceKind';
import { useLocation, useNavigate } from 'react-router';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { toast } from '@/components/Toast/toast';
import { useLabels } from '@/hooks/useLabels';
import { useProjectResourcePool } from '@/hooks/useProjectResourcePool';
import { useSprints } from '@/hooks/useSprints';
import { isTypingInInput } from '@/hooks/useGlobalShortcut';
import { isModalOpen } from '@/lib/dialogKeys';
import { statusDisplayName } from '@/components/filters/statusFilter';
import type { GovernanceClass, Task, TaskStatus } from '@/types';
import { governanceLabel } from '@/lib/taskClassification';
import {
  OWNER_ME,
  SPRINT_NONE,
  appliedFilterParams,
  clearedFilters,
  filterEntries,
  parseSharedFilters,
  withSharedFilters,
  withoutEntry,
  type FilterEntry,
  type FilterViewCapability,
  type SharedFilters,
} from './sharedFilters';
import { useTaskMatch, type TaskMatchStatus } from './useTaskMatch';

const UNDO_MS = 10_000;

/** An active filter with the words a person reads for it. */
export interface LabeledFilterEntry extends FilterEntry {
  /** "Owner: Aisha N." */
  label: string;
  /** "Aisha N.", for a phone chip. */
  shortLabel: string;
  /** Screen-reader name: the label, plus why it has no effect here. */
  accessibleName: string;
}

export interface FilterOption {
  id: string;
  name: string;
  /** Rows of this view that carry the value; omitted where that is not meaningful. */
  count?: number;
  /** Label palette key. */
  color?: string;
}

/** `current` with every key that differs between `before` and `after` put back to `before`. */
function restoreKeys(current: string, before: URLSearchParams, after: URLSearchParams): string {
  const next = new URLSearchParams(current);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const values = before.getAll(key);
    if (values.join() === after.getAll(key).join()) continue;
    next.delete(key);
    for (const value of values) next.append(key, value);
  }
  const query = next.toString();
  return query ? `?${query}` : '';
}

/** A view's own filters, cleared and undone together with the shared ones. */
export interface OwnFilters {
  /** How many are on, added to the toast's count. */
  count: number;
  clearParams: (params: URLSearchParams) => void;
  /** Puts back what the URL does not hold. */
  restore: () => void;
}

export interface ViewFilters {
  capability: FilterViewCapability;
  filters: SharedFilters;
  entries: LabeledFilterEntry[];
  /** Writes the next filter set to the URL, replacing the history entry. */
  update: (next: (current: SharedFilters) => SharedFilters) => void;
  removeEntry: (entry: FilterEntry) => void;
  toggleMine: () => void;
  /**
   * Clears the shared keys, offers Undo, and returns focus to the Filter button. A view that
   * clears its own keys in the same act passes `own`: two separate URL writes in one
   * tick would overwrite each other.
   */
  clearAll: (own?: OwnFilters) => void;
  status: TaskMatchStatus;
  /** Matching task ids; null means show every row. Hide or dim by this and nothing else. */
  ids: ReadonlySet<string> | null;
  retry: () => void;
  /** Rows this view draws that match, and rows it draws at all. */
  matching: number;
  total: number;
  options: {
    owner: FilterOption[];
    label: FilterOption[];
    sprint: FilterOption[];
    epic: FilterOption[];
  };
  statusCounts: ReadonlyMap<TaskStatus, number>;
  governanceCounts: ReadonlyMap<GovernanceClass, number>;
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
  chipsHidden: boolean;
  announcement: string;
  filterButtonRef: RefObject<HTMLButtonElement | null>;
}

export interface UseViewFiltersOptions {
  /** Null turns the whole hook off: nothing is read, rewritten or bound to a key. */
  projectId: string | null;
  capability: FilterViewCapability;
  /** The project's loaded tasks: names, counts and epics for the pickers. */
  rows: readonly Task[] | undefined;
  /**
   * The subset the view would draw with no filter on. The counts are taken over this,
   * so "9 of 41" never exceeds what is on screen. Defaults to `rows`.
   */
  drawn?: readonly Task[];
  /**
   * Called when the person turns Mine on or off here (toggle, M, chip, Clear all,
   * Undo, the panel). Never for a value that arrived in the URL.
   */
  onMineChange?: (mine: boolean) => void;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Says that part of a link could not be applied. */
export function noticeDroppedFilters(count: number): void {
  const verb = count === 1 ? "wasn't" : "weren't";
  toast.info(`${plural(count, 'filter')} in the link ${verb} understood`);
}

function countBy<K>(rows: readonly Task[], keysOf: (t: Task) => K[]): Map<K, number> {
  const counts = new Map<K, number>();
  for (const row of rows) for (const k of keysOf(row)) counts.set(k, (counts.get(k) ?? 0) + 1);
  return counts;
}

/**
 * Shared filter state for one view: the URL is the only store, the server decides what
 * matches, and the view reads `ids`. Pair it with `<FilterBar view={…} />`.
 */
export function useViewFilters({
  projectId,
  capability,
  rows,
  drawn = rows,
  onMineChange,
}: UseViewFiltersOptions): ViewFilters {
  const [searchParams, setSearchParams] = usePageSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const parsed = useMemo(() => parseSharedFilters(searchParams), [searchParams]);
  const { filters, invalid, ownerNames, needsRewrite } = parsed;

  const [panelOpen, setPanelOpen] = useState(false);
  const [chipsHidden, setChipsHidden] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const filterButtonRef = useRef<HTMLButtonElement>(null);

  const { data: pool, isError: poolFailed } = useProjectResourcePool(projectId ?? '');
  const { data: labels } = useLabels(projectId ?? undefined);
  const { sprints } = useSprints(panelOpen || filters.sprint ? projectId : null);

  // The roster, plus anyone still assigned to a loaded row after leaving it.
  const people = useMemo(() => {
    const byId = new Map<
      string,
      { id: string; name: string; isMe: boolean; kind?: ResourceKind }
    >();
    for (const r of pool ?? []) {
      byId.set(r.resourceId, {
        id: r.resourceId,
        name: r.resource.name,
        isMe: r.resource.isMe === true,
        kind: r.resource.kind,
      });
    }
    for (const row of rows ?? []) {
      for (const a of row.assignees) {
        if (!byId.has(a.resourceId)) {
          byId.set(a.resourceId, { id: a.resourceId, name: a.name, isMe: false, kind: a.kind });
        }
      }
    }
    return byId;
  }, [pool, rows]);
  const rosterSettled = pool !== undefined || poolFailed === true;

  const update = useCallback(
    (next: (current: SharedFilters) => SharedFilters) => {
      setAnnouncement('');
      setSearchParams(
        (prev) => {
          const current = parseSharedFilters(prev).filters;
          const updated = next(current);
          const mine = updated.owner.includes(OWNER_ME);
          if (mine !== current.owner.includes(OWNER_ME)) onMineChange?.(mine);
          return withSharedFilters(prev, updated);
        },
        // The controls are bound to the URL. Without the flush a ticked box springs back
        // until the router's transition lands.
        { replace: true, flushSync: true },
      );
    },
    [setSearchParams, onMineChange],
  );

  // Bring an old or hand-edited link into canonical form, saying once what was dropped.
  // Idempotent, and re-run after every navigation (`location.key`): other effects also write
  // this URL on mount and the last write wins, so a rewrite can be lost without the query
  // string ever changing.
  const noticed = useRef(new Set<string>());
  useEffect(() => {
    if (!needsRewrite || projectId === null) return;
    if (ownerNames.length > 0 && !rosterSettled) return;
    const byName = new Map([...people.values()].map((p) => [p.name, p.id]));
    const resolved = ownerNames.flatMap((name) => byName.get(name) ?? []);
    const dropped = [
      ...invalid.map((v) => `${v.key}:${v.value}`),
      ...ownerNames.filter((name) => !byName.has(name)).map((name) => `owner:${name}`),
    ].filter((token) => !noticed.current.has(token));
    dropped.forEach((token) => noticed.current.add(token));
    if (dropped.length > 0) noticeDroppedFilters(dropped.length);
    setSearchParams(
      (prev) =>
        withSharedFilters(prev, {
          ...filters,
          owner: [...new Set([...filters.owner, ...resolved])],
        }),
      { replace: true },
    );
  }, [
    needsRewrite,
    projectId,
    invalid,
    ownerNames,
    rosterSettled,
    people,
    filters,
    setSearchParams,
    location.key,
  ]);

  const applied = useMemo(() => appliedFilterParams(filters, capability), [filters, capability]);
  const match = useTaskMatch(projectId, applied);
  // A name waiting for the roster is a filter that has not been asked yet; showing every
  // row meanwhile would be a wrong answer.
  const awaitingNames = projectId !== null && ownerNames.length > 0 && !rosterSettled;

  const { matching, total } = useMemo(() => {
    const list = drawn ?? [];
    const { ids } = match;
    return {
      total: list.length,
      matching: ids ? list.filter((t) => ids.has(t.id)).length : list.length,
    };
  }, [drawn, match]);

  const epics = useMemo(
    () =>
      (rows ?? []).filter((t) => t.taskType === 'epic').map((t) => ({ id: t.id, name: t.name })),
    [rows],
  );

  const entries = useMemo(() => {
    const words = (e: FilterEntry): [prefix: string | null, value: string] => {
      const found = (name: string | undefined, settled: boolean, noun: string) =>
        name ?? (settled ? `unknown ${noun}` : '…');
      switch (e.key) {
        case 'q':
          return [null, `"${e.value}"`];
        case 'owner':
          if (e.value === OWNER_ME) return ['Owner', 'Me'];
          if (/^\d+$/.test(e.value)) return ['Owner', `user ${e.value}`];
          return ['Owner', found(people.get(e.value)?.name, rosterSettled, 'user')];
        case 'status':
          return ['Status', statusDisplayName(e.value as TaskStatus)];
        case 'label':
          return [
            'Label',
            found(labels?.find((l) => l.id === e.value)?.name, labels !== undefined, 'label'),
          ];
        case 'governance_class':
          return ['Governance', governanceLabel(e.value)];
        case 'due':
          return [null, 'Overdue'];
        case 'sprint':
          if (e.value === SPRINT_NONE) return ['Sprint', 'none'];
          return [
            'Sprint',
            found(sprints.find((s) => s.id === e.value)?.name, sprints.length > 0, 'sprint'),
          ];
        case 'epic':
          return [
            'Epic',
            found(epics.find((t) => t.id === e.value)?.name, rows !== undefined, 'epic'),
          ];
        case 'critical':
          return [null, 'Critical'];
        case 'blocked':
          return [null, 'Blocked'];
        case 'leaf':
          return [null, 'No phases or subtasks'];
      }
    };
    return filterEntries(filters, capability).map((e): LabeledFilterEntry => {
      const [prefix, value] = words(e);
      const label = prefix ? `${prefix}: ${value}` : value;
      const where = `not applied on ${capability.label}`;
      const detail =
        e.inactiveReason === null || e.inactiveReason === `not on ${capability.label}`
          ? ''
          : `, ${e.inactiveReason}`;
      return {
        ...e,
        label,
        shortLabel: value,
        accessibleName: e.inactiveReason === null ? label : `${label}, ${where}${detail}`,
      };
    });
  }, [filters, capability, people, rosterSettled, labels, sprints, epics, rows]);

  const options = useMemo(() => {
    const list = drawn ?? [];
    const byOwner = countBy(list, (t) => t.assignees.map((a) => a.resourceId));
    const byLabel = countBy(list, (t) => (t.labels ?? []).map((l) => l.id));
    const mine = [...people.values()].filter((p) => p.isMe).map((p) => p.id);
    // "Me" stands in for the signed-in person's own roster rows, unless a link names one.
    const others = [...people.values()]
      .filter((p) => !p.isMe || filters.owner.includes(p.id))
      .map((p) => ({ id: p.id, name: nameWithKind(p.name, p.kind), count: byOwner.get(p.id) ?? 0 }))
      .sort((a, b) => Number(b.count > 0) - Number(a.count > 0) || a.name.localeCompare(b.name));
    return {
      owner: [
        {
          id: OWNER_ME,
          name: 'Me',
          count: list.filter((t) => t.assignees.some((a) => mine.includes(a.resourceId))).length,
        },
        ...others,
      ],
      label: (labels ?? []).map((l) => ({
        id: l.id,
        name: l.name,
        color: l.color,
        count: byLabel.get(l.id) ?? 0,
      })),
      sprint: [
        { id: SPRINT_NONE, name: 'No sprint' },
        ...sprints.map((s) => ({ id: s.id, name: s.name })),
      ],
      epic: epics,
    };
  }, [drawn, people, labels, sprints, epics, filters.owner]);
  const statusCounts = useMemo(() => countBy(drawn ?? [], (t) => [t.status]), [drawn]);
  const governanceCounts = useMemo(
    () => countBy(drawn ?? [], (t) => (t.governanceClass ? [t.governanceClass] : [])),
    [drawn],
  );

  const removeEntry = useCallback(
    (entry: FilterEntry) => update((current) => withoutEntry(current, entry)),
    [update],
  );
  const toggleMine = useCallback(
    () =>
      update((current) => ({
        ...current,
        owner: current.owner.includes(OWNER_ME)
          ? current.owner.filter((v) => v !== OWNER_ME)
          : [...current.owner, OWNER_ME],
      })),
    [update],
  );

  // Undo can be pressed after the view's other settings have changed, and the toast
  // holds the callback from the moment of clearing.
  const latestLocation = useRef(location);
  useEffect(() => {
    latestLocation.current = location;
  }, [location]);

  const clearAll = useCallback(
    (own?: OwnFilters) => {
      const cleared = entries.length + (own?.count ?? 0);
      if (cleared === 0) return;
      const before = { pathname: location.pathname, search: location.search, hash: location.hash };
      const hadMine = filters.owner.includes(OWNER_ME);
      if (hadMine) onMineChange?.(false);
      const withoutFilters = (prev: URLSearchParams) => {
        const next = withSharedFilters(
          prev,
          clearedFilters(parseSharedFilters(prev).filters, capability),
        );
        own?.clearParams(next);
        return next;
      };
      setSearchParams(withoutFilters, { replace: true });
      setAnnouncement(`Filters cleared. ${plural(total, 'task')}.`);
      toast.action(
        `${plural(cleared, 'filter')} cleared.`,
        {
          label: 'Undo',
          onClick: () => {
            own?.restore();
            if (hadMine) onMineChange?.(true);
            // Only the filter keys go back: a sort or column picked since stays.
            const then = new URLSearchParams(before.search);
            const current = latestLocation.current;
            const search = restoreKeys(current.search, then, withoutFilters(then));
            void navigate(
              { pathname: before.pathname, search, hash: current.hash },
              { replace: true },
            );
          },
        },
        { durationMs: UNDO_MS },
      );
      filterButtonRef.current?.focus();
    },
    [entries.length, location, setSearchParams, capability, total, navigate, filters, onMineChange],
  );

  // Bare-letter shortcuts: F shows or hides the chips, M toggles Mine. They yield to any
  // field, any surface that already handled the key, and any open modal.
  useEffect(() => {
    if (projectId === null) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingInInput(e.target) || isModalOpen()) return;
      const key = e.key.toLowerCase();
      if (key === 'm') {
        e.preventDefault();
        toggleMine();
      } else if (key === 'f') {
        e.preventDefault();
        setChipsHidden(!chipsHidden);
        setAnnouncement(chipsHidden ? 'Filter chips shown.' : 'Filter chips hidden.');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [projectId, toggleMine, chipsHidden]);

  return {
    capability,
    filters,
    entries,
    update,
    removeEntry,
    toggleMine,
    clearAll,
    status: awaitingNames ? 'first-load' : match.status,
    ids: match.ids,
    retry: match.retry,
    matching,
    total,
    options,
    statusCounts,
    governanceCounts,
    panelOpen,
    setPanelOpen,
    chipsHidden,
    announcement,
    filterButtonRef,
  };
}
