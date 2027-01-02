import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';

import { KindTile } from '@/features/resources/KindTile';
import { tileKind } from '@/features/resources/resourceKind';
import { SearchIcon } from '@/components/Icons';
import { altKeyLabel, modifierKeyLabel } from '@/lib/platform';
import { useTogglePin } from '@/hooks/usePins';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useProjectId } from '@/hooks/useProjectId';
import { useProgramId } from '@/hooks/useProgramId';
import { useCommandPaletteStore } from '@/stores/commandPaletteStore';
import { QuickLogTime } from '@/features/timeentry/QuickLogTime';
import { usePaletteRefLookup } from '@/hooks/usePaletteRefLookup';
import { looksLikeRef } from './refSearch';
import { filterCommandItems, type CommandItem } from './commandItems';
import { promoteTopMatches } from './searchRanking';
import { useCrossProjectViewItems } from './useCrossProjectViewItems';
import { useCommandItems } from './useCommandItems';
import { LogTimeForm } from './LogTimeForm';
import { unlistedEntitySettings } from './settingsItems';

const GROUP_LABEL: Record<CommandItem['group'], string> = {
  reference: 'Reference',
  best: 'Best match',
  projectView: 'Views in other projects',
  sprint: 'Current sprint',
  sprintTask: 'Current sprint tasks',
  task: 'Tasks',
  label: 'Labels',
  current: 'Current project',
  person: 'People',
  epic: 'Epics',
  story: 'Stories',
  milestone: 'Milestones',
  // Scope-qualified because `task` above is already 'Tasks' (this project's tasks);
  // two identical headers spanning different scopes is the redundancy defect the
  // 2026-07-26 red team flagged. 'Milestones' needs no qualifier — nothing competes
  // with it, and a word that carries no information is noise (ADR-0662 D3).
  omniTask: 'Tasks in all projects',
  pinned: 'Pinned',
  recent: 'Recent',
  recentSettings: 'Recent settings',
  jump: 'Jump to',
  settings: 'Settings',
  settingField: 'Settings fields',
  backlog: 'Backlog',
  board: 'Board',
  action: 'Actions',
};
// Render + keyboard-nav order. `sprint` (jump to today's active sprint board, the
// first-class issue 1594 action) leads always; `sprintTask` (active-sprint tasks,
// ADR-0508) then `task` (all other tasks) follow — both query-gated; `label`
// (#2334) sits with them so every task-finding result reads as one block before
// `current` (in-context role targets), then the query-gated global searches — `person`
// (people), `epic` + `story` (cross-program Epic/Story omni-search, ADR-0508 D4) —
// sit above the two cold-only strips and the global navigation. `pinned` (#2390)
// leads `recent`: a pin is a standing intent the user declared, a recent visit is
// only where they happened to be, so an empty query opens on Pinned then Recent.
const GROUP_ORDER: CommandItem['group'][] = [
  // An exact key or reference (#3888) names one object, so it outranks a name match.
  'reference',
  'best',
  'sprint',
  'sprintTask',
  'task',
  'label',
  'current',
  'person',
  'epic',
  'story',
  'milestone',
  'omniTask',
  'projectView',
  'pinned',
  'recent',
  'recentSettings',
  'jump',
  'settings',
  'settingField',
  'backlog',
  'board',
  'action',
];

/** Calm mono chip styling per tag. Only "Sprint" (live/now) gets a brand tint;
 *  every other type stays neutral so the result list reads as one quiet column. */
const CHIP_CLASS: Record<string, string> = {
  Sprint: 'bg-brand-primary/10 text-brand-primary',
};
const DEFAULT_CHIP_CLASS = 'bg-neutral-surface-sunken text-neutral-text-secondary';

/** Max task results shown (ADR-0138) — keep the list scannable. */
const TASK_RESULT_CAP = 8;
/** Max active-sprint task results shown (ADR-0508) — a bounded working set the
 *  user recognizes, so a higher-but-still-scannable cap than project-wide tasks. */
const SPRINT_TASK_RESULT_CAP = 25;
/** Max people results shown (ADR-0401) — same scannability budget as tasks. */
const PERSON_RESULT_CAP = 6;
/** Max Epic and Story omni-search results shown (ADR-0508 D4) — the server returns
 *  a paginated page; the palette shows a scannable slice per group, same budget as
 *  people. The endpoint is the source of truth for access scope; this is display. */
const EPIC_RESULT_CAP = 6;
const STORY_RESULT_CAP = 6;
/** Global omni-search task/milestone caps (#2442). Six to match the other global
 *  tiers (person/epic/story) — deliberately NOT TASK_RESULT_CAP, which belongs to
 *  the project-scoped tier and its scope-relaxation story. */
const MILESTONE_RESULT_CAP = 6;
const OMNI_TASK_RESULT_CAP = 6;
/** No-match fallback views from other projects (#4504) — one project's worth of
 *  the same view is one row, so eight keeps it scannable. */
const PROJECT_VIEW_RESULT_CAP = 8;
/** Settings controls (#2324) — a short query matches dozens. */
const SETTING_FIELD_RESULT_CAP = 8;

/**
 * Apply the per-section result caps to the filtered list, preserving order so the
 * flat list drives both rendering and keyboard nav identically:
 *  - `sprintTask` (active-sprint tasks, ADR-0508) are query-gated and capped at
 *    {@link SPRINT_TASK_RESULT_CAP}.
 *  - `task` (all other tasks) are query-gated (a cold palette never dumps
 *    arbitrary tasks) and capped at {@link TASK_RESULT_CAP}.
 *  - `person` are already query-gated at the hook (only built with a non-empty
 *    query) and capped at {@link PERSON_RESULT_CAP}.
 *  - `recent` are cold-only: dropped once a query is typed so the `jump` fuzzy
 *    filter alone owns search (the hook already stops building them when typing;
 *    this is the belt-and-braces enforcement of that invariant).
 * Truncation is surfaced to the user by {@link CommandPalette} via an explicit
 * "showing N" hint, so the cap is never silent (#1940).
 */
/** Per-group result cap; a group absent here is uncapped (jump/board/action). */
const RESULT_CAPS: Partial<Record<CommandItem['group'], number>> = {
  sprintTask: SPRINT_TASK_RESULT_CAP,
  task: TASK_RESULT_CAP,
  person: PERSON_RESULT_CAP,
  epic: EPIC_RESULT_CAP,
  story: STORY_RESULT_CAP,
  milestone: MILESTONE_RESULT_CAP,
  omniTask: OMNI_TASK_RESULT_CAP,
  projectView: PROJECT_VIEW_RESULT_CAP,
  settingField: SETTING_FIELD_RESULT_CAP,
};
/** Groups shown only once a query is typed — a cold palette never dumps them. */
const QUERY_ONLY_GROUPS = new Set<CommandItem['group']>([
  'sprintTask',
  'task',
  'epic',
  'story',
  // Global tasks/milestones are query-gated for the same reason as epic/story: a
  // cold palette must never dump every task the user can see (ADR-0662 D3).
  'milestone',
  'omniTask',
  // Settings sections (ADR-0606/#2319) surface only when typing — cold, the palette
  // shows the three top-level `jump` settings targets, not ~20 section rows.
  'settings',
  'settingField',
]);

/** Whether `item` survives the caps, mutating `counts` when it is kept. Drops
 *  wrong-phase items (`recent` once typing starts; query-only groups while cold)
 *  and anything over its group's cap. */
function withinResultCaps(
  item: CommandItem,
  hasQuery: boolean,
  counts: Map<CommandItem['group'], number>,
): boolean {
  const { group } = item;
  if (group === 'recent' || group === 'recentSettings') return !hasQuery;
  if (!hasQuery && QUERY_ONLY_GROUPS.has(group)) return false;
  const cap = RESULT_CAPS[group];
  if (cap === undefined) return true;
  const seen = counts.get(group) ?? 0;
  if (seen >= cap) return false;
  counts.set(group, seen + 1);
  return true;
}

/**
 * Drop the other rows that open the object a resolved reference (#3888) already
 * names, so each object has one row. The reference row takes the dropped row's
 * name as its detail, which keeps the title on screen.
 */
function foldIntoRefRow(items: CommandItem[]): CommandItem[] {
  const ref = items.find((i) => i.group === 'reference');
  if (!ref) return items;
  const [, type, id] = ref.id.split(':');
  // Row ids are `<type>:<id>`, `jump:<type>:<id>` or `omni:<group>:<id>`.
  const suffix = `:${id}`;
  const twins = items.filter((i) => {
    if (!i.id.endsWith(suffix)) return false;
    const prefix = i.id.slice(0, -suffix.length);
    return prefix === type || prefix === `jump:${type}` || /^omni:[a-z]+$/.test(prefix);
  });
  if (twins.length === 0) return items;
  return items
    .filter((i) => !twins.includes(i))
    .map((i) => (i === ref ? { ...i, detail: i.detail ?? twins[0].label } : i));
}

/**
 * Apply the caps and keep one row per task (#5363). The project-scoped tier and the
 * global omni-search tier both match a task of the current project; the
 * project-scoped row wins (it carries WBS and status). Only a project row that
 * actually survived its cap suppresses the omni row — a task truncated out of the
 * project tier must still be reachable through the global one.
 */
function applyResultCaps(
  items: CommandItem[],
  query: string,
): { items: CommandItem[]; truncatedGroups: Set<CommandItem['group']> } {
  const hasQuery = query.trim().length > 0;
  const counts = new Map<CommandItem['group'], number>();
  const shown = new Set<string>();
  const truncatedGroups = new Set<CommandItem['group']>();
  const kept = foldIntoRefRow(items).filter((item) => {
    // `omni:task:<uuid>` duplicates the project tier's `task:<uuid>`. Project
    // groups precede the omni groups, so `shown` is complete by the time it is read.
    if (item.id.startsWith('omni:task:') && shown.has(item.id.slice('omni:'.length))) {
      return false;
    }
    const within = withinResultCaps(item, hasQuery, counts);
    if (within) shown.add(item.id);
    else if (RESULT_CAPS[item.group] !== undefined) truncatedGroups.add(item.group);
    return within;
  });
  return { items: kept, truncatedGroups };
}

/** Per-group truncation state, threaded from {@link CommandPalette} to the results
 *  subcomponents so the "showing N" cues stay in sync with the caps.
 *  `truncatedGroups` holds every group that overflowed its {@link RESULT_CAPS}
 *  entry; `sprintTaskTotal` backs the sprint group's "N of M" total. */
interface TruncationCues {
  truncatedGroups: Set<CommandItem['group']>;
  sprintTaskTotal: number;
}

/** The "showing N" overflow hint for a capped group — sprint tasks name the total
 *  (a bounded, countable set, ADR-0508); every other capped group (task, person,
 *  epic, story) says "first N". Renders nothing when the group did not overflow. */
function GroupOverflowHint({
  group,
  truncatedGroups,
  sprintTaskTotal,
}: { group: CommandItem['group'] } & TruncationCues) {
  if (!truncatedGroups.has(group)) return null;
  if (group === 'sprintTask') {
    return (
      <p className="px-3 pb-1 pt-0.5 text-xs text-neutral-text-secondary" role="note">
        Showing {SPRINT_TASK_RESULT_CAP} of {sprintTaskTotal} — refine your search to narrow it
        down.
      </p>
    );
  }
  const cap = RESULT_CAPS[group];
  if (cap === undefined) return null;
  return (
    <p className="px-3 pb-1 pt-0.5 text-xs text-neutral-text-secondary" role="note">
      Showing first {cap} — refine your search to narrow it down.
    </p>
  );
}

/** One result row (`role="option"`). Hover moves the active selection; the tag
 *  chip and optional detail/EE badge render inline. */
function PaletteOption({
  item,
  isActive,
  onHover,
}: {
  item: CommandItem;
  isActive: boolean;
  onHover: () => void;
}) {
  return (
    <button
      id={`cmdk-opt-${item.id}`}
      role="option"
      aria-selected={isActive}
      type="button"
      // Options are driven via the input's aria-activedescendant, so they must
      // not be tab stops — otherwise Tab/Escape leave the combobox model (#2203).
      tabIndex={-1}
      onMouseMove={onHover}
      onClick={() => item.run()}
      className={`flex min-h-[44px] w-full items-center justify-between gap-3 px-3 py-2.5 text-left text-sm ${
        isActive ? 'bg-brand-primary/10 text-brand-primary' : 'text-neutral-text-primary'
      }`}
    >
      <span className="flex min-w-0 items-baseline gap-2">
        {item.swatch && (
          // Decorative: the label's name is the primary text right beside it, so
          // the swatch never carries meaning on its own (#2334).
          <span
            aria-hidden="true"
            className="size-2 shrink-0 self-center rounded-sm"
            style={{ backgroundColor: item.swatch }}
          />
        )}
        {tileKind(item.resourceKind) && (
          // Hidden: the row's own tag already says the kind in words.
          <span aria-hidden="true" className="self-center">
            <KindTile kind={item.resourceKind} size={22} />
          </span>
        )}
        <span className="min-w-0 truncate">{item.label}</span>
        {item.detail && (
          // A settings row's detail is its scope, the only thing telling two
          // same-named sections apart, so it stays visible on a phone (#2322).
          <span
            className={`tppm-mono text-xs text-neutral-text-secondary ${
              item.group === 'settings' ||
              item.group === 'settingField' ||
              item.group === 'recentSettings'
                ? 'min-w-0 truncate'
                : 'hidden shrink-0 sm:inline'
            }`}
          >
            {item.detail}
          </span>
        )}
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {item.gated && (
          <span className="tppm-mono rounded-chip bg-semantic-at-risk-bg px-1.5 py-0.5 text-xs text-semantic-at-risk">
            EE
          </span>
        )}
        {item.badge && (
          <span className="tppm-mono rounded-chip border border-neutral-border px-1.5 py-0.5 text-xs text-neutral-text-secondary">
            {item.badge}
          </span>
        )}
        <span
          className={`tppm-mono rounded-chip px-1.5 py-0.5 text-xs ${
            CHIP_CLASS[item.tag] ?? DEFAULT_CHIP_CLASS
          }`}
        >
          {item.tag}
        </span>
      </span>
    </button>
  );
}

/** One labelled result group (`role="group"`) — header, overflow hint, options.
 *  Renders nothing when the group has no items. */
function PaletteGroup({
  group,
  items,
  activeItem,
  onHover,
  cues,
}: {
  group: CommandItem['group'];
  items: CommandItem[];
  activeItem: CommandItem | undefined;
  onHover: (item: CommandItem) => void;
  cues: TruncationCues;
}) {
  const groupItems = items.filter((i) => i.group === group);
  if (groupItems.length === 0) return null;
  return (
    <div
      className="py-1"
      role="group"
      aria-label={GROUP_LABEL[group]}
      data-testid={`cmdk-group-${group}`}
    >
      {/* The group's aria-label already names it; hide the visible twin (rule 171). */}
      <p
        aria-hidden="true"
        className="tppm-mono px-3 py-1 text-xs uppercase tracking-wider text-neutral-text-secondary"
      >
        {GROUP_LABEL[group]}
      </p>
      <GroupOverflowHint group={group} {...cues} />
      {groupItems.map((item) => (
        <PaletteOption
          key={item.id}
          item={item}
          isActive={item.id === activeItem?.id}
          onHover={() => onHover(item)}
        />
      ))}
    </div>
  );
}

/** The listbox body: an empty-state line, or the ordered result groups. */
function PaletteResultsBody({
  items,
  query,
  activeItem,
  onHover,
  truncatedGroups,
  sprintTaskTotal,
  fallback,
  lookingUp,
}: {
  items: CommandItem[];
  query: string;
  /** True while a key or `PLAT-T-10` reference is still being resolved (#3888). */
  lookingUp: boolean;
  /** True when `items` are the cross-project view fallback, not direct matches. */
  fallback: boolean;
  activeItem: CommandItem | undefined;
  onHover: (item: CommandItem) => void;
} & TruncationCues) {
  if (items.length === 0 && lookingUp) {
    return (
      <p className="px-4 py-6 text-center text-sm text-neutral-text-secondary">
        Looking up “{query.trim()}”…
      </p>
    );
  }
  if (items.length === 0) {
    return (
      <p className="px-4 py-6 text-center text-sm text-neutral-text-secondary">
        No matches for “{query}”.
        <span className="mt-1 block text-xs">
          Search covers tasks, people, epics, stories, milestones, projects, programs and settings.
        </span>
      </p>
    );
  }
  const cues: TruncationCues = { truncatedGroups, sprintTaskTotal };
  return (
    <>
      {fallback && (
        <p className="px-3 pb-1 pt-2 text-sm text-neutral-text-secondary" role="note">
          No matches for “{query}” here — these views exist in other projects.
        </p>
      )}
      {/* The server returned one page of more work-item matches, so a group can be
      short without its own "Showing first N" cue firing (#3895). */}
      {items.some((i) => i.moreOnServer) && (
        <p className="px-3 pb-1 pt-2 text-xs text-neutral-text-secondary" role="note">
          Not every matching work item is listed — type more of the title to narrow it.
        </p>
      )}
      {GROUP_ORDER.map((group) => (
        <PaletteGroup
          key={group}
          group={group}
          items={items}
          activeItem={activeItem}
          onHover={onHover}
          cues={cues}
        />
      ))}
    </>
  );
}

/**
 * ⌘K / Ctrl+K command palette (v2 design system). A centered overlay with a fuzzy
 * filter over Jump-to destinations (My Work, programs, projects) and global
 * Actions. Keyboard-first: ↑/↓ move, Enter runs, Esc closes. Built on the v2
 * golden tokens (shadow-pop is sanctioned for this pop surface; ADR-0126).
 *
 * Accessibility: a labelled modal dialog; the input is a combobox driving a
 * listbox via `aria-activedescendant`, so focus stays in the field while the
 * arrow keys move the visual selection (the standard combobox pattern).
 */
export function CommandPalette() {
  const open = useCommandPaletteStore((s) => s.open);
  const setOpen = useCommandPaletteStore((s) => s.setOpen);
  const logTimeTarget = useCommandPaletteStore((s) => s.logTimeTarget);
  const setLogTimeTarget = useCommandPaletteStore((s) => s.setLogTimeTarget);
  const quickLog = useCommandPaletteStore((s) => s.quickLog);
  const online = useOnlineStatus();

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Trap Tab focus inside the palette and restore focus to the trigger on close
  // (WCAG 2.4.3 — the palette previously dropped focus to <body>). The hook only
  // intercepts Tab and Escape, so the combobox's own ↑/↓/Enter nav is untouched.
  // Escape is routed here (the hook stopPropagation's it), so the input's
  // onKeyDown no longer handles Escape — avoids a rule-204 double-fire.
  const trapRef = useFocusTrap<HTMLDivElement>(open, () => setOpen(false));
  // Shared with every other pin surface, so a pin made here lands in the rail,
  // the header, and the cards without a refetch.
  const togglePin = useTogglePin();

  // Build live items only while open so the Tier-2 detail queries stay inert; the
  // query drives the server-side people tier (ADR-0401).
  const allItems = useCommandItems(open, query);
  const currentProjectId = useProjectId();
  const currentProgramId = useProgramId();
  const unlisted = unlistedEntitySettings(
    query,
    currentProjectId ? 'project' : currentProgramId ? 'program' : null,
  );

  // Same cache entry as the reference row's lookup; `undefined` means unsettled,
  // so "No matches" is not claimed before the server has answered (#3888).
  const lookingUp = usePaletteRefLookup(query, open) === undefined && open && looksLikeRef(query);

  const crossProjectViews = useCrossProjectViewItems(open, query);
  const directMatches = useMemo(
    () => promoteTopMatches(filterCommandItems(allItems, query), query),
    [allItems, query],
  );
  // No-match state: offer the views other projects have (#4504) instead of a dead end.
  // A settings control naming the word (#2324) is not the view that was asked for,
  // so it does not count as a match; it stays listed below the offered views.
  const fallback =
    directMatches.every((i) => i.group === 'settingField') && crossProjectViews.length > 0;
  const filtered = useMemo(
    () => (fallback ? [...crossProjectViews, ...directMatches] : directMatches),
    [fallback, crossProjectViews, directMatches],
  );
  // `truncatedGroups` drives the explicit "showing first N" hints so the truncation
  // is never silent (#1940).
  const { items, truncatedGroups } = useMemo(
    () => applyResultCaps(filtered, query),
    [filtered, query],
  );
  // Total active-sprint task matches (before the cap) — drives the "Showing 25 of
  // {M}" cue, which names the total because a sprint is a bounded, countable set
  // (ADR-0508); project-wide tasks stay "first N" (no alarming unbounded total).
  const sprintTaskTotal = useMemo(
    () => filtered.filter((i) => i.group === 'sprintTask').length,
    [filtered],
  );

  // Announce the result count to SR users (#2203) — the listbox re-renders
  // silently as the query narrows. Debounced so it speaks the settled count
  // once, not on every keystroke; cleared when there is no query or the
  // palette is closed.
  const [resultsAnnouncement, setResultsAnnouncement] = useState('');
  useEffect(() => {
    const q = query.trim();
    if (!open || !q || (lookingUp && items.length === 0)) {
      setResultsAnnouncement('');
      return undefined;
    }
    const id = window.setTimeout(() => {
      setResultsAnnouncement(
        items.length === 0
          ? `No matches for ${q}`
          : fallback
            ? `No matches for ${q}. ${items.length} view${items.length === 1 ? '' : 's'} in other projects`
            : `${items.length} result${items.length === 1 ? '' : 's'}`,
      );
    }, 300);
    return () => window.clearTimeout(id);
  }, [open, query, items.length, fallback, lookingUp]);

  // Reset query + selection each time the palette opens, and focus the input.
  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      // Defer so the element exists and the browser doesn't scroll-jank.
      const id = window.setTimeout(() => inputRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [open]);

  // Returning from the inline log-time form remounts the search field; put the
  // caret back in it so keyboard users are not left on <body> (#1211).
  const inLogTime = logTimeTarget !== null || quickLog;
  useEffect(() => {
    if (open && !inLogTime) inputRef.current?.focus();
  }, [open, inLogTime]);

  // Keep the active row in view as the selection moves.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector('[aria-selected="true"]');
    // Optional call: jsdom (tests) does not implement scrollIntoView.
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, open, items.length]);

  if (!open) return null;

  const clampedActive = Math.min(activeIndex, Math.max(items.length - 1, 0));
  const activeItem = items[clampedActive];

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      activeItem?.run();
    } else if (e.altKey && (e.key === 'p' || e.key === 'P')) {
      // Pin/unpin the highlighted row in place — the keyboard-only path that
      // needs no glyph at all (#2390, design §4.6).
      //
      // The design draws this accelerator as a bare `P`. It cannot be bare here:
      // focus lives in the search input by construction, so an unmodified letter
      // has to type. `Alt`/`⌥` is the one modifier that is neither browser-
      // reserved (⌘P / Ctrl+P is Print) nor already bound in this dialog.
      const target = activeItem?.pinTarget;
      if (!target) return;
      e.preventDefault();
      // Deliberately does NOT close the palette: pinning several projects in one
      // visit is the whole point of a keyboard path.
      togglePin.mutate({
        kind: target.kind,
        id: target.id,
        name: target.name,
        next: !target.pinned,
      });
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 pt-[12vh]">
      {/* Backdrop — click to close (mirrors the shell drawer pattern). */}
      <div
        className="absolute inset-0 bg-neutral-overlay"
        aria-hidden="true"
        onClick={() => setOpen(false)}
      />
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        className="relative w-full max-w-[560px] overflow-hidden rounded-card border border-neutral-border bg-neutral-surface shadow-pop focus:outline-none motion-safe:animate-cmdk-in"
      >
        {logTimeTarget ? (
          <LogTimeForm
            target={logTimeTarget}
            onBack={() => setLogTimeTarget(null)}
            onDone={() => setOpen(false)}
          />
        ) : quickLog ? (
          <div className="max-h-[70vh] overflow-y-auto p-4">
            <QuickLogTime inline onDone={() => setOpen(false)} />
          </div>
        ) : (
          <>
            {/* Search field — owns all keyboard interaction (focus lives here). */}
            <div className="flex items-center gap-2 border-b border-neutral-border px-3">
              <SearchIcon className="h-4 w-4 shrink-0 text-neutral-text-secondary" />
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-expanded="true"
                aria-controls="cmdk-listbox"
                aria-activedescendant={activeItem ? `cmdk-opt-${activeItem.id}` : undefined}
                aria-autocomplete="list"
                placeholder="Search tasks, people, epics, projects, settings…"
                value={query}
                onKeyDown={onKeyDown}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                className="w-full bg-transparent min-h-[44px] py-3 text-base md:text-sm text-neutral-text-primary placeholder:text-neutral-text-secondary focus:outline-none"
              />
              <kbd className="tppm-mono shrink-0 rounded-chip border border-neutral-border px-1.5 py-0.5 text-xs text-neutral-text-secondary">
                Esc
              </kbd>
            </div>

            {/* Off-project hint — teaches the current-project capability without nagging.
            Only shown cold (no query) when there is no project in context. */}
            {!currentProjectId && !query.trim() && (
              <p className="border-b border-neutral-border px-4 py-1.5 text-xs text-neutral-text-secondary">
                Type to find tasks, people, epics, projects and settings. Open a project for its
                sprint and labels.
              </p>
            )}

            {/* Project/program sections are indexed only from inside one, so say so
            instead of quietly offering another scope's section, or nothing (#2322). */}
            {unlisted.length > 0 && (
              <p
                role="note"
                className="border-b border-neutral-border px-4 py-1.5 text-xs text-neutral-text-secondary"
              >
                {unlisted.length === 2
                  ? 'Project and program settings aren’t listed here. Open the project or program, then search again.'
                  : `${unlisted[0] === 'project' ? 'Project' : 'Program'} settings aren’t listed here. Open a ${unlisted[0]}, then search again.`}
              </p>
            )}

            {/* Offline: the palette still searches what TanStack Query has cached; server-side
            people/omni search needs the network, so say what the results cover (#1592). */}
            {!online && (
              <p
                role="note"
                className="border-b border-neutral-border px-4 py-1.5 text-xs text-neutral-text-secondary"
              >
                Offline — searching projects and tasks already loaded on this device.
              </p>
            )}

            {/* Debounced result-count announcer (#2203) — persistent polite region. */}
            <div role="status" aria-live="polite" className="sr-only">
              {resultsAnnouncement}
            </div>

            {/* Results */}
            <div
              ref={listRef}
              id="cmdk-listbox"
              role="listbox"
              aria-label="Results"
              className="max-h-[50vh] overflow-y-auto py-1"
            >
              <PaletteResultsBody
                items={items}
                query={query}
                fallback={fallback}
                lookingUp={lookingUp}
                activeItem={activeItem}
                onHover={(item) => setActiveIndex(items.indexOf(item))}
                truncatedGroups={truncatedGroups}
                sprintTaskTotal={sprintTaskTotal}
              />
            </div>

            {/* Footer hint — the action verb adapts so a task open is announced as
            "open in drawer" (it does not navigate away) before the user commits. */}
            <div className="hidden items-center gap-3 border-t border-neutral-border px-3 py-2 text-xs md:flex text-neutral-text-secondary">
              <span>
                <kbd className="tppm-mono">↑↓</kbd> navigate
              </span>
              <span>
                <kbd className="tppm-mono">↵</kbd>{' '}
                {activeItem?.group === 'task' || activeItem?.group === 'sprintTask'
                  ? 'open in drawer'
                  : 'open'}
              </span>
              {/* Only advertised while the highlighted row can actually be pinned —
              a hint for a key that does nothing here is worse than no hint. */}
              {activeItem?.pinTarget && (
                <span>
                  <kbd className="tppm-mono">{altKeyLabel()}P</kbd>{' '}
                  {activeItem.pinTarget.pinned ? 'unpin' : 'pin'}
                </span>
              )}
              <span className="ml-auto tppm-mono">{modifierKeyLabel()}K</span>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
