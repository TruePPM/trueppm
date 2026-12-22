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
import { Link, useSearchParams } from 'react-router';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { PageFrame } from '@/components/page2/PageFrame';
import { PageTitle } from '@/components/page2/PageTitle';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { EmptyState } from '@/components/EmptyState';
import { QueryErrorState } from '@/components/QueryErrorState';
import { Button } from '@/components/Button';
import { useBoardConfig } from '@/hooks/useBoardConfig';
import { useUpdateTaskStatus } from '@/hooks/useBoardTasks';
import { useProject } from '@/hooks/useProject';
import { useBoardCardSearch } from '@/hooks/useBoardCardSearch';
import { BoardSearchControl } from '../BoardSearchControl';
import { BoardSprintSwitcher } from '../BoardSprintSwitcher';
import { ClosedSprintBanner } from '../ClosedSprintBanner';
import { WipLimitConfirmDialog } from '../WipLimitConfirmDialog';
import { wipBreachInfo, type WipBreach } from '../wipBreach';
import { sprintAssignTarget } from '../sprintAssign';
import { useBoardSprintScope } from '../boardView/useBoardSprintScope';
import { ROLE_ADMIN } from '@/lib/roles';
import { useBoardOffline } from '../offline/useBoardOffline';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserResourceId } from '@/hooks/useCurrentUserResourceId';
import {
  ALL_DUE_WINDOWS,
  ALL_PRIORITY_BANDS,
  DUE_WINDOW_LABEL,
  EMPTY_FACETS,
  PRIORITY_BAND_LABEL,
  UNASSIGNED,
  activeFacetCount,
  collectAssigneeOptions,
  collectLabelOptions,
  matchesFacets,
  toggleFacetValue,
} from '../boardFacets';
import { useBoardFacets } from '../useBoardFacets';
import { labelDotStyle } from '@/lib/labelColors';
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
import { TaskDetailDrawer } from '@/features/schedule/TaskDetailDrawer';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useCreateTask } from '@/hooks/useTaskMutations';
import { useMinWidth } from '@/features/shell2/useMinWidth';
import type { Task, TaskStatus } from '@/types';
import { boardReadOnly, useBoardIdentity } from '../boardView/useBoardIdentity';
import { Board2Card } from './Board2Card';
import {
  applyFilter,
  columnHeads,
  groupIntoLanes,
  groupIntoPersonLanes,
  splitDone,
  summarizeLane,
  type Board2Filter,
  type ColumnHead,
} from './board2Model';

const WIP_DEFINITION =
  'Work-in-progress limit: the most cards this column should hold at once. It is advisory; a card can still be dropped over it.';

const fmtDay = (iso: string | null) => (iso ? fmtUtcShort(iso) : null);

const TOOL = `inline-flex h-9 items-center gap-1.5 rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 aria-pressed:bg-p1-brand-tint max-md:h-11 [@media(pointer:coarse)]:h-11 ${FOCUS_RING}`;

/** A named section inside a toolbar menu. */
function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="border-t border-p1-hairline pt-1 mt-1">
      <div aria-hidden="true" className="px-3 py-1 text-xs font-semibold text-p1-text-2">
        {label}
      </div>
      {children}
    </div>
  );
}

/** A toolbar popover: closes on Escape (focus returns to the trigger) and on an outside press. */
function Popover({
  label,
  ariaLabel,
  children,
  align = 'left',
}: {
  label: ReactNode;
  ariaLabel: string;
  children: ReactNode;
  align?: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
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
            className="z-30 overflow-y-auto rounded-md border border-p1-hairline bg-p1-surface-1 p-1 shadow-pop"
          >
            {children}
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

function ColumnHeader({ head, showWip }: { head: ColumnHead; showWip: boolean }) {
  const over = head.wip === 'over';
  return (
    <div
      data-testid={`board2-colhead-${head.status}`}
      data-wip={head.wip}
      className="flex min-w-0 items-center gap-2 px-1 text-xs font-medium text-p1-text-2"
    >
      <span className="truncate text-p1-text-1">{head.label}</span>
      <span role="img" aria-label={`${head.count} cards`}>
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
 * The shell v2 Board page (#4797, behind `shell_v2`): phase lanes, six toolbar
 * buttons plus a search box, four equal columns above the fold. It reads and writes through the SAME
 * hooks as the v1 board (`useScheduleTasks`, `useUpdateTaskStatus`), so a card move
 * keeps the optimistic update, the rollback, the offline outbox and the server's
 * `broadcast_board_event` fan-out. Nothing about the server changed.
 */
export function Board2Page() {
  const { projectId, projectIdOrNull, currentRole } = useBoardIdentity(useProjectId());
  const { columns: rawColumns } = useBoardConfig(projectIdOrNull);
  // Owns the offline wiring: hydrates the durable move queue, seeds a cold offline open
  // from the last snapshot and flushes queued moves on reconnect. Without it the banner's
  // "moves you make now are queued and sync when you reconnect" would be a promise only
  // the v1 board kept.
  useBoardOffline(projectIdOrNull);
  const { tasks, isLoading, error, dataUpdatedAt } = useScheduleTasks();
  const [selectedTaskId, setSelectedTaskId] = useUrlSelectedId('task');
  const updateStatus = useUpdateTaskStatus();
  const createTask = useCreateTask(projectIdOrNull);
  const online = useOnlineStatus();
  const { formatInstantTime } = useUserDateFormat();
  const isDesktop = useMinWidth(768);
  const [searchParams, setSearchParams] = useSearchParams();
  // Assignee, Priority, Due and Label are the v1 board's facets, state and URL
  // params included (#5359); only the menu that sets them differs.
  // Must stay above the sprint scope: both seed the URL on mount, functional
  // `setSearchParams` calls do not queue, so the last writer wins. `?sprint=` has to be
  // last; the facets still apply from state.
  const { facetFilters, onFacetsChange } = useBoardFacets(
    projectIdOrNull,
    searchParams,
    setSearchParams,
  );
  // Sprint scope is the v1 hook, unchanged: `?sprint=`, the one-shot smart default,
  // and the closed-sprint write lock all come from it so the two boards never disagree.
  const {
    sprints,
    selectedSprintId,
    selectedSprint,
    setSelectedSprintId,
    sprintClosed,
    sprintStateUnknown,
  } = useBoardSprintScope(projectId, searchParams, setSearchParams);
  const readOnly = boardReadOnly(currentRole, sprintClosed, sprintStateUnknown);
  const canImport = currentRole !== null && currentRole >= ROLE_ADMIN;

  // Card search (#323, ADR-0145): same hook and `?q=` mirror as v1. Matches dim the
  // other cards in place; an empty or match-less query dims nothing.
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState<string>(() => searchParams.get('q') ?? '');
  const onSearchChange = useCallback(
    (q: string) => {
      setSearchQuery(q);
      setSearchParams(
        (prev: URLSearchParams) => {
          if (q.trim()) prev.set('q', q);
          else prev.delete('q');
          return prev;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const {
    matchIds: searchMatchIds,
    matchCount: searchMatchCount,
    isSearching,
  } = useBoardCardSearch(projectIdOrNull, searchQuery);
  const searchDims = searchQuery.trim().length > 0 && searchMatchIds.size > 0;
  const isDimmed = (id: string) => searchDims && !searchMatchIds.has(id);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = document.activeElement;
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement && el.isContentEditable)
      )
        return;
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // A move into a column at its WIP limit waits behind the v1 confirm dialog.
  const [wipPending, setWipPending] = useState<{
    breach: WipBreach;
    taskName: string;
    perform: () => void;
  } | null>(null);

  const [filter, setFilter] = useState<Board2Filter>({ criticalOnly: false, blockedOnly: false });
  const { resourceIds: myResourceIds } = useCurrentUserResourceId(projectIdOrNull ?? undefined);
  const clearFilters = () => {
    setFilter({ criticalOnly: false, blockedOnly: false });
    onFacetsChange(EMPTY_FACETS);
  };
  const [lanesOn, setLanesOn] = useState(true);
  const [lanesByPerson, setLanesByPerson] = useState(false);
  const [exportRequested, setExportRequested] = useState(false);
  const [exportDestination, setExportDestination] = useState<BoardExportDestination>('download');
  const printRef = useRef<HTMLDivElement>(null);
  const [backlogOpen, setBacklogOpen] = useState(true);
  const [showWip, setShowWip] = useState(true);
  const [showFields, setShowFields] = useState(true);
  const [doneCollapsed, setDoneCollapsed] = useState(false);
  const [collapsedLanes, setCollapsedLanes] = useState<ReadonlySet<string>>(new Set());
  const [doneOpen, setDoneOpen] = useState<ReadonlySet<string>>(new Set());
  const [phoneStatus, setPhoneStatus] = useState<TaskStatus | null>(null);
  const [phoneLane, setPhoneLane] = useState('all');
  const [adding, setAdding] = useState<null | 'NOT_STARTED' | 'BACKLOG'>(null);
  const [newName, setNewName] = useState('');
  const [held, setHeld] = useState<{ id: string; target: number } | null>(null);
  const [announce, setAnnounce] = useState('');
  const dragged = useRef<Task | null>(null);
  const board = useRef<HTMLDivElement>(null);
  const newInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (adding) newInput.current?.focus();
  }, [adding]);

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
  const isCard = useMemo(() => {
    const ids = new Set(groupIntoLanes(all, undefined).flatMap((l) => l.tasks.map((t) => t.id)));
    return (t: Task) => ids.has(t.id);
  }, [all]);
  const backlog = useMemo(
    () => all.filter((t) => isCard(t) && t.status === 'BACKLOG'),
    [all, isCard],
  );
  // Facet options come from the committed cards, as on the v1 board.
  const committed = useMemo(
    () => all.filter((t) => isCard(t) && t.status !== 'BACKLOG'),
    [all, isCard],
  );
  const assigneeOptions = useMemo(() => collectAssigneeOptions(committed), [committed]);
  const labelOptions = useMemo(() => collectLabelOptions(committed), [committed]);
  const heads = useMemo(
    () =>
      columnHeads(
        columns,
        all.filter((t) => t.status !== 'BACKLOG'),
      ),
    [columns, all],
  );
  const lanes = useMemo(() => {
    const now = new Date();
    const shown = new Set(
      applyFilter(committed, filter)
        .filter((t) => matchesFacets(t, facetFilters, now))
        .map((t) => t.id),
    );
    if (lanesOn && lanesByPerson) {
      return groupIntoPersonLanes(
        all.filter((t) => t.status !== 'BACKLOG'),
        (t) => shown.has(t.id),
      );
    }
    return groupIntoLanes(all, undefined, lanesOn, (t) => shown.has(t.id));
  }, [all, committed, filter, facetFilters, lanesOn, lanesByPerson]);

  const targets: TaskStatus[] = useMemo(
    () => [
      ...(backlogOpen && isDesktop ? (['BACKLOG'] as TaskStatus[]) : []),
      ...columns.map((c) => c.status),
    ],
    [backlogOpen, isDesktop, columns],
  );
  const labelOf = (s: TaskStatus) =>
    s === 'BACKLOG' ? 'Backlog' : (columns.find((c) => c.status === s)?.label ?? s);

  // Export PDF reuses the v1 print surface (ADR-0159): it mounts off-screen only while
  // an export runs, from the same filtered lanes the board shows, so the PDF honors
  // the active filter and lane grouping with no second derivation.
  const { data: projectDetail } = useProject(projectIdOrNull);
  const { user: currentUser } = useCurrentUser();
  // The PDF carries only the filtered cards, so its footer has to say what narrowed them.
  const facetSummary = useMemo(() => {
    const assigneeName = (id: string) => {
      if (id === UNASSIGNED) return 'Unassigned';
      const option = assigneeOptions.find((o) => o.resourceId === id);
      if (option) return option.name;
      return (myResourceIds.has(id) && currentUser?.display_name) || 'Unknown';
    };
    const group = (label: string, values: string[]) =>
      values.length > 0 ? [`${label}: ${[...new Set(values)].join(', ')}`] : [];
    return [
      ...(filter.criticalOnly ? ['Critical only'] : []),
      ...(filter.blockedOnly ? ['Blocked only'] : []),
      ...group('Assignee', facetFilters.assignees.map(assigneeName)),
      ...group(
        'Priority',
        facetFilters.priority.map((b) => PRIORITY_BAND_LABEL[b]),
      ),
      ...group(
        'Due',
        facetFilters.due.map((w) => DUE_WINDOW_LABEL[w]),
      ),
      ...group(
        'Label',
        facetFilters.labels.map((id) => labelOptions.find((l) => l.id === id)?.name ?? 'Unknown'),
      ),
    ];
  }, [
    filter,
    facetFilters,
    assigneeOptions,
    labelOptions,
    myResourceIds,
    currentUser?.display_name,
  ]);
  const printData = useMemo(
    () =>
      exportRequested
        ? buildBoardPrintData({
            projectName: projectDetail?.name ?? 'Board',
            sprintName: null,
            columns: columns.map((c) => ({ status: c.status, label: c.label })),
            lanes,
            userName: currentUser?.display_name ?? null,
            generatedAtLabel: fmtUtcLong(new Date().toISOString()),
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
    [exportRequested, projectDetail?.name, columns, lanes, currentUser?.display_name, facetSummary],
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

  const move = useCallback(
    (task: Task, status: TaskStatus) => {
      if (readOnly || task.status === status) return;
      // Under a PLANNED/ACTIVE sprint view a card pulled in is assigned to that sprint,
      // exactly as on the v1 board (#429); a closed sprint assigns nothing.
      const assignSprintId = sprintAssignTarget(selectedSprint, task);
      const perform = () => {
        updateStatus.mutate({
          projectId,
          taskId: task.id,
          status,
          ...(assignSprintId ? { sprintId: assignSprintId } : {}),
        });
        setAnnounce(`Moved ${task.name} to ${labelOf(status)}`);
      };
      // The WIP limit is advisory but the move is deliberate: confirm, cancel-first.
      const counts: Record<string, number> = {};
      for (const h of heads) counts[h.status] = h.count;
      const breach = wipBreachInfo(columns, counts, status);
      if (breach) {
        setWipPending({ breach, taskName: task.name, perform });
        return;
      }
      perform();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [readOnly, updateStatus, columns, heads, projectId, selectedSprint],
  );

  const onCardKey = (e: KeyboardEvent<HTMLButtonElement>, task: Task) => {
    if (held?.id === task.id) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const next = Math.max(
          0,
          Math.min(targets.length - 1, held.target + (e.key === 'ArrowRight' ? 1 : -1)),
        );
        setHeld({ id: task.id, target: next });
        setAnnounce(`Over ${labelOf(targets[next])}`);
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
    if (e.key === ' ') {
      e.preventDefault();
      if (readOnly) return;
      setHeld({ id: task.id, target: Math.max(0, targets.indexOf(task.status)) });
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
      for (let c = col + step; c >= 0 && c < columns.length; c += step) {
        const inCol = cards.filter((x) => x.dataset['col'] === String(c));
        const target = inCol.find((x) => x.dataset['lane'] === cur.dataset['lane']) ?? inCol[0];
        if (target) {
          target.focus();
          break;
        }
      }
    }
  };

  const submitNew = () => {
    const name = newName.trim();
    if (!name || !adding) return;
    createTask.mutate({ name, duration: 1, status: adding });
    setNewName('');
    setAdding(null);
  };

  const toggleSet = (set: ReadonlySet<string>, id: string) => {
    const n = new Set(set);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  };

  // A user can sit on two roster rows, shown as one "Me" option, so it counts once.
  const myPicked = facetFilters.assignees.filter((id) => myResourceIds.has(id)).length;
  const activeFilters =
    Number(filter.criticalOnly) +
    Number(filter.blockedOnly) +
    activeFacetCount(facetFilters) -
    Math.max(0, myPicked - 1);
  const assigneeCheck = (id: string, name: ReactNode, key = id) => (
    <MenuCheck
      key={key}
      checked={facetFilters.assignees.includes(id)}
      onChange={() => onFacetsChange(toggleFacetValue(facetFilters, 'assignees', id))}
    >
      {name}
    </MenuCheck>
  );
  // "Me" selects every row at once. A v1 or shared link can carry only some of them,
  // which reads as mixed; pressing it then selects the rest.
  const meChecked = myResourceIds.size > 0 && myPicked >= myResourceIds.size;
  const meState = meChecked ? true : myPicked > 0 ? 'mixed' : false;
  const toggleMe = () => {
    const others = facetFilters.assignees.filter((id) => !myResourceIds.has(id));
    onFacetsChange({
      ...facetFilters,
      assignees: meChecked ? others : [...others, ...myResourceIds],
    });
  };
  const canCompose = !readOnly;

  const toolbar = (
    <div
      className="flex w-full flex-wrap items-center gap-2"
      role="toolbar"
      aria-label="Board controls"
    >
      <BoardSprintSwitcher
        sprints={sprints}
        selectedSprintId={selectedSprintId}
        onSelectSprint={setSelectedSprintId}
      />
      <BoardSearchControl
        value={searchQuery}
        onChange={onSearchChange}
        matchCount={searchMatchCount}
        isSearching={isSearching}
        inputRef={searchInputRef}
      />
      <Popover
        ariaLabel="Filter cards"
        label={<>Filter{activeFilters > 0 ? ` · ${activeFilters}` : ''}</>}
      >
        <MenuCheck
          checked={filter.criticalOnly}
          onChange={() => setFilter((f) => ({ ...f, criticalOnly: !f.criticalOnly }))}
        >
          Critical only
        </MenuCheck>
        <MenuCheck
          checked={filter.blockedOnly}
          onChange={() => setFilter((f) => ({ ...f, blockedOnly: !f.blockedOnly }))}
        >
          Blocked only
        </MenuCheck>
        <MenuGroup label="Assignee">
          {myResourceIds.size > 0 && (
            <MenuCheck checked={meState} onChange={toggleMe}>
              Me
            </MenuCheck>
          )}
          {assigneeCheck(UNASSIGNED, 'Unassigned')}
          {assigneeOptions
            .filter((o) => !myResourceIds.has(o.resourceId))
            .map((o) =>
              assigneeCheck(o.resourceId, <span className="truncate">{o.name}</span>, o.resourceId),
            )}
        </MenuGroup>
        <MenuGroup label="Priority">
          {ALL_PRIORITY_BANDS.map((band) => (
            <MenuCheck
              key={band}
              checked={facetFilters.priority.includes(band)}
              onChange={() => onFacetsChange(toggleFacetValue(facetFilters, 'priority', band))}
            >
              {PRIORITY_BAND_LABEL[band]}
            </MenuCheck>
          ))}
        </MenuGroup>
        <MenuGroup label="Due">
          {ALL_DUE_WINDOWS.map((w) => (
            <MenuCheck
              key={w}
              checked={facetFilters.due.includes(w)}
              onChange={() => onFacetsChange(toggleFacetValue(facetFilters, 'due', w))}
            >
              {DUE_WINDOW_LABEL[w]}
            </MenuCheck>
          ))}
        </MenuGroup>
        {labelOptions.length > 0 && (
          <MenuGroup label="Label">
            {labelOptions.map((l) => (
              <MenuCheck
                key={l.id}
                checked={facetFilters.labels.includes(l.id)}
                onChange={() => onFacetsChange(toggleFacetValue(facetFilters, 'labels', l.id))}
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                  style={labelDotStyle(l.color)}
                />
                <span className="truncate">{l.name}</span>
              </MenuCheck>
            ))}
          </MenuGroup>
        )}
        {/* Always mounted: unmounting on click would drop focus out of the menu. */}
        <button
          type="button"
          role="menuitem"
          aria-disabled={activeFilters === 0}
          onClick={clearFilters}
          className={`mt-1 flex h-11 w-full items-center gap-2 border-t border-p1-hairline px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 aria-disabled:text-p1-text-2 md:h-9 ${FOCUS_RING}`}
        >
          <span aria-hidden="true" className="w-4" />
          Clear filters
        </button>
      </Popover>
      {isDesktop && (
        <button
          type="button"
          className={TOOL}
          aria-pressed={lanesOn}
          onClick={() => setLanesOn((v) => !v)}
        >
          {lanesByPerson ? 'Lanes (Person)' : 'Lanes (Phase)'}
        </button>
      )}
      {isDesktop && (
        <button
          type="button"
          className={TOOL}
          aria-pressed={backlogOpen}
          onClick={() => setBacklogOpen((v) => !v)}
        >
          Backlog pane
        </button>
      )}
      <Popover
        align="right"
        ariaLabel="More board options: card fields, WIP limits, collapse Done"
        label={<span aria-hidden="true">⋯</span>}
      >
        <MenuCheck checked={showFields} onChange={() => setShowFields((v) => !v)}>
          Card fields
        </MenuCheck>
        <MenuCheck checked={showWip} onChange={() => setShowWip((v) => !v)}>
          WIP limits
        </MenuCheck>
        <MenuCheck checked={doneCollapsed} onChange={() => setDoneCollapsed((v) => !v)}>
          Collapse Done
        </MenuCheck>
        <MenuCheck checked={lanesByPerson} onChange={() => setLanesByPerson((v) => !v)}>
          Swimlane by person
        </MenuCheck>
        <button
          type="button"
          role="menuitem"
          disabled={exportRequested}
          onClick={() => {
            setExportDestination('download');
            setExportRequested(true);
          }}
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
          className={`flex h-11 w-full items-center gap-2 rounded px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 disabled:opacity-60 md:h-9 ${FOCUS_RING}`}
        >
          <span aria-hidden="true" className="w-4" />
          Print board
        </button>
      </Popover>
      {canCompose && (
        <Button
          size="sm"
          className={`ml-auto ${PAGE_BUTTON}`}
          onClick={() => setAdding('NOT_STARTED')}
        >
          Add card
        </Button>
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

  if (isLoading && !tasks) {
    return (
      <PageFrame width="bleed" header={header} toolbar={toolbar} titleHidden>
        <div
          data-testid="board2-skeleton"
          aria-busy="true"
          className="grid gap-3"
          style={{ gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(0, 1fr))` }}
        >
          {heads.map((h) => (
            <div key={h.status} className="flex flex-col gap-2">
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

  if (all.length === 0) {
    return (
      <PageFrame width="bleed" header={header} titleHidden>
        <EmptyState
          variant="page"
          title="No cards on this board yet"
          description="Add a task and it appears here in its phase."
        />
      </PageFrame>
    );
  }

  const gridStyle = {
    gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(0, 1fr))`,
  };

  const renderCell = (
    lane: { id: string; name: string; tasks: Task[] },
    status: TaskStatus,
    ci: number,
  ) => {
    const cards = lane.tasks.filter((t) => t.status === status);
    const isDone = status === 'COMPLETE';
    const key = `${lane.id}:${status}`;
    const { shown, hidden } =
      isDone && !doneCollapsed ? splitDone(cards, doneOpen.has(key)) : { shown: cards, hidden: 0 };
    const hideAll = isDone && doneCollapsed;
    return (
      <ul
        key={status}
        aria-label={`${labelOf(status)} in ${lane.name}`}
        className="flex min-h-10 min-w-0 flex-col gap-2 rounded-md bg-p1-surface-2/40 p-1.5"
        onDragOver={(e) => canCompose && e.preventDefault()}
        onDrop={() => dragged.current && move(dragged.current, status)}
        data-testid={`board2-cell-${status}`}
      >
        {hideAll
          ? cards.length > 0 && (
              <li className="px-1 text-xs text-p1-text-2">{cards.length} done (collapsed)</li>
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
                dimmed={isDimmed(t.id)}
                onKeyDown={onCardKey}
                onDragStart={(task) => (dragged.current = task)}
                onOpen={(task) => setSelectedTaskId(task.id)}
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

  const clearFiltersLink = (
    <button
      type="button"
      onClick={clearFilters}
      className={`h-9 rounded-md text-p1-text-1 underline max-md:h-11 ${FOCUS_RING}`}
    >
      Clear filters
    </button>
  );

  const desktopBoard = (
    <div className="flex min-w-0 gap-3">
      <div className="min-w-0 flex-1" role="group" aria-label="Board">
        <div
          role="group"
          aria-label="Columns"
          className="sticky top-0 z-10 grid gap-3 bg-p1-surface-1 py-1.5"
          style={gridStyle}
        >
          {heads.map((h) => (
            <ColumnHeader key={h.status} head={h} showWip={showWip} />
          ))}
        </div>
        {lanes.length === 0 && (
          <p className="py-6 text-sm text-p1-text-2">
            No cards match the filter. {activeFilters > 0 && clearFiltersLink}
          </p>
        )}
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
                <h2 className="m-0">
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    onClick={() => setCollapsedLanes((c) => toggleSet(c, lane.id))}
                    className={`flex h-9 w-full items-center gap-3 rounded-md bg-p1-surface-2 px-3 text-left text-sm font-semibold text-p1-text-1 ${FOCUS_RING}`}
                  >
                    <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                    <span className="truncate">{lane.name}</span>
                    {span && <span className="font-normal text-p1-text-2">{span}</span>}
                    <span className="font-normal text-p1-text-2">{s.count} cards</span>
                    {s.critical > 0 && (
                      <span className="font-medium text-p1-critical">▲ {s.critical} critical</span>
                    )}
                  </button>
                </h2>
              )}
              {!collapsed && (
                <div className="mt-1 grid gap-3" style={gridStyle}>
                  {columns.map((c, ci) => renderCell(lane, c.status, ci))}
                </div>
              )}
            </section>
          );
        })}
      </div>
      {backlogOpen && (
        <aside
          aria-label="Backlog"
          data-testid="board2-backlog"
          className="w-[248px] shrink-0 rounded-md border border-p1-hairline p-2"
          onDragOver={(e) => canCompose && e.preventDefault()}
          onDrop={() => dragged.current && move(dragged.current, 'BACKLOG')}
        >
          <h2 className="m-0 mb-2 text-xs font-semibold text-p1-text-2">
            Backlog · {backlog.length}
          </h2>
          {backlog.length === 0 ? (
            <div
              data-testid="board2-backlog-empty"
              className="flex flex-col items-start gap-2 text-sm text-p1-text-2"
            >
              <p className="m-0">Nothing waiting. Drop a card here to unplan it.</p>
              {canCompose && (
                <Button
                  size="sm"
                  variant="secondary"
                  className={PAGE_BUTTON}
                  onClick={() => setAdding('BACKLOG')}
                >
                  Add to backlog
                </Button>
              )}
              {canImport && (
                <Link
                  // The schedule's own CSV/Excel import wizard, opened by its `?import=csv`
                  // deep link (gated there on Admin+, which `canImport` mirrors).
                  to={`/projects/${projectId}/schedule?import=csv`}
                  className={`text-p1-text-1 underline ${FOCUS_RING}`}
                >
                  Import tasks
                </Link>
              )}
            </div>
          ) : (
            <ul className="m-0 flex flex-col gap-2 p-0">
              {backlog.map((t) => (
                <Board2Card
                  key={t.id}
                  task={t}
                  col={-1}
                  laneId="backlog"
                  held={held?.id === t.id}
                  draggable={!readOnly}
                  showFields={showFields}
                  dimmed={isDimmed(t.id)}
                  onKeyDown={onCardKey}
                  onDragStart={(task) => (dragged.current = task)}
                  onOpen={(task) => setSelectedTaskId(task.id)}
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
  const phoneCards = phoneLanes.flatMap((l) => l.tasks.filter((t) => t.status === phoneActive));
  const phoneBoard = (
    <div className="flex flex-col gap-2">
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
      <div role="tablist" aria-label="Status" className="grid gap-1" style={gridStyle}>
        {heads.map((h) => (
          <button
            key={h.status}
            role="tab"
            type="button"
            aria-selected={h.status === phoneActive}
            onClick={() => setPhoneStatus(h.status)}
            className={`h-11 min-w-0 truncate rounded-full border border-p1-hairline px-2 text-xs text-p1-text-1 aria-selected:bg-p1-brand-tint ${FOCUS_RING}`}
          >
            {h.label} {h.count}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-label={phoneHead?.label} className="flex flex-col gap-2">
        {phoneHead && (
          <p className="m-0 text-xs text-p1-text-2">
            {phoneHead.count} cards
            {phoneHead.wipLimit != null && ` · WIP ${phoneHead.count}/${phoneHead.wipLimit}`}
            {` · ▲ ${phoneCards.filter((t) => t.isCritical).length} critical`}
          </p>
        )}
        {lanes.length === 0 && activeFilters > 0 && (
          <p className="m-0 py-4 text-sm text-p1-text-2">
            No cards match the filter. {clearFiltersLink}
          </p>
        )}
        <ul className="m-0 flex flex-col gap-2 p-0">
          {phoneCards.map((t) => (
            <Board2Card
              key={t.id}
              task={t}
              col={columns.findIndex((c) => c.status === phoneActive)}
              laneId="phone"
              held={held?.id === t.id}
              draggable={false}
              showFields={showFields}
              dimmed={isDimmed(t.id)}
              onKeyDown={onCardKey}
              onDragStart={() => undefined}
              onOpen={(task) => setSelectedTaskId(task.id)}
              moveTargets={
                readOnly ? undefined : columns.map((c) => ({ status: c.status, label: c.label }))
              }
              onMoveTo={readOnly ? undefined : move}
            />
          ))}
        </ul>
      </div>
    </div>
  );

  return (
    <PageFrame
      width="bleed"
      header={header}
      toolbar={toolbar}
      toolbarOverride={staleBanner || undefined}
      titleHidden
    >
      <div ref={board} data-testid="board2">
        {stale && tasks && <div className="mb-2">{toolbar}</div>}
        {adding && (
          <form
            aria-label="Add card"
            className="mb-2 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              submitNew();
            }}
          >
            <input
              ref={newInput}
              aria-label={adding === 'BACKLOG' ? 'New backlog card name' : 'New card name'}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setAdding(null)}
              className={`h-9 min-w-0 flex-1 rounded-md border border-p1-hairline bg-p1-surface-1 px-2 text-sm text-p1-text-1 max-md:h-11 ${FOCUS_RING}`}
            />
            <Button size="sm" type="submit" className={PAGE_BUTTON}>
              {adding === 'BACKLOG' ? 'Add to backlog' : 'Add'}
            </Button>
          </form>
        )}
        {sprintClosed && projectIdOrNull && <ClosedSprintBanner projectId={projectIdOrNull} />}
        {isDesktop ? desktopBoard : phoneBoard}
        <div role="status" aria-live="polite" className="sr-only">
          {announce}
        </div>
        {exportRequested && printData && (
          <div aria-hidden="true" className="pointer-events-none absolute -left-[99999px] top-0">
            <BoardPrintLayout ref={printRef} data={printData} />
          </div>
        )}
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
