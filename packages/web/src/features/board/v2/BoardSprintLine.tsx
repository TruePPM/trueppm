import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { Button } from '@/components/Button';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useCanManageScope } from '@/hooks/useCanManageScope';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useScopeChangeActions, useScopeDecisionFeedback } from '@/hooks/useScopeChangeActions';
import { useSprintScopeChanges, type ScopeChangeEvent } from '@/hooks/useSprints';
import { ScopeChangeDrawer } from '@/features/sprints/ScopeChangeDrawer';
import { scopeDecisionLabel } from '@/features/sprints/scopeDecision';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { localDateIso, localTodayIso } from '@/lib/localDate';
import type { ApiSprint } from '@/types';
import { isDialogKey } from '@/lib/dialogKeys';
import { BoardSprintSwitcher } from '../BoardSprintSwitcher';
import { scopeCounts, sprintLineFacts, type SprintLineFacts } from './sprintLineModel';
import { useSprintCardSeen } from './useBoardPrefs';

const CHIP = `inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-p1-hairline-strong bg-p1-surface-1 px-2 text-xs font-medium text-p1-text-1 hover:bg-p1-surface-2 max-md:h-11 [@media(pointer:coarse)]:h-11 ${FOCUS_RING}`;
const LINK = `inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-md px-1 text-sm font-medium text-p1-text-1 underline max-md:h-11 [@media(pointer:coarse)]:h-11 ${FOCUS_RING}`;

interface SprintLineProps {
  projectId: string;
  sprints: ApiSprint[];
  selectedSprintId: string | null;
  selectedSprint: ApiSprint | null;
  onSelectSprint: (id: string | null) => void;
  /** When the sprint list was read, epoch ms. */
  asOf?: number;
  /** A waterfall project runs no sprints, so it is not told that none is running. */
  waterfall: boolean;
  /** May plan and close sprints. The server is the real gate. */
  canManage: boolean;
  phone: boolean;
  /** Active filters need the row's space: give up the bar, the points and the chips' words. */
  tight?: boolean;
}

/**
 * The first item of the Board's toolbar row: which sprint is on the board, how much of it
 * is done and how long is left. Mid-sprint scope changes are chips here, never a band of
 * their own, and open the sprint card, which overlays the board instead of pushing it.
 */
export function BoardSprintLine(props: SprintLineProps) {
  const { projectId, sprints, selectedSprint, selectedSprintId, onSelectSprint } = props;
  const itl = useIterationLabel(projectId);
  const switcher = (caretOnly: boolean) => (
    <BoardSprintSwitcher
      sprints={sprints}
      selectedSprintId={selectedSprintId}
      onSelectSprint={onSelectSprint}
      variant={caretOnly ? 'caret' : 'toolbar'}
    />
  );
  if (selectedSprint) {
    return (
      <div
        className="flex min-w-0 shrink-0 items-center gap-2 max-md:gap-1.5"
        data-testid="board2-sprint-line"
      >
        {/* Keyed, so a card opened for one sprint never shows another's. */}
        <SelectedSprint
          key={selectedSprint.id}
          {...props}
          sprint={selectedSprint}
          switcher={switcher(true)}
        />
      </div>
    );
  }
  if (sprints.length === 0 && props.waterfall) return null;
  const running = sprints.some((s) => s.state === 'ACTIVE');
  const planned = sprints.find((s) => s.state === 'PLANNED');
  return (
    <div
      className="flex min-w-0 shrink-0 items-center gap-2 max-md:gap-1.5"
      data-testid="board2-sprint-line"
    >
      {sprints.length > 0 && switcher(false)}
      {/* Until the list names the sprint in the link, say nothing rather than "none". */}
      {!running && !props.waterfall && selectedSprintId === null && (
        <>
          <span className="whitespace-nowrap text-sm text-p1-text-2">No {itl.lower} running</span>
          {props.canManage && (
            <Link
              className={LINK}
              to={
                planned
                  ? `/projects/${projectId}/sprints?sprint=${planned.id}`
                  : `/projects/${projectId}/sprints?plan=1`
              }
            >
              {planned ? `Open ${planned.name}` : `Plan a ${itl.lower}`}
            </Link>
          )}
        </>
      )}
    </div>
  );
}

function SelectedSprint({
  projectId,
  sprint,
  asOf,
  canManage,
  phone,
  tight = false,
  switcher,
}: SprintLineProps & { sprint: ApiSprint; switcher: ReactNode }) {
  const terse = phone || tight;
  const itl = useIterationLabel(projectId);
  const facts = sprintLineFacts(sprint, localTodayIso());
  const active = sprint.state === 'ACTIVE';
  const { data: scope } = useSprintScopeChanges(active ? sprint.id : null);
  const events = scope?.events ?? [];
  const counts = scopeCounts(events);
  const [open, setOpen] = useState<false | 'card' | 'scope'>(false);
  const [autoOpened, setAutoOpened] = useState(false);
  // A pending date slip moves no scope, so it is counted apart from the chips above, and
  // only the drawer offers the decision (ADR-1485 D1, D8). Everyone sees the count; the
  // drawer offers Accept and Decline to who may decide.
  const slips = scope?.summary.pending_slip_count ?? 0;
  const [slipsOpen, setSlipsOpen] = useState(false);
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({
    open: open !== false && !phone,
    width: 400,
    estimatedHeight: 380,
    onDismiss: () => setOpen(false),
  });
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, [triggerRef]);

  // Opens itself once per person per sprint. It takes no focus on a desktop: nobody
  // asked for it, so it must not interrupt somebody already on a card (rule 457).
  const { unseen, markSeen } = useSprintCardSeen(projectId, active ? sprint.id : null);
  const greeted = useRef(false);
  useEffect(() => {
    if (!unseen || greeted.current) return;
    greeted.current = true;
    setOpen('card');
    setAutoOpened(true);
    markSeen();
  }, [unseen, markSeen]);

  // Escape works from anywhere while the card is up, since an unasked card has no focus.
  // A key something else already used (a held card, an open menu) is left alone.
  useEffect(() => {
    if (open === false || phone) return;
    const onKey = (e: KeyboardEvent) => {
      // A modal opened over the card owns Escape; the card stays for when it closes.
      if (e.key !== 'Escape' || e.defaultPrevented || isDialogKey(e)) return;
      close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, phone, close]);

  const show = (what: 'card' | 'scope') => {
    setAutoOpened(false);
    setOpen(what);
  };
  const card = (
    <SprintCard
      projectId={projectId}
      sprint={sprint}
      facts={facts}
      events={events}
      asOf={asOf}
      focus={autoOpened ? 'none' : open === 'scope' ? 'scope' : 'card'}
      onClose={close}
    />
  );
  const left =
    facts.daysLeft === null
      ? null
      : {
          text: `${facts.daysLeft} d`,
          words: `${facts.daysLeft} ${facts.daysLeft === 1 ? 'day' : 'days'} left`,
        };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open !== false}
        onClick={() => (open === false ? show('card') : close())}
        className={`inline-flex h-9 min-w-0 items-center gap-1.5 rounded-md px-1 text-sm font-semibold text-p1-text-1 hover:bg-p1-surface-2 max-md:h-11 [@media(pointer:coarse)]:h-11 ${FOCUS_RING}`}
      >
        <span className="max-w-[10rem] truncate max-md:max-w-[6.5rem]">{sprint.name}</span>
      </button>
      {switcher}
      {facts.total > 0 && !terse && (
        <span
          aria-hidden="true"
          data-testid="board2-sprint-bar"
          className="hidden h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-p1-surface-3 2xl:block"
        >
          <span
            className="block h-full rounded-full bg-p1-text-2"
            style={{ width: `${Math.round((facts.done / facts.total) * 100)}%` }}
          />
        </span>
      )}
      {facts.endedOn ? (
        <>
          <span className="shrink-0 whitespace-nowrap text-xs font-medium text-p1-risk-text">
            <span aria-hidden="true">◆ </span>
            Ended {fmtUtcShort(facts.endedOn)}
            {!terse && ' · not closed'}
          </span>
          {canManage && !phone && (
            <Link
              className={LINK}
              to={`/projects/${projectId}/sprints?sprint=${sprint.id}&close=1`}
            >
              Close {itl.lower}
            </Link>
          )}
        </>
      ) : (
        <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-p1-text-2">
          <span aria-hidden="true">
            {[
              terse || facts.total === 0 ? null : `${facts.done} / ${facts.total} ${facts.unit}`,
              left ? `${left.text}${phone ? '' : ' left'}` : facts.note,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          <span className="sr-only">
            {[
              facts.total === 0
                ? null
                : `${facts.done} of ${facts.total} ${facts.unit === 'pts' ? 'points' : 'tasks'} done`,
              left?.words ?? facts.note,
            ]
              .filter(Boolean)
              .join(', ')}
          </span>
        </span>
      )}
      {counts.pending > 0 ? (
        <button type="button" className={CHIP} onClick={() => show('scope')}>
          <span aria-hidden="true">◌</span> +{counts.pending}
          <span className={terse ? 'sr-only' : ''}>pending</span>
        </button>
      ) : (
        counts.added > 0 && (
          <button type="button" className={CHIP} onClick={() => show('scope')}>
            +{counts.added}
            <span className={terse ? 'sr-only' : ''}>
              added<span className="sr-only 2xl:not-sr-only"> after start</span>
            </span>
          </button>
        )
      )}
      {counts.removed > 0 && (
        <button type="button" className={CHIP} onClick={() => show('scope')}>
          −{counts.removed}
          <span className={terse ? 'sr-only' : ''}>removed</span>
        </button>
      )}
      {slips > 0 && (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`${slips} date change${slips === 1 ? '' : 's'} waiting`}
          className={`${CHIP} justify-center max-md:min-w-11`}
          onClick={() => {
            setOpen(false);
            setSlipsOpen(true);
          }}
        >
          <span aria-hidden="true" className="text-p1-risk-text">
            ◆
          </span>
          {slips}
          <span className={terse ? 'sr-only' : ''}>
            date change{slips === 1 ? '' : 's'} waiting
          </span>
        </button>
      )}
      {slipsOpen && (
        <ScopeChangeDrawer
          sprintId={sprint.id}
          projectId={projectId}
          onClose={() => {
            setSlipsOpen(false);
            // The chip leaves with the last decided slip; keep focus on the line.
            if (slips === 0) triggerRef.current?.focus();
          }}
        />
      )}
      <span aria-live="polite" className="sr-only">
        {autoOpened && open ? `${sprint.name} details are open. Press Escape to close them.` : ''}
      </span>
      {phone ? (
        <BottomSheet isOpen={open !== false} onClose={close} ariaLabel={`${sprint.name} details`}>
          <div className="overflow-y-auto font-display">{card}</div>
        </BottomSheet>
      ) : (
        open !== false &&
        popoverStyle &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`${sprint.name} details`}
            style={popoverStyle}
            className="z-40 overflow-y-auto rounded-lg border border-p1-hairline-strong bg-p1-surface-1 font-display shadow-pop"
          >
            {card}
          </div>,
          document.body,
        )
      )}
    </>
  );
}

function SprintCard({
  projectId,
  sprint,
  facts,
  events,
  asOf,
  focus,
  onClose,
}: {
  projectId: string;
  sprint: ApiSprint;
  facts: SprintLineFacts;
  events: readonly ScopeChangeEvent[];
  asOf?: number;
  focus: 'none' | 'card' | 'scope';
  onClose: () => void;
}) {
  const headingId = useId();
  const scopeId = useId();
  const { formatInstantTime } = useUserDateFormat();
  const root = useRef<HTMLDivElement>(null);
  const scopeHeading = useRef<HTMLHeadingElement>(null);
  const counts = scopeCounts(events);
  const rows = events.filter((e) => e.kind !== 'slip' && e.status !== 'reverted');
  const scopeShown = rows.length > 0;
  const seated = useRef(false);
  useEffect(() => {
    // Once, on open: rows arriving later must not pull focus back.
    if (focus === 'none' || seated.current) return;
    seated.current = focus === 'card' || scopeHeading.current !== null;
    if (focus === 'scope' && scopeHeading.current) scopeHeading.current.focus();
    else root.current?.querySelector<HTMLElement>('button')?.focus();
  }, [focus, scopeShown]);
  const committed =
    facts.unit === 'pts' ? sprint.committed_points : (sprint.committed_task_count ?? null);
  const state =
    sprint.state === 'ACTIVE'
      ? { glyph: '▶', word: 'Active' }
      : sprint.state === 'PLANNED'
        ? { glyph: '○', word: 'Planned' }
        : { glyph: '✓', word: 'Closed' };
  return (
    <div ref={root} className="flex flex-col gap-3 p-4 text-sm text-p1-text-1">
      <div className="flex items-center gap-2">
        <h2 id={headingId} className="m-0 min-w-0 truncate text-base font-semibold">
          {sprint.name}
        </h2>
        <span className="inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full border border-p1-hairline bg-p1-surface-2 px-2 text-xs font-medium text-p1-text-2">
          <span aria-hidden="true">{state.glyph}</span>
          {state.word}
        </span>
        <button
          type="button"
          aria-label={`Close ${sprint.name} details`}
          onClick={onClose}
          className={`ml-auto inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md hover:bg-p1-surface-2 max-md:h-11 max-md:w-11 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 ${FOCUS_RING}`}
        >
          <span aria-hidden="true">✕</span>
        </button>
      </div>
      <p className="m-0 break-words">
        <span className="font-semibold">Goal</span>{' '}
        {sprint.goal ? sprint.goal : <span className="text-p1-text-2">Not set</span>}
      </p>
      <dl className="m-0 grid grid-cols-3 gap-2">
        {[
          ['Committed', committed == null ? 'Not started' : `${committed} ${facts.unit}`],
          ['Done', `${facts.done} ${facts.unit}`],
          ['Ends', fmtUtcShort(sprint.finish_date)],
        ].map(([term, value]) => (
          <div key={term} className="min-w-0">
            <dt className="text-xs text-p1-text-2">{term}</dt>
            <dd className="m-0 font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="m-0 text-xs text-p1-text-2">
        {[
          committed == null ? null : `Committed ${committed}`,
          `now ${facts.total}`,
          counts.pending > 0 ? `${counts.pending} pending` : null,
          asOf ? `as of ${formatInstantTime(new Date(asOf).toISOString())}` : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {scopeShown && (
        <section aria-labelledby={scopeId} className="border-t border-p1-hairline pt-3">
          <h3
            id={scopeId}
            ref={scopeHeading}
            tabIndex={-1}
            className={`m-0 mb-1 rounded text-xs font-semibold text-p1-text-2 ${FOCUS_RING}`}
          >
            Scope changes
          </h3>
          <ScopeRows
            projectId={projectId}
            sprintId={sprint.id}
            unit={facts.unit}
            rows={rows}
            onDecided={() => scopeHeading.current?.focus()}
          />
        </section>
      )}
    </div>
  );
}

const STATUS_WORD: Partial<Record<ScopeChangeEvent['status'], string>> = {
  accepted: '✓ Accepted',
  rejected: '⊘ Rejected',
};

function ScopeRows({
  projectId,
  sprintId,
  unit,
  rows,
  onDecided,
}: {
  projectId: string;
  sprintId: string;
  unit: SprintLineFacts['unit'];
  rows: readonly ScopeChangeEvent[];
  /** The row's buttons are about to go, so focus needs somewhere to land. */
  onDecided: () => void;
}) {
  const canDecide = useCanManageScope(projectId);
  const { acceptOne, rejectOne } = useScopeChangeActions(projectId, sprintId);
  const { confirmAccepted, confirmRejectedWithUndo } = useScopeDecisionFeedback(
    projectId,
    sprintId,
  );
  const busy = acceptOne.isPending || rejectOne.isPending;
  return (
    <ul className="m-0 flex flex-col p-0">
      {rows.map((e) => {
        const removal = e.kind === 'removal';
        const points = removal ? (e.points ?? null) : (e.story_points ?? e.points ?? null);
        const facts = [
          unit === 'pts' && points != null ? `${points} ${points === 1 ? 'pt' : 'pts'}` : null,
          e.added_by_name || null,
          fmtUtcShort(localDateIso(new Date(e.added_at))),
        ].filter(Boolean);
        const pending = !removal && e.status === 'pending';
        const decision = scopeDecisionLabel(e);
        return (
          <li key={e.id} className="list-none border-t border-p1-hairline py-2 first:border-t-0">
            <p className="m-0 break-words">
              {removal && 'Removed · '}
              {!removal && e.task_qualified_id && (
                <span className="text-p1-text-2">{e.task_qualified_id} </span>
              )}
              {[e.item_name, ...facts].join(' · ')}
            </p>
            {!removal && (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <span className="text-xs text-p1-text-2">
                  {pending ? '◌ Pending' : STATUS_WORD[e.status]}
                </span>
                {decision && <span className="text-xs text-p1-text-2">{decision}</span>}
                {pending && canDecide && (
                  <span className="ml-auto flex gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      className={PAGE_BUTTON}
                      disabled={busy}
                      aria-label={`Reject ${e.item_name}`}
                      onClick={() =>
                        rejectOne.mutate(e.id, {
                          onSuccess: (row) => {
                            confirmRejectedWithUndo(row.task, e.item_name);
                            onDecided();
                          },
                        })
                      }
                    >
                      Reject
                    </Button>
                    <Button
                      size="sm"
                      className={PAGE_BUTTON}
                      disabled={busy}
                      aria-label={`Accept ${e.item_name}`}
                      onClick={() =>
                        acceptOne.mutate(e.id, {
                          onSuccess: () => {
                            confirmAccepted(e.item_name);
                            onDecided();
                          },
                        })
                      }
                    >
                      Accept
                    </Button>
                  </span>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
