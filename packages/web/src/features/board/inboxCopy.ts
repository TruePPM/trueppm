/**
 * The words the Board uses for its holding list (BACKLOG status).
 *
 * A waterfall project has no inbox, ideas or product backlog, so its Board says
 * "not started" instead. One table, so no surface can keep its own wording.
 * Context rather than props: the words reach cards, lanes and dialogs that have
 * no other reason to know the methodology.
 */
import { createContext, useContext } from 'react';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export interface InboxCopy {
  waterfall: boolean;
  /** The list's own name, as a destination or heading. */
  listName: string;
  eyebrow: string;
  countSentence: (n: number) => string;
  countNoun: (n: number) => string;
  /** "4 ideas" / "4 tasks". */
  countShort: (n: number) => string;
  stripLabel: (n: number) => string;
  expandLabel: (n: number) => string;
  collapseLabel: string;
  captureLabel: string;
  capturePlaceholder: string;
  searchLabel: string;
  searchPlaceholder: string;
  filterLabel: string;
  clearSearchLabel: string;
  cardsLabel: string;
  cardKind: string;
  emptyWithCapture: string;
  empty: string;
  noMatches: (query: string) => string;
  drawerHeading: string;
  drawerHint: string;
  stalledLabel: (n: number) => string;
  addTo: string;
  inSentence: string;
  cannotMoveBack: (name: string) => string;
  moved: (name: string) => string;
  demoteTitle: string;
  demoteConfirm: string;
  toolbarCount: (n: number) => string;
  layoutLabel: string;
  densityHeading: string;
  densityLabel: string;
  phoneHidden: (n: number) => string;
  queueHeading: string;
  queueEmpty: string;
  /** The v2 Board's side pane. */
  paneToggle: string;
  paneNoMatch: string;
  newCardLabel: string;
  /** What the holding-list count counts, in one sentence. */
  countFilter: string;
  /** What the Queue's "ready to pull" count counts; on waterfall "Not started" already names the holding list. */
  nextUpFilter: string;
}

const DEFAULT: InboxCopy = {
  waterfall: false,
  listName: 'Backlog',
  eyebrow: 'Inbox · backlog',
  countSentence: (n) => `${count(n, 'idea', 'ideas')} in the inbox`,
  countNoun: (n) => (n === 1 ? 'idea' : 'ideas'),
  countShort: (n) => count(n, 'idea', 'ideas'),
  stripLabel: (n) => `Inbox · ${n}`,
  expandLabel: (n) => `Expand inbox rail, ${count(n, 'idea', 'ideas')}`,
  collapseLabel: 'Collapse backlog rail',
  captureLabel: 'Capture a backlog idea',
  capturePlaceholder: 'Capture an idea…',
  searchLabel: 'Search backlog',
  searchPlaceholder: 'Search ideas…',
  filterLabel: 'Filter backlog ideas',
  clearSearchLabel: 'Clear backlog search',
  cardsLabel: 'Backlog cards',
  cardKind: 'backlog idea',
  emptyWithCapture: 'No backlog yet — capture an idea above, or drag a card here to defer it.',
  empty: 'No backlog yet — drag a card here to defer it.',
  noMatches: (query) => `No ideas match “${query}”.`,
  drawerHeading: 'Inbox',
  drawerHint: 'Drag a card down to defer it back to backlog',
  stalledLabel: (n) => `${n} stalled ${n === 1 ? 'idea' : 'ideas'}`,
  addTo: 'Add to backlog',
  inSentence: 'the backlog',
  cannotMoveBack: (name) => `${name} cannot move to backlog — work has already started.`,
  moved: (name) => `${name} moved to Backlog`,
  demoteTitle: 'Move back to backlog?',
  demoteConfirm: 'Move to backlog',
  toolbarCount: (n) => `${n} in inbox`,
  layoutLabel: 'Backlog layout',
  densityHeading: 'Backlog cards',
  densityLabel: 'Backlog card density',
  phoneHidden: (n) =>
    `Inbox hidden on phone (${count(n, 'idea', 'ideas')}) — switch to Queue to see ${n === 1 ? 'it' : 'them'}.`,
  queueHeading: 'Inbox · needs decision',
  queueEmpty: 'Nothing in the inbox.',
  paneToggle: 'Backlog pane',
  paneNoMatch: 'No backlog cards match the filter.',
  newCardLabel: 'New backlog card name',
  countFilter:
    'Tasks in Backlog status, including any already in a sprint. Summary tasks are not counted.',
  nextUpFilter:
    'Tasks in Not started status (the To Do column by default). Summary tasks are not counted.',
};

const WATERFALL: InboxCopy = {
  waterfall: true,
  listName: 'Not started',
  eyebrow: 'Not started',
  countSentence: (n) => `${count(n, 'task', 'tasks')} not started`,
  countNoun: (n) => (n === 1 ? 'task' : 'tasks'),
  countShort: (n) => count(n, 'task', 'tasks'),
  stripLabel: (n) => `Not started · ${n}`,
  expandLabel: (n) => `Expand rail, ${count(n, 'task', 'tasks')} not started`,
  collapseLabel: 'Collapse not started rail',
  captureLabel: 'Add a task that is not started',
  capturePlaceholder: 'Add a task…',
  searchLabel: 'Search not started tasks',
  searchPlaceholder: 'Search tasks…',
  filterLabel: 'Filter not started tasks',
  clearSearchLabel: 'Clear search',
  cardsLabel: 'Not started cards',
  cardKind: 'not started',
  emptyWithCapture: 'Nothing waiting — add a task above, or drag a card here.',
  empty: 'Nothing waiting — drag a card here.',
  noMatches: (query) => `No tasks match “${query}”.`,
  drawerHeading: 'Not started',
  drawerHint: 'Drag a card down to move it back to not started',
  stalledLabel: (n) => `${n} stalled ${n === 1 ? 'task' : 'tasks'}`,
  addTo: 'Add to not started',
  inSentence: 'Not started',
  cannotMoveBack: (name) => `${name} cannot move back to not started — work has already started.`,
  moved: (name) => `${name} moved to Not started`,
  demoteTitle: 'Move back to not started?',
  demoteConfirm: 'Move to not started',
  toolbarCount: (n) => `${n} not started`,
  layoutLabel: 'Rail layout',
  densityHeading: 'Not started cards',
  densityLabel: 'Not started card density',
  phoneHidden: (n) =>
    `${count(n, 'task', 'tasks')} not started, hidden on phone — switch to Queue to see ${n === 1 ? 'it' : 'them'}.`,
  queueHeading: 'Not started · needs decision',
  queueEmpty: 'Nothing waiting to start.',
  paneToggle: 'Not started pane',
  paneNoMatch: 'No not started cards match the filter.',
  newCardLabel: 'New not started card name',
  countFilter: 'Tasks not yet moved into a board column. Summary tasks are not counted.',
  nextUpFilter: 'Tasks in the To do column, ready to start. Summary tasks are not counted.',
};

/** The copy for a project's effective methodology; everything but waterfall keeps the inbox. */
export function inboxCopyFor(methodology: string | undefined): InboxCopy {
  return methodology === 'WATERFALL' ? WATERFALL : DEFAULT;
}

export const InboxCopyContext = createContext<InboxCopy>(DEFAULT);

export function useInboxCopy(): InboxCopy {
  return useContext(InboxCopyContext);
}
