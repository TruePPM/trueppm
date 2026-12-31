import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { PageFrame } from '@/components/page2/PageFrame';
import { PageTitle } from '@/components/page2/PageTitle';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { QueryErrorState } from '@/components/QueryErrorState';
import { Button } from '@/components/Button';
import { useBoardConfig } from '@/hooks/useBoardConfig';
import { useUpdateTaskStatus } from '@/hooks/useBoardTasks';
import { useProject } from '@/hooks/useProject';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { FilterBar } from '@/components/filters/shared/FilterBar';
import { boardFilters } from '@/components/filters/shared/sharedFilters';
import { useViewFilters } from '@/components/filters/shared/useViewFilters';
import { useMyTasksFilter } from '@/hooks/useMyTasksFilter';
import { useMineSeed } from './useMineSeed';
import { UNASSIGNED } from '../boardFacets';
import { isTypingInInput } from '@/hooks/useGlobalShortcut';
import { isModalOpen } from '@/lib/dialogKeys';
import { ClosedSprintBanner } from '../ClosedSprintBanner';
import { WipLimitConfirmDialog } from '../WipLimitConfirmDialog';
import { wipBreachInfo, type WipBreach } from '../wipBreach';
import { sprintAssignTarget } from '../sprintAssign';
import { useBoardSprintScope } from '../boardView/useBoardSprintScope';
import { ROLE_ADMIN, ROLE_SCHEDULER } from '@/lib/roles';
import { BoardDropNotice } from '../BoardDropNotice';
import { useBoardOffline } from '../offline/useBoardOffline';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useBoardToolbarPrefs } from '@/hooks/useBoardToolbarPrefs';
import { BoardSettingsPanel } from '../BoardSettingsPanel';
import { buildLaneIndex, collectLaneHeads, ROOT_LANE_ID } from '../laneAssignment';
import { BacklogCapture } from './BacklogCapture';
import { BacklogScheduleDialog, type ScheduleRequest } from './BacklogScheduleDialog';
import { expandColumnTracks, parseTrackKey, type BoardTrack } from '../statusLanes';
import { AddCardForm, type NewCard } from './AddCardForm';
import { AddedOutsideNotice, type AddedOutside } from './AddedOutsideNotice';
import { BoardCardContextProvider } from './BoardCardContextProvider';
import { sortCards, type BoardSort } from './boardSort';
import { BoardLocalFilterRows, dropLocalKeys, useBoardLocalFilters } from './boardLocalFilters';
import { toast } from '@/components/Toast/toast';
import { fmtUtcLong } from '@/lib/formatUtcDate';
import { BoardPrintLayout } from '../export/BoardPrintLayout';
import { buildBoardPrintData } from '../export/boardPrintData';
import {
  exportBoardPdf,
  boardPdfFileName,
  type BoardExportDestination,
} from '../export/exportBoardPdf';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useProjectId } from '@/hooks/useProjectId';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { useUrlSelectedId } from '@/hooks/useUrlSelectedId';
import { useScrollLinkedCardIntoView } from '../useScrollLinkedCardIntoView';
import { TaskDetailDrawer } from '@/features/schedule/TaskDetailDrawer';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useCreateTask } from '@/hooks/useTaskMutations';
import { useDeleteSession } from '@/features/taskDelete/deleteSession';
import { useDeleteUndoKey, useTaskDelete } from '@/features/taskDelete/useTaskDelete';
import { useMinWidth } from '@/features/shell2/useMinWidth';
import type { Task, TaskStatus } from '@/types';
import { boardCanCompose, boardReadOnly, useBoardIdentity } from '../boardView/useBoardIdentity';
import { useDemoMode } from '@/hooks/useDemoMode';
import { Board2Card } from './Board2Card';
import {
  BacklogToggle,
  BoardPhoneSheet,
  BoardViewItems,
  DensityItems,
  GroupItems,
  MenuCloseContext,
  type BoardViewOptions,
} from './BoardControls';
import { BoardLaneHeadRow, BoardPhoneLanes } from './BoardLaneHeads';
import { boardLanes, laneHeads } from './boardLanes';
import { BoardSprintLine } from './BoardSprintLine';
import { useBoardPrefs } from './useBoardPrefs';
import {
  GROUP_LABEL,
  STATUS_COLUMN_GLYPH,
  boardGroup,
  columnHeads,
  groupIntoEpicLanes,
  groupIntoLanes,
  groupIntoPersonLanes,
  isDoneCollapsed,
  splitDone,
  summarizeLane,
  type ColumnHead,
} from './board2Model';
import { inboxCopyFor } from '../inboxCopy';
import { Tooltip } from '@/components/Tooltip';

const WIP_DEFINITION =
  'Work-in-progress limit: the most cards this column should hold at once. It is advisory; a card can still be dropped over it.';

const fmtDay = (iso: string | null) => (iso ? fmtUtcShort(iso) : null);

const TOOL = `inline-flex h-9 shrink-0 items-center whitespace-nowrap gap-1.5 rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 aria-pressed:bg-p1-brand-tint max-md:h-11 [@media(pointer:coarse)]:h-11 ${FOCUS_RING}`;

/** A toolbar popover: closes on Escape (focus returns to the trigger) and on an outside press. */
function Popover({
  label,
  ariaLabel,
  children,
  align = 'left',
}: {
  label: ReactNode;
  ariaLabel: string;
  /** A function gets `close`, for an item that is a choice and should dismiss the menu. */
  children: ReactNode | ((close: () => void) => ReactNode);
  align?: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  const root = useRef<HTMLDivElement>(null);
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({ open, width: 224, estimatedHeight: 140, align, onDismiss: () => setOpen(false) });
  return (
    // The key handler only routes keys that bubble up from the menu's own buttons
    // (React bubbles through the portal, so the panel's keys reach it too).
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      ref={root}
      className="relative"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          e.preventDefault();
          setOpen(false);
          triggerRef.current?.focus();
        }
        if (e.key === 'Tab' && open) {
          // Tab leaves the menu; it carries on from the button, not from the page's end.
          setOpen(false);
          triggerRef.current?.focus();
        }
        if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          const items = [
            ...(popoverRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []),
          ];
          const i = items.indexOf(document.activeElement as HTMLElement);
          const next = e.key === 'ArrowDown' ? i + 1 : i - 1;
          items[(next + items.length) % items.length]?.focus();
          e.preventDefault();
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={TOOL}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((o) => !o)}
      >
        {label}
      </button>
      {open &&
        popoverStyle &&
        createPortal(
          <div
            ref={popoverRef}
            role="menu"
            aria-label={ariaLabel}
            style={popoverStyle}
            className="z-30 overflow-y-auto rounded-md border font-display border-p1-hairline bg-p1-surface-1 p-1 shadow-pop"
          >
            <MenuCloseContext value={close}>
              {typeof children === 'function' ? children(close) : children}
            </MenuCloseContext>
          </div>,
          document.body,
        )}
    </div>
  );
}

function MenuCheck({
  checked,
  onChange,
  children,
}: {
  checked: boolean | 'mixed';
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={onChange}
      className={`flex h-11 w-full items-center gap-2 rounded px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 md:h-9 ${FOCUS_RING}`}
    >
      <span aria-hidden="true" className="w-4">
        {checked === 'mixed' ? '−' : checked ? '✓' : ''}
      </span>
      {children}
    </button>
  );
}

function ColumnHeader({
  head,
  showWip,
  folded = false,
  span = 1,
  tiered = false,
}: {
  head: ColumnHead;
  showWip: boolean;
  /** Tracks the column covers: more than one when it is split into named lanes. */
  span?: number;
  /** A lane tier sits beneath, so on touch the row takes the full height of its target. */
  tiered?: boolean;
  /** A folded Done has room for its word only; its cells carry the counts. */
  folded?: boolean;
}) {
  const over = head.wip === 'over';
  return (
    <div
      data-testid={`board2-colhead-${head.status}`}
      data-wip={head.wip}
      style={span > 1 ? { gridColumn: `span ${span}` } : undefined}
      className={`flex h-[22px] min-w-0 items-center gap-1.5 px-1 text-xs font-medium text-p1-text-2 ${
        tiered ? '[@media(pointer:coarse)]:h-11' : ''
      }`}
    >
      <span aria-hidden="true">{STATUS_COLUMN_GLYPH[head.status]}</span>
      <span className="truncate text-p1-text-1">{head.label}</span>
      <span role="img" aria-label={`${head.count} cards`} className={folded ? 'sr-only' : ''}>
        {head.count}
      </span>
      {showWip && head.wipLimit != null && (
        <span
          className={
            over ? 'font-semibold text-p1-risk-text' : head.wip === 'at' ? 'text-p1-risk-text' : ''
          }
        >
          <DefinitionTip
            term={`${over ? '▲ ' : ''}WIP ${head.count}/${head.wipLimit}${over ? ' over limit' : ''}`}
            definition={WIP_DEFINITION}
          />
        </span>
      )}
    </div>
  );
}

/**
 * The shell v2 Board page (behind `shell_v2`): one toolbar row, phase lanes and equal
 * status columns above the fold. It reads and writes through the SAME
 * hooks as the v1 board (`useScheduleTasks`, `useUpdateTaskStatus`), so a card move
 * keeps the optimistic update, the rollback, the offline outbox and the server's
 * `broadcast_board_event` fan-out. Nothing about the server changed.
 */
export function Board2Page() {
  const { projectId, projectIdOrNull, currentRole, canConfigureBoard } =
    useBoardIdentity(useProjectId());
  const boardConfig = useBoardConfig(projectIdOrNull);
  const { columns: rawColumns } = boardConfig;
  // Owns the offline wiring: hydrates the durable move queue, seeds a cold offline open
  // from the last snapshot and flushes queued moves on reconnect. Without it the banner's
  // "moves you make now are queued and sync when you reconnect" would be a promise only
  // the v1 board kept.
  useBoardOffline(projectIdOrNull);
  const { tasks, isLoading, error, dataUpdatedAt } = useScheduleTasks();
  const [selectedTaskId, setSelectedTaskId] = useUrlSelectedId('task');
  useScrollLinkedCardIntoView();
  // What a move did that the card alone cannot say (web rule 183): the read-only demo kept
  // the card but saved nothing (ADR-1198), or an active sprint took it as pending scope.
  const [dropNotice, setDropNotice] = useState<{ key: number; text: string } | null>(null);
  const showDropNotice = useCallback((text: string) => {
    // A fresh key, so the same sentence twice shows twice.
    setDropNotice({ key: Date.now(), text });
  }, []);
  const updateStatus = useUpdateTaskStatus({ onDemoRefusal: showDropNotice });
  const createTask = useCreateTask(projectIdOrNull);
  const online = useOnlineStatus();
  const { formatInstantTime } = useUserDateFormat();
  const isDesktop = useMinWidth(768);
  const [searchParams, setSearchParams] = usePageSearchParams();
  // The "My tasks" preference of the older board, same storage key.
  const mine = useMyTasksFilter(projectIdOrNull ?? undefined);
  const { setEnabled: setMine } = mine;
  const dropMine = useCallback(() => setMine(false), [setMine]);
  const local = useBoardLocalFilters(projectIdOrNull, searchParams, setSearchParams, dropMine);
  const { matches: matchesLocal } = local;
  // Sprint scope is the v1 hook: `?sprint=`, the smart default and the closed-sprint write
  // lock all come from it so the two boards never disagree. Here the default stays out of
  // the URL, because `sprint` in the URL is carried to the Grid and Schedule as a filter.
  const {
    sprints,
    sprintsAsOf,
    selectedSprintId,
    selectedSprint,
    setSelectedSprintId,
    sprintClosed,
    sprintStateUnknown,
  } = useBoardSprintScope(projectId, searchParams, setSearchParams, { defaultInUrl: false });
  const readOnly = boardReadOnly(currentRole, sprintClosed, sprintStateUnknown);
  // Create is withheld in the read-only demo; drag is not, as on the v1 board.
  const { isDemoReadOnly } = useDemoMode();
  const itl = useIterationLabel(projectIdOrNull);
  const canImport = currentRole !== null && currentRole >= ROLE_ADMIN;

  // A move into a column at its WIP limit waits behind the v1 confirm dialog.
  const [wipPending, setWipPending] = useState<{
    breach: WipBreach;
    taskName: string;
    perform: () => void;
  } | null>(null);

  const { prefs, setPrefs } = useBoardPrefs(projectIdOrNull ?? undefined);
  const density = prefs.density ?? 'comfortable';
  const [exportRequested, setExportRequested] = useState(false);
  const [exportDestination, setExportDestination] = useState<BoardExportDestination>('download');
  const printRef = useRef<HTMLDivElement>(null);
  const [showWip, setShowWip] = useState(true);
  const [showFields, setShowFields] = useState(true);
  // Per visit, as on the v1 board: a sort or an index is a question asked of the board now.
  const [sort, setSort] = useState<BoardSort>('priority');
  const [showSpi, setShowSpi] = useState(false);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const { showCustomFieldsOnCards, setShowCustomFieldsOnCards } = useBoardToolbarPrefs();
  const [doneChoice, setDoneChoice] = useState<boolean | null>(null);
  const [phoneMenuOpen, setPhoneMenuOpen] = useState(false);
  const collapsedLanes: ReadonlySet<string> = new Set(prefs.collapsed_lanes);
  const [doneOpen, setDoneOpen] = useState<ReadonlySet<string>>(new Set());
  const [phoneStatus, setPhoneStatus] = useState<TaskStatus | null>(null);
  const [phoneLane, setPhoneLane] = useState('all');
  const [adding, setAdding] = useState<null | 'NOT_STARTED' | 'BACKLOG'>(null);
  // The lane whose + opened the form; null when a page-level control did.
  const [addLane, setAddLane] = useState<string | null>(null);
  // What a failed add had typed, as the props of the form that reopens with it.
  const [unsaved, setUnsaved] = useState<{
    initialPhaseId: string | null;
    initialName: string;
    takeFocus: boolean;
  } | null>(null);
  // A card added while a sprint is selected is created outside it, so the view hides it.
  const [addedOutside, setAddedOutside] = useState<AddedOutside | null>(null);
  // A failed add answers late, so it reads what is on screen then.
  const latestAdd = useRef({ adding, projectId });
  latestAdd.current = { adding, projectId };
  // The control that opened the add form, which the closing form hands focus back to.
  const addOpener = useRef<Element | null>(null);
  const [scheduling, setScheduling] = useState<ScheduleRequest | null>(null);
  const [held, setHeld] = useState<{ id: string; target: number } | null>(null);
  const [announce, setAnnounce] = useState('');
  const dragged = useRef<Task | null>(null);
  const board = useRef<HTMLDivElement>(null);

  // The copy the board falls back to when the network is gone. Stamped on every
  // successful read, so "showing your 09:12 copy" names when it was last true.
  // Prefer the query's own fetch time so a cached copy reads its true age.
  const lastGood = useRef<Date | null>(null);
  if (tasks && !error) lastGood.current = new Date();
  const copyTime = dataUpdatedAt ? new Date(dataUpdatedAt) : lastGood.current;

  const columns = useMemo(
    () => rawColumns.filter((c) => c.visible && c.status !== 'BACKLOG'),
    [rawColumns],
  );
  // Named lanes subdivide a status column. With none, a track is a status column.
  const doneCollapsed = isDoneCollapsed(doneChoice, expandColumnTracks(columns).length);
  const split = useMemo(() => boardLanes(columns, doneCollapsed), [columns, doneCollapsed]);
  const toggleDone = () => setDoneChoice(!doneCollapsed);
  // Sprint view (#429): a committed card outside the selected sprint is hidden; backlog
  // cards and summary tasks stay so the lanes and the backlog pane still render.
  const all = useMemo(
    () =>
      (tasks ?? []).filter(
        (t) =>
          !selectedSprintId ||
          t.status === 'BACKLOG' ||
          t.isSummary ||
          t.sprintId === selectedSprintId,
      ),
    [tasks, selectedSprintId],
  );
  const group = boardGroup(prefs.group, all);
  const lanesOn = group !== 'none';
  // Read from the unscoped set: an epic need not be in the selected sprint.
  const epicNames = useMemo(
    () => new Map((tasks ?? []).filter((t) => t.taskType === 'epic').map((t) => [t.id, t.name])),
    [tasks],
  );
  const isCard = useMemo(() => {
    const ids = new Set(groupIntoLanes(all, undefined).flatMap((l) => l.tasks.map((t) => t.id)));
    // Grouped by epic, an epic heads its lane and is not counted as a card.
    return (t: Task) => ids.has(t.id) && (group !== 'epic' || t.taskType !== 'epic');
  }, [all, group]);
  const backlog = useMemo(
    () => all.filter((t) => isCard(t) && t.status === 'BACKLOG'),
    [all, isCard],
  );
  const committed = useMemo(
    () => all.filter((t) => isCard(t) && t.status !== 'BACKLOG'),
    [all, isCard],
  );
  // Closed until the person opens it, and never drawn empty: it is opened by a choice.
  const backlogOpen = prefs.backlog_open === true && backlog.length > 0;
  // The shared filter. The server names the matching ids; counts are over the cards this
  // board has on screen, so the backlog pane counts only while it is open.
  const backlogShown = backlogOpen && isDesktop;
  const drawn = useMemo(() => {
    const now = new Date();
    const cards = committed.filter((t) => matchesLocal(t, now));
    return backlogShown ? [...cards, ...backlog] : cards;
  }, [backlogShown, committed, backlog, matchesLocal]);
  const view = useViewFilters({
    projectId: projectIdOrNull,
    capability: boardFilters(selectedSprintId !== null),
    rows: tasks,
    drawn,
    onMineChange: setMine,
  });
  const seedingMine = useMineSeed({
    projectId: projectIdOrNull,
    mine,
    searchParams,
    setSearchParams,
    status: view.status,
    online,
    unassignedOnly: local.facets.assignees.includes(UNASSIGNED),
  });
  const { ids: matchIds, setPanelOpen } = view;
  const activeFilters = view.entries.length + local.count;
  const clearFilters = () => {
    view.clearAll({ count: local.count, clearParams: dropLocalKeys, restore: local.reset() });
  };
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || isTypingInInput(e.target)) return;
      if (isModalOpen()) return;
      e.preventDefault();
      setPanelOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPanelOpen]);
  const shownBacklog = useMemo(
    () => sortCards(matchIds ? backlog.filter((t) => matchIds.has(t.id)) : backlog, sort),
    [backlog, matchIds, sort],
  );
  const heads = useMemo(
    () =>
      columnHeads(
        columns,
        all.filter((t) => t.status !== 'BACKLOG' && (group !== 'epic' || t.taskType !== 'epic')),
      ),
    [columns, all, group],
  );
  const unsortedLanes = useMemo(() => {
    const now = new Date();
    const shown = new Set(
      committed
        .filter((t) => (matchIds === null || matchIds.has(t.id)) && matchesLocal(t, now))
        .map((t) => t.id),
    );
    if (group === 'person') {
      return groupIntoPersonLanes(
        all.filter((t) => t.status !== 'BACKLOG'),
        (t) => shown.has(t.id),
      );
    }
    if (group === 'epic') {
      return groupIntoEpicLanes(
        all.filter((t) => t.status !== 'BACKLOG'),
        epicNames,
        (t) => shown.has(t.id),
      );
    }
    const loose = group === 'phase' ? 'No phase' : undefined;
    return groupIntoLanes(all, loose, group === 'phase', (t) => shown.has(t.id));
  }, [all, committed, matchIds, matchesLocal, group, epicNames]);
  const lanes = useMemo(
    () => unsortedLanes.map((l) => ({ ...l, tasks: sortCards(l.tasks, sort) })),
    [unsortedLanes, sort],
  );

  const laneHeadings = useMemo(() => laneHeads(split, committed), [split, committed]);

  const targets: string[] = useMemo(
    () => [
      // Always a target, pane open or not: its toggle stays on screen and shows the count.
      ...(isDesktop ? ['BACKLOG'] : []),
      ...split.tracks.map((t) => t.key),
    ],
    [isDesktop, split],
  );

  // Export PDF reuses the v1 print surface (ADR-0159): it mounts off-screen only while
  // an export runs, from the same filtered lanes the board shows, so the PDF honors
  // the active filter and lane grouping with no second derivation.
  const { data: projectDetail } = useProject(projectIdOrNull);
  const copy = inboxCopyFor(projectDetail?.effective_methodology ?? projectDetail?.methodology);
  const labelOf = (s: TaskStatus) =>
    s === 'BACKLOG' ? copy.listName : (columns.find((c) => c.status === s)?.label ?? s);
  const placeOf = (key: string) => split.labelOf(key) ?? labelOf(parseTrackKey(key).status);
  const { user: currentUser } = useCurrentUser();
  // The PDF carries only the filtered cards, so its footer has to say what narrowed them.
  const facetSummary = [
    ...view.entries.filter((e) => e.inactiveReason === null).map((e) => e.label),
    ...local.summary,
  ];
  const printData = useMemo(
    () =>
      exportRequested
        ? buildBoardPrintData({
            projectName: projectDetail?.name ?? 'Board',
            sprintName: null,
            columns: columns.map((c) => ({ status: c.status, label: c.label })),
            lanes,
            userName: currentUser?.display_name ?? null,
            // A failed refresh leaves the last good copy on screen; the file says so.
            generatedAtLabel: `${fmtUtcLong(new Date().toISOString())}${
              error ? ' from an earlier copy (the board could not be refreshed)' : ''
            }`,
            filters: {
              myTasks: false,
              atRisk: false,
              techDebt: false,
              showCost: false,
              searchQuery: '',
              savedViewName: null,
              facetSummary,
            },
          })
        : null,
    // `facetSummary` is rebuilt each render; the export reads it once, when requested.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [exportRequested, projectDetail?.name, columns, lanes, currentUser?.display_name],
  );
  useEffect(() => {
    if (!exportRequested) return;
    const node = printRef.current;
    let canceled = false;
    void (async () => {
      try {
        if (node) {
          await exportBoardPdf(node, {
            fileName: boardPdfFileName(projectDetail?.name ?? 'board', new Date().toISOString()),
            destination: exportDestination,
          });
          if (exportDestination === 'print' && !canceled) toast.success('Print dialog opened');
        }
      } catch {
        if (!canceled) {
          toast.error(
            exportDestination === 'print'
              ? "Couldn't prepare the board for printing — try again."
              : "Couldn't generate the PDF — try again.",
          );
        }
      } finally {
        if (!canceled) setExportRequested(false);
      }
    })();
    return () => {
      canceled = true;
    };
    // The export runs once per request; the data it reads is already committed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exportRequested]);

  // What takes focus when a card leaves its list: its neighbor, else any other card, else
  // the capture field of an emptied backlog.
  const neighborOf = (task: Task) => {
    const cards = [...(board.current?.querySelectorAll<HTMLElement>('[data-board2-card]') ?? [])];
    const i = cards.findIndex((c) => c.dataset['board2Card'] === task.id);
    const col = cards[i]?.dataset['col'];
    const next = [cards[i + 1], cards[i - 1]].find((c) => c?.dataset['col'] === col);
    return (
      next ??
      cards.find((_, n) => n !== i) ??
      board.current?.querySelector<HTMLElement>('[data-board2-capture]')
    );
  };
  const move = useCallback(
    // `into` is "File under…": the container picked, and its id when that moves the card.
    (task: Task, key: string, into?: { name: string; parentId?: string }) => {
      const { status } = parseTrackKey(key);
      const boardLane = split.laneValue(key);
      if (readOnly || split.trackOf(task) === key) return;
      // Under a PLANNED/ACTIVE sprint view a card pulled in is assigned to that sprint,
      // exactly as on the v1 board (#429); a closed sprint assigns nothing.
      const assignSprintId = sprintAssignTarget(selectedSprint, task);
      const perform = () => {
        // Filed from the backlog, the card and its ··· leave the list (rule 368).
        if (into) neighborOf(task)?.focus();
        updateStatus.mutate({
          projectId,
          taskId: task.id,
          status,
          ...(into?.parentId === undefined ? {} : { parentId: into.parentId }),
          ...(assignSprintId ? { sprintId: assignSprintId } : {}),
          ...(boardLane === undefined ? {} : { boardLane }),
        });
        // Only an active sprint holds a new card for review; a planned one just takes it.
        if (assignSprintId && selectedSprint?.state === 'ACTIVE') {
          showDropNotice(
            `Added to ${itl.lower} ${selectedSprint.name} as pending scope — awaiting acceptance.`,
          );
        }
        setAnnounce(
          into
            ? `${task.name} filed under ${into.name} and moved to ${placeOf(key)}`
            : `Moved ${task.name} to ${placeOf(key)}`,
        );
      };
      // The WIP limit is advisory but the move is deliberate: confirm, cancel-first.
      const counts: Record<string, number> = {};
      for (const h of heads) counts[h.status] = h.count;
      // Another lane of the same column adds nothing to it, so there is nothing to confirm.
      const breach = task.status === status ? null : wipBreachInfo(columns, counts, status);
      if (breach) {
        setWipPending({ breach, taskName: task.name, perform });
        return;
      }
      perform();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [readOnly, updateStatus, columns, split, heads, projectId, selectedSprint],
  );

  const { deleteTasks, undo: undoDelete } = useTaskDelete(projectIdOrNull ?? null);
  useDeleteUndoKey(projectIdOrNull ?? null, undoDelete);
  const deleteCard = (task: Task) => {
    // The card goes at once, so focus moves to a neighbor before it does (rule 368).
    neighborOf(task)?.focus();
    deleteTasks([task]);
  };
  const cardDelete = (task: Task) =>
    task.canDelete === true && !readOnly ? deleteCard : undefined;

  const onCardKey = (e: KeyboardEvent<HTMLButtonElement>, task: Task) => {
    if (held?.id === task.id) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const next = Math.max(
          0,
          Math.min(targets.length - 1, held.target + (e.key === 'ArrowRight' ? 1 : -1)),
        );
        setHeld({ id: task.id, target: next });
        setAnnounce(`Over ${placeOf(targets[next])}`);
      } else if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        const dest = targets[held.target];
        setHeld(null);
        if (dest) move(task, dest);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setHeld(null);
        setAnnounce('Move canceled');
      }
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      cardDelete(task)?.(task);
      return;
    }
    if (e.key === ' ') {
      e.preventDefault();
      if (readOnly) return;
      setHeld({ id: task.id, target: Math.max(0, targets.indexOf(split.trackOf(task))) });
      setAnnounce(
        `Picked up ${task.name}. Arrow keys choose a column, Space drops, Escape cancels.`,
      );
      return;
    }
    const cards = [...(board.current?.querySelectorAll<HTMLElement>('[data-board2-card]') ?? [])];
    const cur = cards.find((c) => c.dataset['board2Card'] === task.id);
    if (!cur) return;
    const col = Number(cur.dataset['col']);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const sameCol = cards.filter((c) => c.dataset['col'] === String(col));
      const i = sameCol.indexOf(cur);
      sameCol[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 1 : -1;
      for (let c = col + step; c >= 0 && c < split.tracks.length; c += step) {
        const inCol = cards.filter((x) => x.dataset['col'] === String(c));
        const target = inCol.find((x) => x.dataset['lane'] === cur.dataset['lane']) ?? inCol[0];
        if (target) {
          target.focus();
          break;
        }
      }
    }
  };

  // Every phase, not only those with a lane: an empty phase draws none.
  const phases = useMemo(
    () => collectLaneHeads(tasks ?? []).map(({ id, name }) => ({ id, name })),
    [tasks],
  );
  // "File under…" offers every phase and the project itself. A backlog card is re-parented
  // only out of its own lane, as on the v1 board, so a nested container keeps it.
  const fileUnderTargets = () => [
    ...phases,
    { id: ROOT_LANE_ID, name: projectDetail?.name ?? 'Project' },
  ];
  const fileUnder = (task: Task, targetId: string) => {
    const lane = buildLaneIndex(tasks ?? []).get(task.id)?.laneId ?? ROOT_LANE_ID;
    const todo = split.tracks.find((t) => t.status === 'NOT_STARTED')?.key ?? 'NOT_STARTED';
    move(task, todo, {
      name: fileUnderTargets().find((p) => p.id === targetId)?.name ?? 'the project',
      ...(targetId === lane ? {} : { parentId: targetId }),
    });
  };
  const backlogActions = (task: Task) => {
    const may = !readOnly && task.canEdit !== false;
    return {
      fileUnderTargets: fileUnderTargets(),
      onFileUnder: may ? fileUnder : undefined,
      onSchedule: may
        ? (t: Task, trigger: HTMLElement) =>
            setScheduling({ task: t, trigger, next: neighborOf(t) })
        : undefined,
    };
  };
  const captureBacklog = (name: string, restore: () => void) => {
    // `mutateAsync`: the pane can close before the create answers (rule 469).
    createTask.mutateAsync({ name, duration: 0, status: 'BACKLOG', parent_id: null }).then(
      () => setAnnounce(`${name} added to ${copy.listName}`),
      () => {
        toast.error(`Couldn't add "${name}" — try again.`);
        restore();
      },
    );
  };

  const startAdd = (status: 'NOT_STARTED' | 'BACKLOG', laneId: string | null = null) => {
    addOpener.current = document.activeElement;
    setAdding(status);
    setAddLane(laneId);
    setUnsaved(null);
    // A phone shows one status at a time: show the one the card will land in.
    if (!isDesktop) setPhoneStatus(status);
  };
  const submitNew = ({ name, phaseId }: NewCard) => {
    if (!adding) return;
    const status = adding;
    const into = phases.find((p) => p.id === phaseId)?.name ?? labelOf(status);
    // Named outright, so reordering the lanes later does not move the card.
    const firstLane = split.tracks.find((t) => t.status === status)?.laneKey;
    // The add names no sprint, and a sprint view hides committed cards outside its sprint.
    const hiddenBy = status === 'BACKLOG' ? null : selectedSprintId;
    // `mutateAsync`, not `mutate` callbacks: a second add would drop the first one's outcome.
    createTask
      .mutateAsync({
        name,
        duration: 1,
        status,
        ...(phaseId ? { parent_id: phaseId } : {}),
        ...(firstLane ? { board_lane: firstLane } : {}),
      })
      .then(
        (created) => {
          const outside = `, outside ${selectedSprint?.name ?? `the selected ${itl.lower}`}`;
          setAnnounce(`${name} added to ${into}${hiddenBy ? outside : ''}`);
          if (hiddenBy) setAddedOutside({ id: created.id, name, sprintId: hiddenBy });
        },
        () => {
          toast.error(`Couldn't add "${name}" — try again.`);
          // Give the typed card back, unless another is being typed or the project changed.
          const latest = latestAdd.current;
          if (latest.adding !== null || latest.projectId !== projectId) return;
          // Take focus only if it has not moved on since the form closed.
          const at = document.activeElement;
          const takeFocus = at === null || at === document.body || at === addOpener.current;
          setUnsaved({ initialPhaseId: phaseId, initialName: name, takeFocus });
          setAddLane(addLane);
          setAdding(status);
        },
      );
    setAdding(null);
    setUnsaved(null);
  };
  // The notice says the view does not show the card: withdraw it once that stops being true,
  // because the card came into the sprint after all, or was deleted after the list held it.
  const addedSeen = useRef<string | null>(null);
  useEffect(() => {
    if (!addedOutside || addedOutside.sprintId !== selectedSprintId) return;
    const listed = (tasks ?? []).some((t) => t.id === addedOutside.id);
    if (listed) addedSeen.current = addedOutside.id;
    const shown = committed.some((t) => t.id === addedOutside.id);
    if (shown || (!listed && addedSeen.current === addedOutside.id)) setAddedOutside(null);
  }, [addedOutside, selectedSprintId, tasks, committed]);
  const showAddedCard = (id: string) => {
    setSelectedSprintId(null);
    setAddedOutside(null);
    // The button leaves with the notice, so land on the card it was about.
    setTimeout(() =>
      board.current?.querySelector<HTMLElement>(`[data-board2-card="${id}"]`)?.focus(),
    );
  };

  const viewOptions: BoardViewOptions = {
    sort,
    onSort: setSort,
    showSpi,
    onShowSpi: () => setShowSpi((v) => !v),
    onOpenColumns: () => {
      // Saving writes every column, so the panel must never open on the stand-in defaults.
      if (boardConfig.isLoading) {
        toast.info("Still loading this board's columns — try again in a moment.");
        return;
      }
      if (boardConfig.loadFailed) {
        boardConfig.retry();
        toast.error("Couldn't load this board's columns — try again.");
        return;
      }
      setColumnsOpen(true);
    },
  };

  const toggleSet = (set: ReadonlySet<string>, id: string) => {
    const n = new Set(set);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  };

  const canCompose = boardCanCompose(readOnly, isDemoReadOnly);
  const setGroup = (g: typeof group) => setPrefs({ group: g });
  const toggleLane = (id: string) =>
    setPrefs({ collapsed_lanes: [...toggleSet(collapsedLanes, id)].slice(-200) });
  // Folds or unfolds the lanes on screen; the other grouping's lanes keep their state.
  const allCollapsed = lanes.length > 0 && lanes.every((l) => collapsedLanes.has(l.id));
  const toggleAllLanes = () => {
    const ids = new Set(lanes.map((l) => l.id));
    const others = [...collapsedLanes].filter((id) => !ids.has(id));
    setPrefs({ collapsed_lanes: (allCollapsed ? others : [...others, ...ids]).slice(-200) });
  };
  const collapseLabel = lanesOn
    ? `${allCollapsed ? 'Expand' : 'Collapse'} all ${group === 'phase' ? 'phases' : 'lanes'}`
    : undefined;
  const collapseKey = useRef<(() => void) | null>(null);
  useEffect(() => {
    collapseKey.current = lanesOn && lanes.length > 0 ? toggleAllLanes : null;
  });
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      // By position: Shift changes the character, and keyboards disagree on which.
      if (e.code !== 'BracketLeft' || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingInInput(e.target) || isModalOpen() || !collapseKey.current) return;
      e.preventDefault();
      collapseKey.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const importTo =
    canImport && !isDemoReadOnly ? `/projects/${projectId}/schedule?import=csv` : undefined;

  const toolbar = (
    <div
      // One row on a desktop. On a phone the filter shares it until it has chips to show.
      className={`flex w-full flex-wrap items-center gap-2 max-md:gap-1.5 md:flex-nowrap ${
        activeFilters === 0
          ? '[&>[data-testid=filter-bar]]:min-w-0 max-md:[&>[data-testid=filter-bar]]:basis-auto'
          : ''
      }`}
      role="toolbar"
      aria-label="Board controls"
    >
      <BoardSprintLine
        projectId={projectId}
        sprints={sprints}
        selectedSprintId={selectedSprintId}
        selectedSprint={selectedSprint}
        onSelectSprint={setSelectedSprintId}
        asOf={sprintsAsOf}
        waterfall={projectDetail?.effective_methodology === 'WATERFALL'}
        canManage={currentRole !== null && currentRole >= ROLE_SCHEDULER}
        phone={!isDesktop}
        tight={activeFilters > 0}
      />
      <FilterBar
        view={view}
        viewOnly={<BoardLocalFilterRows local={local} />}
        viewOnlyCount={local.count}
      />
      {isDesktop && (
        <Popover
          ariaLabel={`Group · ${GROUP_LABEL[group]}`}
          label={
            <>
              Group<span className="hidden 2xl:inline"> · {GROUP_LABEL[group]}</span>
              <span aria-hidden="true">▾</span>
            </>
          }
        >
          {(close) => (
            <GroupItems
              value={group}
              onPick={(g) => {
                setGroup(g);
                close();
              }}
            />
          )}
        </Popover>
      )}
      {isDesktop && (
        <Popover
          ariaLabel="Density"
          label={
            <>
              Density <span aria-hidden="true">▾</span>
            </>
          }
        >
          {(close) => (
            <DensityItems
              value={density}
              onPick={(d) => {
                setPrefs({ density: d });
                close();
              }}
            />
          )}
        </Popover>
      )}
      {!isDesktop && (
        <button
          type="button"
          className={`${TOOL} min-w-11 justify-center`}
          aria-haspopup="dialog"
          aria-expanded={phoneMenuOpen}
          aria-label="Board options"
          onClick={() => setPhoneMenuOpen(true)}
        >
          <span aria-hidden="true">⋯</span>
        </button>
      )}
      {isDesktop && (
        <Popover
          align="right"
          ariaLabel="More board options: card fields, WIP limits, sort, collapse, export"
          label={<span aria-hidden="true">⋯</span>}
        >
          <MenuCheck checked={showFields} onChange={() => setShowFields((v) => !v)}>
            Card fields
          </MenuCheck>
          <MenuCheck checked={showWip} onChange={() => setShowWip((v) => !v)}>
            WIP limits
          </MenuCheck>
          <BoardViewItems {...viewOptions} />
          <MenuCheck checked={doneCollapsed} onChange={toggleDone}>
            Collapse Done
          </MenuCheck>
          {collapseLabel && (
            <button
              type="button"
              role="menuitem"
              aria-keyshortcuts="Shift+["
              onClick={toggleAllLanes}
              className={`flex h-11 w-full items-center gap-2 rounded px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 md:h-9 ${FOCUS_RING}`}
            >
              <span aria-hidden="true" className="w-4" />
              {collapseLabel}
              <kbd aria-hidden="true" className="ml-auto text-xs text-p1-text-2">
                ⇧[
              </kbd>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            disabled={exportRequested}
            onClick={() => {
              setExportDestination('download');
              setExportRequested(true);
            }}
            // not a placeholder (rule 122 scope): disabled while the export is pending
            className={`flex h-11 w-full items-center gap-2 rounded px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 disabled:opacity-60 md:h-9 ${FOCUS_RING}`}
          >
            <span aria-hidden="true" className="w-4" />
            {exportRequested ? 'Generating PDF…' : 'Export PDF'}
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={exportRequested}
            onClick={() => {
              setExportDestination('print');
              setExportRequested(true);
            }}
            // not a placeholder (rule 122 scope): disabled while the export is pending
            className={`flex h-11 w-full items-center gap-2 rounded px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 disabled:opacity-60 md:h-9 ${FOCUS_RING}`}
          >
            <span aria-hidden="true" className="w-4" />
            Print board
          </button>
          {projectIdOrNull && (
            <button
              type="button"
              role="menuitem"
              onClick={() => useDeleteSession.getState().openTrash(projectIdOrNull)}
              className={`flex h-11 w-full items-center gap-2 rounded px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 md:h-9 ${FOCUS_RING}`}
            >
              <span aria-hidden="true" className="w-4" />
              Recently deleted…
            </button>
          )}
        </Popover>
      )}
      {isDesktop && (
        <BacklogToggle
          copy={copy}
          className={TOOL}
          count={backlog.length}
          open={backlogOpen}
          onToggle={() => setPrefs({ backlog_open: !backlogOpen })}
          onDropCard={
            readOnly ? undefined : () => dragged.current && move(dragged.current, 'BACKLOG')
          }
          onAdd={canCompose ? () => startAdd('BACKLOG') : undefined}
          importTo={importTo}
        />
      )}
      {isDesktop && canCompose && (
        <Button
          size="sm"
          className={`${PAGE_BUTTON} shrink-0`}
          aria-label="Add card"
          title="Add card"
          onClick={() => startAdd('NOT_STARTED')}
        >
          <span aria-hidden="true" className="text-lg leading-none">
            +
          </span>
        </Button>
      )}
      {!isDesktop && (
        <BoardPhoneSheet
          copy={copy}
          open={phoneMenuOpen}
          onClose={() => setPhoneMenuOpen(false)}
          backlogCount={backlog.length}
          onBacklog={() => setPhoneStatus('BACKLOG')}
          group={group}
          onGroup={setGroup}
          density={density}
          onDensity={(d) => setPrefs({ density: d })}
          doneCollapsed={doneCollapsed}
          onDoneCollapsed={toggleDone}
          showFields={showFields}
          onShowFields={() => setShowFields((v) => !v)}
          view={viewOptions}
          collapseLabel={collapseLabel}
          onCollapseAll={toggleAllLanes}
          onAdd={canCompose ? () => startAdd('NOT_STARTED') : undefined}
          onOpenTrash={
            projectIdOrNull
              ? () => useDeleteSession.getState().openTrash(projectIdOrNull)
              : undefined
          }
        />
      )}
    </div>
  );

  const stale = error && tasks ? true : !online;
  const staleBanner = stale && tasks && (
    <div
      role="status"
      className="rounded-md border border-p1-hairline bg-p1-surface-2 px-3 py-2 text-sm text-p1-text-1"
    >
      Board is showing your {formatInstantTime(copyTime?.toISOString())} copy. Moves you make now
      are queued and sync when you reconnect.
    </div>
  );

  const header = <PageTitle visuallyHidden>Board</PageTitle>;
  const gridStyle = { gridTemplateColumns: split.template };

  // A filter that arrived with the page has no answer yet; cards drawn now would be a guess.
  if ((isLoading && !tasks) || (tasks && !error && (view.status === 'first-load' || seedingMine))) {
    return (
      <PageFrame width="bleed" header={header} toolbar={toolbar} titleHidden>
        <div
          data-testid="board2-skeleton"
          aria-busy="true"
          className="grid gap-2 py-1.5"
          style={gridStyle}
        >
          {heads.map((h) => (
            <div
              key={h.status}
              className="flex flex-col gap-2"
              style={{ gridColumn: `span ${split.span(h.status)}` }}
            >
              <ColumnHeader head={h} showWip={false} />
              <div className="h-16 animate-pulse rounded-md bg-p1-surface-2" />
              <div className="h-16 animate-pulse rounded-md bg-p1-surface-2" />
            </div>
          ))}
        </div>
      </PageFrame>
    );
  }

  if (error && !tasks) {
    return (
      <PageFrame width="bleed" header={header} titleHidden>
        <QueryErrorState
          variant="page"
          message="The board could not be loaded."
          stillWorks="Your other pages and any queued changes are unaffected."
          supportCode="BOARD-LOAD"
          error={error}
          onRetry={() => window.location.reload()}
        />
      </PageFrame>
    );
  }

  const renderCell = (
    lane: { id: string; name: string; tasks: Task[] },
    track: BoardTrack,
    ci: number,
  ) => {
    const cards = lane.tasks.filter((t) => split.trackOf(t) === track.key);
    const isDone = track.status === 'COMPLETE';
    const key = `${lane.id}:${track.key}`;
    const { shown, hidden } =
      isDone && !doneCollapsed ? splitDone(cards, doneOpen.has(key)) : { shown: cards, hidden: 0 };
    const hideAll = isDone && doneCollapsed;
    return (
      <ul
        key={track.key}
        aria-label={`${placeOf(track.key)} in ${lane.name}`}
        className="flex min-h-10 min-w-0 flex-col gap-2 rounded-md bg-p1-surface-2/40 p-1.5"
        onDragOver={(e) => !readOnly && e.preventDefault()}
        onDrop={() => dragged.current && move(dragged.current, track.key)}
        data-testid={`board2-cell-${track.key}`}
      >
        {hideAll
          ? cards.length > 0 && (
              <li className="list-none">
                <button
                  type="button"
                  aria-expanded={false}
                  aria-label={`${cards.length} done (collapsed)`}
                  onClick={() => setDoneChoice(false)}
                  className={`min-h-9 w-full rounded-md text-xs text-p1-text-2 underline hover:text-p1-text-1 [@media(pointer:coarse)]:min-h-11 ${FOCUS_RING}`}
                >
                  {cards.length} done
                </button>
              </li>
            )
          : shown.map((t) => (
              <Board2Card
                key={t.id}
                task={t}
                col={ci}
                laneId={lane.id}
                held={held?.id === t.id}
                draggable={!readOnly}
                showFields={showFields}
                compact={density === 'compact'}
                onKeyDown={onCardKey}
                onDragStart={(task) => (dragged.current = task)}
                onOpen={(task) => setSelectedTaskId(task.id)}
                onDelete={cardDelete(t)}
              />
            ))}
        {hidden > 0 && (
          <li className="list-none">
            <button
              type="button"
              onClick={() => setDoneOpen((s) => toggleSet(s, key))}
              className={`h-9 w-full rounded-md text-xs text-p1-text-2 underline hover:text-p1-text-1 max-md:h-11 ${FOCUS_RING}`}
            >
              {hidden} more done
            </button>
          </li>
        )}
      </ul>
    );
  };

  // In the lane whose + opened it, so the card is named where it will land. A filter can
  // take that lane away, and then the form moves up rather than vanishing half typed.
  const formLane = lanes.some((l) => l.id === addLane) ? addLane : null;
  const phonePhase = !isDesktop && phases.some((p) => p.id === phoneLane) ? phoneLane : null;
  const addForm = adding && (
    <AddCardForm
      key={`${adding}:${addLane}`}
      nameLabel={adding === 'BACKLOG' ? copy.newCardLabel : 'New card name'}
      submitLabel={adding === 'BACKLOG' ? copy.addTo : 'Add'}
      phases={adding === 'BACKLOG' ? [] : phases}
      initialPhaseId={addLane ?? phonePhase}
      {...unsaved}
      onSubmit={submitNew}
      onCancel={() => {
        setAdding(null);
        setUnsaved(null);
      }}
    />
  );

  // Under the column headers, never above them: chrome over the board is three rows at
  // most, and these are states of the cards below rather than controls.
  const notices = (
    <>
      {staleBanner}
      {sprintClosed && projectIdOrNull && <ClosedSprintBanner projectId={projectIdOrNull} />}
      <AddedOutsideNotice
        added={addedOutside}
        selectedSprintId={selectedSprintId}
        sprint={selectedSprint}
        iteration={itl.lower}
        onShowAll={showAddedCard}
        onDismiss={() => {
          // Rule 368: the button leaves with the notice, so focus goes back to what added.
          (addOpener.current as HTMLElement | null)?.focus();
          setAddedOutside(null);
        }}
      />
      {formLane === null && addForm}
    </>
  );

  const clearFiltersLink = (
    <button
      type="button"
      onClick={clearFilters}
      className={`h-9 rounded-md text-p1-text-1 underline max-md:h-11 ${FOCUS_RING}`}
    >
      Clear {activeFilters} {activeFilters === 1 ? 'filter' : 'filters'}
    </button>
  );
  // Blames the filter or the sprint scope only when there are cards it is hiding
  // (rule 495): `committed` is the scoped set, so "outside the sprint" reads all tasks.
  // Keyed on the id, which is what the cards are scoped by: the sprint itself is unresolved
  // while its list loads, after that read fails, and for a sprint since deleted.
  const sprintHidesCards =
    selectedSprintId !== null &&
    groupIntoLanes(tasks ?? [], undefined, false)
      .flatMap((l) => l.tasks)
      .some((t) => t.status !== 'BACKLOG' && (group !== 'epic' || t.taskType !== 'epic'));
  const nothingShown = lanes.length === 0 && (
    <p className="m-0 py-6 text-sm text-p1-text-2">
      {committed.length > 0 ? (
        <>
          0 of {committed.length} cards match {facetSummary.join(' · ')} · {clearFiltersLink}
        </>
      ) : (
        <>
          {sprintHidesCards ? (
            <>
              {selectedSprint
                ? `This ${itl.lower} (${selectedSprint.name})`
                : `The selected ${itl.lower}`}{' '}
              has no cards yet ·{' '}
              <button
                type="button"
                onClick={() => setSelectedSprintId(null)}
                className={`h-9 rounded-md text-p1-text-1 underline max-md:h-11 ${FOCUS_RING}`}
              >
                Show all tasks
              </button>
            </>
          ) : backlog.length > 0 ? (
            `Nothing committed yet: ${backlog.length} in ${copy.listName}`
          ) : (
            'No tasks yet'
          )}
          {canCompose && (
            <>
              {' · '}
              <button
                type="button"
                onClick={() => startAdd('NOT_STARTED')}
                className={`h-9 rounded-md text-p1-text-1 underline max-md:h-11 ${FOCUS_RING}`}
              >
                + Add task
              </button>
            </>
          )}
        </>
      )}
    </p>
  );

  const desktopBoard = (
    <div className="flex min-w-0 gap-3">
      <div
        className="min-w-0 flex-1"
        role="group"
        aria-label="Board"
        // A split board scrolls sideways rather than crushing its lanes below the floor.
        style={{ minWidth: split.minWidth }}
      >
        <div
          role="group"
          aria-label="Columns"
          className="sticky top-0 z-10 grid gap-x-2 gap-y-1 bg-p1-surface-1 py-1.5"
          style={gridStyle}
        >
          {heads.map((h) => (
            <ColumnHeader
              key={h.status}
              head={h}
              folded={h.status === 'COMPLETE' && doneCollapsed}
              showWip={showWip}
              span={split.span(h.status)}
              tiered={laneHeadings.length > 0}
            />
          ))}
          <BoardLaneHeadRow tracks={split.tracks} heads={laneHeadings} showWip={showWip} />
        </div>
        <div className="flex flex-col gap-2 pb-1.5 empty:hidden">{notices}</div>
        {nothingShown}
        {lanes.map((lane) => {
          const s = summarizeLane(lane.tasks);
          const collapsed = collapsedLanes.has(lane.id);
          const span = [fmtDay(s.start), fmtDay(s.finish)].filter(Boolean).join(' – ');
          return (
            <section
              key={lane.id}
              aria-label={`${lane.name} lane`}
              data-testid="board2-lane"
              className="mb-2"
            >
              {lanesOn && (
                <div className="flex items-center rounded-md bg-p1-surface-2">
                  <h2 className="m-0 min-w-0 flex-1">
                    <button
                      type="button"
                      aria-expanded={!collapsed}
                      onClick={() => toggleLane(lane.id)}
                      className={`flex h-11 w-full items-center gap-3 rounded-md px-3 text-left text-sm font-semibold text-p1-text-1 ${FOCUS_RING}`}
                    >
                      <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                      <span className="truncate">{lane.name}</span>
                      {span && <span className="font-normal text-p1-text-2">{span}</span>}
                      <span className="font-normal text-p1-text-2">
                        {s.count} {s.count === 1 ? 'card' : 'cards'}
                      </span>
                      {s.critical > 0 && (
                        <span className="font-medium text-p1-critical">
                          ▲ {s.critical} critical
                        </span>
                      )}
                    </button>
                  </h2>
                  {canCompose && phases.some((p) => p.id === lane.id) && (
                    <Tooltip content={`Add a card to ${lane.name}`} describe={false}>
                      <button
                        type="button"
                        aria-label={`Add a card to ${lane.name}`}
                        onClick={() => {
                          if (collapsed) toggleLane(lane.id);
                          startAdd('NOT_STARTED', lane.id);
                        }}
                        className={`h-11 w-11 shrink-0 rounded-md text-lg leading-none text-p1-text-2 hover:bg-p1-surface-3 hover:text-p1-text-1 ${FOCUS_RING}`}
                      >
                        <span aria-hidden="true">+</span>
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}
              {formLane === lane.id && <div className="mt-1.5">{addForm}</div>}
              {!collapsed && (
                <div className="mt-1.5 grid gap-2" style={gridStyle}>
                  {split.tracks.map((track, ci) => renderCell(lane, track, ci))}
                </div>
              )}
            </section>
          );
        })}
      </div>
      {backlogOpen && (
        <aside
          aria-label={copy.listName}
          data-testid="board2-backlog"
          className="w-[248px] shrink-0 rounded-md border border-p1-hairline p-2"
          onDragOver={(e) => !readOnly && e.preventDefault()}
          onDrop={() => dragged.current && move(dragged.current, 'BACKLOG')}
        >
          <h2 className="m-0 mb-1 text-xs font-semibold text-p1-text-2">{copy.eyebrow}</h2>
          <p className="m-0 mb-2 text-xs text-p1-text-2">
            <Tooltip content={copy.countFilter}>
              <span>{copy.countSentence(shownBacklog.length)}</span>
            </Tooltip>
          </p>
          <BacklogCapture
            enabled={canCompose}
            className="mb-2"
            copy={copy}
            pending={createTask.isPending}
            onCapture={captureBacklog}
          />
          {shownBacklog.length === 0 ? (
            <p className="m-0 text-sm text-p1-text-2">{copy.paneNoMatch}</p>
          ) : (
            <ul className="m-0 flex flex-col gap-2 p-0">
              {shownBacklog.map((t) => (
                <Board2Card
                  key={t.id}
                  task={t}
                  col={-1}
                  laneId="backlog"
                  held={held?.id === t.id}
                  draggable={!readOnly}
                  showFields={showFields}
                  compact={density === 'compact'}
                  onKeyDown={onCardKey}
                  onDragStart={(task) => (dragged.current = task)}
                  onOpen={(task) => setSelectedTaskId(task.id)}
                  onDelete={cardDelete(t)}
                  backlogActions={backlogActions(t)}
                />
              ))}
            </ul>
          )}
        </aside>
      )}
    </div>
  );

  const phoneActive = phoneStatus ?? columns[0]?.status ?? 'NOT_STARTED';
  const phoneHead = heads.find((h) => h.status === phoneActive);
  // A filter can remove the picked lane; fall back to all rather than show a blank board.
  const shownLane = lanes.some((l) => l.id === phoneLane) ? phoneLane : 'all';
  const phoneLanes = lanes.filter((l) => shownLane === 'all' || l.id === shownLane);
  const onBacklog = phoneActive === 'BACKLOG';
  const phoneCards = onBacklog
    ? shownBacklog
    : phoneLanes.flatMap((l) => l.tasks.filter((t) => t.status === phoneActive));
  const phoneCard = (t: Task) => (
    <Board2Card
      key={t.id}
      task={t}
      col={columns.findIndex((c) => c.status === phoneActive)}
      laneId="phone"
      held={held?.id === t.id}
      draggable={false}
      showFields={showFields}
      compact={density === 'compact'}
      onKeyDown={onCardKey}
      onDragStart={() => undefined}
      onOpen={(task) => setSelectedTaskId(task.id)}
      moveTargets={
        readOnly
          ? undefined
          : split.tracks
              .filter((x) => x.key !== split.trackOf(t))
              .map((x) => ({ key: x.key, label: placeOf(x.key) }))
      }
      laneLabel={
        laneHeadings.some((l) => l.key === split.trackOf(t)) ? placeOf(split.trackOf(t)) : undefined
      }
      onMoveTo={readOnly ? undefined : move}
      onDelete={cardDelete(t)}
      backlogActions={t.status === 'BACKLOG' ? backlogActions(t) : undefined}
    />
  );
  const phoneBoard = (
    <div className="flex flex-col gap-2">
      {lanesOn && (
        <select
          aria-label="Lane"
          value={shownLane}
          onChange={(e) => setPhoneLane(e.target.value)}
          className={`h-11 rounded-md border border-p1-hairline bg-p1-surface-1 px-2 text-sm text-p1-text-1 ${FOCUS_RING}`}
        >
          <option value="all">All lanes</option>
          {lanes.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
      )}
      <div
        role="tablist"
        aria-label="Status"
        className="grid gap-1"
        style={{ gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(0, 1fr))` }}
      >
        {heads.map((h) => (
          <button
            key={h.status}
            role="tab"
            type="button"
            aria-selected={h.status === phoneActive}
            onClick={() => setPhoneStatus(h.status)}
            className={`h-11 min-w-0 truncate rounded-full border border-p1-hairline px-2 text-xs text-p1-text-1 aria-selected:bg-p1-brand-tint ${FOCUS_RING}`}
          >
            <span aria-hidden="true">{STATUS_COLUMN_GLYPH[h.status]} </span>
            {h.label} {h.count}
          </button>
        ))}
      </div>
      {notices}
      <div role="tabpanel" aria-label={labelOf(phoneActive)} className="flex flex-col gap-2">
        {onBacklog && (
          <>
            <p className="m-0 text-xs text-p1-text-2">
              {STATUS_COLUMN_GLYPH.BACKLOG} {copy.listName} · {shownBacklog.length}
            </p>
            <BacklogCapture
              enabled={canCompose}
              copy={copy}
              pending={createTask.isPending}
              onCapture={captureBacklog}
            />
          </>
        )}
        {phoneHead && (
          <p className="m-0 text-xs text-p1-text-2">
            {phoneHead.count} {phoneHead.count === 1 ? 'card' : 'cards'}
            {phoneHead.wipLimit != null && ` · WIP ${phoneHead.count}/${phoneHead.wipLimit}`}
            {` · ▲ ${phoneCards.filter((t) => t.isCritical).length} critical`}
          </p>
        )}
        <BoardPhoneLanes
          heads={laneHeadings.filter((l) => l.status === phoneActive)}
          showWip={showWip}
        />
        {!onBacklog && nothingShown}
        {onBacklog || !lanesOn ? (
          <ul className="m-0 flex flex-col gap-2 p-0">
            {phoneActive === 'COMPLETE' && doneCollapsed ? null : phoneCards.map(phoneCard)}
          </ul>
        ) : (
          phoneLanes.map((lane) => {
            const cards = lane.tasks.filter((t) => t.status === phoneActive);
            if (cards.length === 0) return null;
            const collapsed = collapsedLanes.has(lane.id);
            return (
              <section key={lane.id} aria-label={`${lane.name} lane`}>
                <h2 className="m-0">
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    onClick={() => toggleLane(lane.id)}
                    className={`flex h-11 w-full items-center gap-3 rounded-md bg-p1-surface-2 px-3 text-left text-sm font-semibold text-p1-text-1 ${FOCUS_RING}`}
                  >
                    <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                    <span className="truncate">{lane.name}</span>
                    <span className="font-normal text-p1-text-2">{cards.length}</span>
                  </button>
                </h2>
                {!collapsed && !(phoneActive === 'COMPLETE' && doneCollapsed) && (
                  <ul className="m-0 mt-2 flex flex-col gap-2 p-0">{cards.map(phoneCard)}</ul>
                )}
              </section>
            );
          })
        )}
        {phoneActive === 'COMPLETE' && doneCollapsed && phoneCards.length > 0 && (
          <button
            type="button"
            onClick={() => setDoneChoice(false)}
            className={`h-11 w-full rounded-md text-xs text-p1-text-2 underline ${FOCUS_RING}`}
          >
            {phoneCards.length} done (collapsed)
          </button>
        )}
      </div>
    </div>
  );

  return (
    <PageFrame width="bleed" header={header} toolbar={toolbar} titleHidden>
      <div ref={board} data-testid="board2">
        <BoardCardContextProvider
          projectId={projectId}
          tasks={committed}
          columns={rawColumns}
          epicNames={epicNames}
          epicLanes={group === 'epic'}
          showSpi={showSpi}
          showCustomFields={showCustomFieldsOnCards}
        >
          {isDesktop ? desktopBoard : phoneBoard}
        </BoardCardContextProvider>
        <div role="status" aria-live="polite" className="sr-only">
          {announce}
        </div>
        {exportRequested && printData && (
          <div aria-hidden="true" className="pointer-events-none absolute -left-[99999px] top-0">
            <BoardPrintLayout ref={printRef} data={printData} />
          </div>
        )}
      </div>
      {/* Fixed, so the notice is on screen however far the board has scrolled. */}
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 h-0 max-md:bottom-16">
        <BoardDropNotice notice={dropNotice} />
      </div>
      {wipPending && (
        <WipLimitConfirmDialog
          taskName={wipPending.taskName}
          columnLabel={wipPending.breach.label}
          count={wipPending.breach.count}
          limit={wipPending.breach.limit}
          onCancel={() => setWipPending(null)}
          onConfirm={() => {
            const { perform } = wipPending;
            setWipPending(null);
            perform();
          }}
        />
      )}
      <BacklogScheduleDialog
        request={scheduling}
        projectId={projectIdOrNull}
        sprint={selectedSprint}
        onClose={() => setScheduling(null)}
      />
      {columnsOpen && (
        <BoardSettingsPanel
          columns={rawColumns}
          onSave={boardConfig.save}
          onClose={() => setColumnsOpen(false)}
          readOnly={!canConfigureBoard}
          showCustomFieldsOnCards={showCustomFieldsOnCards}
          onToggleCustomFieldsOnCards={setShowCustomFieldsOnCards}
        />
      )}
      {projectIdOrNull && selectedTaskId && (
        <TaskDetailDrawer
          task={all.find((x) => x.id === selectedTaskId) ?? null}
          projectId={projectIdOrNull}
          onClose={() => setSelectedTaskId(null)}
          onSwapCanceled={(keptId) => setSelectedTaskId(keptId)}
        />
      )}
    </PageFrame>
  );
}
