import { useId, useState, type KeyboardEvent } from 'react';
import { Avatar, UnassignedAvatar } from '@/components/page2/Avatar';
import { STATUS_GLYPH, StatusChip } from '@/components/page2/StatusChip';
import { FOCUS_RING } from '@/components/page2/classes';
import { KindTile } from '@/features/resources/KindTile';
import { tileKind } from '@/features/resources/resourceKind';
import { TaskActionsMenu } from '@/features/taskDelete/TaskActionsMenu';
import type { Task } from '@/types';
import { BacklogCardMenu, type FileUnderTarget } from '../BacklogBand';
import { CriticalDownstreamBadge } from '../CriticalDownstreamBadge';
import { useIsCardPendingSync } from '../offline/boardOutboxStore';
import { Board2CardDetails, Board2CardOwners } from './Board2CardDetails';
import { cardChips, isCpmCritical, type CardChip } from './board2Model';

export interface Board2CardProps {
  task: Task;
  /** Status index of the column the card sits in, for arrow-key navigation. */
  col: number;
  laneId: string;
  held: boolean;
  draggable: boolean;
  showFields: boolean;
  /** One line: title, id and avatar. The status chips shrink to their glyphs. */
  compact?: boolean;
  /** A search is active and this card is not a match: dim it in place (never hide it). */
  dimmed?: boolean;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>, task: Task) => void;
  onDragStart: (task: Task) => void;
  /** Click or Enter opens task detail. Space is reserved for picking the card up. */
  onOpen: (task: Task) => void;
  /**
   * Touch move: when set, the card carries a "Move to…" disclosure listing these
   * destinations (the phone layout has no drag and no hardware keyboard). Absent on
   * desktop, where drag and the Space-arrow pick-up already cover moving. `key` is a board
   * track: a status, or one named lane of it. The card's own place is not listed.
   */
  moveTargets?: { key: string; label: string }[];
  onMoveTo?: (task: Task, trackKey: string) => void;
  /** Phone only, on a column split into lanes: the lane this card is in. */
  laneLabel?: string;
  /** Absent when the viewer may not delete this card. */
  onDelete?: (task: Task) => void;
  /** A backlog card's promote actions; its ··· then holds them beside Delete. */
  backlogActions?: {
    fileUnderTargets: FileUnderTarget[];
    onFileUnder?: (task: Task, targetId: string) => void;
    onSchedule?: (task: Task, trigger: HTMLElement) => void;
  };
}

/**
 * One Pass 2 board card. Critical, blocked and near-critical are chips that carry
 * a glyph and a word (rules 120, 440), so no state rides on color alone; a critical
 * card also gets an inset red edge. The whole card is one focusable button: arrow
 * keys move between cards, Space picks it up (handled by the page).
 */
export function Board2Card({
  task,
  col,
  laneId,
  held,
  draggable,
  showFields,
  compact = false,
  onKeyDown,
  onDragStart,
  onOpen,
  moveTargets,
  onMoveTo,
  laneLabel,
  onDelete,
  backlogActions,
}: Board2CardProps) {
  const chips = cardChips(task);
  const [moveOpen, setMoveOpen] = useState(false);
  const moveId = useId();
  const destinations = moveTargets ?? [];
  const detailsId = useId();
  const waitingToSync = useIsCardPendingSync(task.id);
  const pending = task.sprintPending === true;
  const full = !compact && showFields;
  // The ··· sits over the card's top right corner, so the title keeps clear of it.
  const hasMenu = Boolean(onDelete ?? backlogActions?.onFileUnder ?? backlogActions?.onSchedule);
  return (
    <li className="relative list-none">
      <button
        type="button"
        data-board2-card={task.id}
        data-col={col}
        data-lane={laneId}
        aria-pressed={held}
        aria-describedby={full ? detailsId : undefined}
        draggable={draggable}
        onDragStart={() => onDragStart(task)}
        onClick={() => onOpen(task)}
        onKeyDown={(e) => onKeyDown(e, task)}
        // Space picks the card up on keydown; stop the keyup from also clicking it.
        onKeyUp={(e) => e.key === ' ' && e.preventDefault()}
        className={`flex w-full min-w-0 rounded-md border border-p1-hairline bg-p1-surface-1 text-left ${
          compact
            ? `min-h-9 items-center gap-1.5 px-2 py-1 max-md:min-h-11 ${hasMenu ? 'pr-9 max-md:pr-12 [@media(pointer:coarse)]:pr-12' : ''}`
            : 'flex-col gap-1.5 p-2.5'
        } text-sm text-p1-text-1 hover:bg-p1-surface-2 ${FOCUS_RING} ${
          isCpmCritical(task) ? 'border-l-[3px] border-l-p1-critical' : ''
        } ${held ? 'ring-2 ring-p1-focus' : ''}`}
      >
        {compact ? (
          <CompactBody task={task} chips={chips} />
        ) : (
          <span
            className={`line-clamp-2 break-words font-medium ${hasMenu ? 'pr-7 max-md:pr-9 [@media(pointer:coarse)]:pr-9' : ''}`}
          >
            {task.name}
          </span>
        )}
        {full && (chips.length > 0 || pending || waitingToSync) && (
          <span className="flex flex-wrap items-center gap-1.5">
            {chips.map((c) =>
              c.kind === 'critical' ? (
                <StatusChip key="c" tone="critical" label="Critical" />
              ) : c.kind === 'blocked' ? (
                <StatusChip key="b" tone="blocked" label={`Blocked: ${c.reason}`} truncate />
              ) : (
                <StatusChip
                  key="n"
                  tone="risk"
                  label={`Near-critical · ${c.floatDays}d float`}
                  truncate
                />
              ),
            )}
            {/* Read states, so neutral: added mid-sprint and not yet accepted by the team,
                and a move this browser has not sent yet. */}
            {pending && <StatusChip tone="neutral" label="Pending acceptance" truncate />}
            {waitingToSync && <StatusChip tone="neutral" label="Waiting to sync" truncate />}
          </span>
        )}
        {full && <Board2CardDetails task={task} id={detailsId} />}
        {full && <Board2CardOwners task={task} />}
      </button>
      {/* Beside the card's button, never inside it: a button cannot hold a button. */}
      {full && <CriticalDownstreamBadge taskId={task.id} taskName={task.name} className="mt-1" />}
      {backlogActions ? (
        <BacklogCardMenu task={task} {...backlogActions} onDelete={onDelete} />
      ) : (
        onDelete && (
          <TaskActionsMenu
            taskName={task.name}
            onDelete={() => onDelete(task)}
            className="absolute right-0.5 top-0.5 h-8 w-8 max-md:h-11 max-md:w-11 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
          />
        )
      )}
      {laneLabel && <p className="m-0 mt-1 px-1 text-xs text-p1-text-2">Lane: {laneLabel}</p>}
      {onMoveTo && destinations.length > 0 && (
        <div className="mt-1">
          <button
            type="button"
            aria-expanded={moveOpen}
            aria-controls={moveId}
            aria-label={`Move ${task.name} to…`}
            onClick={() => setMoveOpen((o) => !o)}
            className={`h-11 w-full rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 ${FOCUS_RING}`}
          >
            Move to…
          </button>
          {moveOpen && (
            <ul
              id={moveId}
              aria-label={`Move ${task.name} to`}
              className="m-0 mt-1 flex flex-col gap-1 p-0"
            >
              {destinations.map((d) => (
                <li key={d.key} className="list-none">
                  <button
                    type="button"
                    onClick={() => {
                      setMoveOpen(false);
                      onMoveTo(task, d.key);
                    }}
                    className={`h-11 w-full rounded-md border border-p1-hairline bg-p1-surface-2 px-3 text-left text-sm text-p1-text-1 ${FOCUS_RING}`}
                  >
                    {d.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

/** The one-line card. A state keeps its glyph on screen and its word in the name and tooltip. */
function CompactBody({ task, chips }: { task: Task; chips: CardChip[] }) {
  const owner = task.assignees[0];
  const id = task.qualifiedId ?? task.shortIdDisplay;
  return (
    <>
      <span className="min-w-0 flex-1 truncate font-medium" title={task.name}>
        {task.name}
      </span>
      {chips.map((c) => {
        const word =
          c.kind === 'critical'
            ? 'Critical'
            : c.kind === 'blocked'
              ? `Blocked: ${c.reason}`
              : `Near-critical · ${c.floatDays}d float`;
        return (
          <span
            key={c.kind}
            title={word}
            className={`shrink-0 text-xs ${c.kind === 'near' ? 'text-p1-risk-text' : 'text-p1-critical'}`}
          >
            <span aria-hidden="true">{STATUS_GLYPH[c.kind === 'near' ? 'risk' : c.kind]}</span>
            <span className="sr-only">{word}</span>
          </span>
        );
      })}
      {id && <span className="shrink-0 text-xs text-p1-text-2">{id}</span>}
      {!owner && <UnassignedAvatar size={22} />}
      {owner && tileKind(owner.kind) && <KindTile kind={owner.kind} name={owner.name} size={22} />}
      {owner && !tileKind(owner.kind) && <Avatar name={owner.name} size={22} />}
    </>
  );
}
