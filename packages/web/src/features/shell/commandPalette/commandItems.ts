/**
 * Command-palette item model + the pure fuzzy filter (v2 design system).
 *
 * Kept free of React/router so the matching logic is unit-testable in isolation.
 * The live items (which close over `navigate` and the data hooks) are assembled
 * in `useCommandItems`.
 */
import type { ResourceKind } from '@/api/types';

/**
 * Result sections (ADR-0138, issue 647; `sprint` added issue 1594; `person` added
 * ADR-0401/#1940; `sprintTask` + `recent` added ADR-0508/#1557; `epic` + `story`
 * added ADR-0508 D4/#2103; `label` added #2334; `pinned` added #2390). `sprint`
 * leads as the first-class
 * "jump to current sprint" action; `sprintTask` (active-sprint tasks), `task` (all
 * other tasks), `label` (the project's label catalog) and `current` are Tier-2
 * (current project only); `person`, `epic`, and `story`
 * are global, query-gated cross-program searches; `pinned` (the caller's own pins)
 * and `recent` are the cold-only strips, pinned first — deliberate choice, since a
 * pin is a standing intent and a recent visit is only an accident of history;
 * `settings` (added ADR-0606/#2319) is the
 * query-only group of individual settings sections; the rest are Tier-1 (all
 * reachable projects) or global.
 */
export type CommandGroup =
  // `reference` (#3888): a key or `PLAT-T-10` reference the server resolved.
  | 'reference'
  // `best` (#4504): exact/prefix Project/Program/View matches hoisted above tasks.
  // `projectView`: no-match fallback listing views other projects have.
  | 'best'
  | 'projectView'
  | 'sprint'
  | 'sprintTask'
  | 'task'
  | 'label'
  | 'current'
  | 'person'
  | 'epic'
  | 'story'
  // Global omni-search tiers (ADR-0662). `omniTask` is deliberately distinct from
  // `task`, whose "Tasks" header means "in this project" — one header cannot carry
  // two scopes.
  | 'milestone'
  | 'omniTask'
  | 'pinned'
  | 'recent'
  // Cold-only recently visited settings sections (#2325).
  | 'recentSettings'
  | 'jump'
  | 'settings'
  // Individual controls inside a settings section (#2324), query-only.
  | 'settingField'
  | 'backlog'
  | 'board'
  | 'action';

/** A row that points at something pinnable, so the palette's pin accelerator can
 *  toggle it in place without the user leaving the keyboard (#2390). */
export interface PinTarget {
  kind: 'project' | 'program';
  id: string;
  name: string;
  pinned: boolean;
}

export interface CommandItem {
  /** Stable id for React keys and active-item tracking. */
  id: string;
  /** Visible label. */
  label: string;
  group: CommandGroup;
  /** Short type tag shown as a calm mono chip ("View" / "Project" / "Task" / "Sprint" …). */
  tag: string;
  /** Muted context shown between the label and the chip (e.g. a task's "1.4.2 · In progress"). */
  detail?: string;
  /** Set when `detail` names the entity in context: it is shown but not matched,
   *  or typing that name would list every row under it. */
  detailNotSearched?: boolean;
  /** A status word shown as its own chip beside the tag (e.g. "Read-only"). */
  badge?: string;
  /** Extra text folded into the match (e.g. a project's program name, a task's short id). */
  keywords?: string;
  /** Set on server search rows when the server has matches beyond the page it sent. */
  moreOnServer?: boolean;
  /** Marks an edition-gated destination so the UI can badge it. */
  gated?: boolean;
  /** Hex color for a leading swatch (label rows, #2334). The name is always the
   *  primary text, so the swatch is decoration — color never carries meaning alone. */
  swatch?: string;
  /** Set on a resource row that is not a person: the row leads with its kind tile. */
  resourceKind?: ResourceKind;
  /** Present on rows naming a pinnable project or program (#2390). Drives the
   *  in-place pin accelerator; absent rows simply ignore it. */
  pinTarget?: PinTarget;
  /** Invoked when the item is chosen. */
  run: () => void;
}

/**
 * Case-insensitive substring match over label + tag + detail + keywords (detail
 * is skipped on `detailNotSearched` rows). Empty query returns everything (so the palette shows the full list on open). Order is
 * preserved from the input — callers pre-order by relevance/section.
 */
export function filterCommandItems(items: CommandItem[], query: string): CommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => {
    const detail = item.detailNotSearched ? '' : (item.detail ?? '');
    return `${item.label} ${item.tag} ${detail} ${item.keywords ?? ''}`.toLowerCase().includes(q);
  });
}
