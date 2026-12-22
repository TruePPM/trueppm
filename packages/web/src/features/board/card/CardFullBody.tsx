import { useContext, useEffect, useRef, useState } from 'react';
import type { Task } from '@/types';
import type { EstimationScale } from '@/api/types';
import { formatRelative } from '@/lib/formatRelative';
import { baselineFinishVariance } from '@/lib/baselineFinishVariance';
import { NoteIcon } from '@/components/Icons';
import { formatStoryPoints, storyPointsUnit } from '@/lib/storyPoints';
import type { ProjectCustomField } from '@/hooks/useProjectCustomFields';
import { BoardProgressRing } from '../BoardProgressRing';
import { ReadinessChip } from '../ReadinessChip';
import { TypeBadge } from '@/features/project/backlog/components/TypeBadge';
import { CustomFieldMarks } from '../CustomFieldMarks';
import { PhaseColorContext } from '../phaseColors';
import { CardBadgeRow } from './CardBadgeRow';
import { CardHealthPeek } from './CardHealthPeek';
import { CardTitleButton } from './CardTitleButton';
import type { BoardCardView } from './useBoardCardView';
import { useLaneCrumb } from '../LaneCrumbContext';
import { useEpicName } from '../EpicNameContext';

/**
 * Identity meta row (issue 1230) — a stream/label color tag (keyed to the card's
 * epic, or its WBS phase parent when ungrouped), the visible short id, and a
 * story-points pill. Each element is independently guarded so the row only
 * renders when the card carries that datum. The color dot is decorative
 * (aria-hidden). When the parent epic's name is known the dot moves into an epic
 * chip beside that name, so the epic is never told by color alone (WCAG 1.4.1).
 */
function CardIdentityRow({
  task,
  estimationScale,
}: {
  task: Task;
  estimationScale: EstimationScale;
}) {
  const streamKey = task.parentEpic ?? task.parentId ?? null;
  const colorFor = useContext(PhaseColorContext);
  const streamColor = streamKey ? colorFor(streamKey) : null;
  const epicName = useEpicName(task.parentEpic);
  // Prefer the project-qualified reference ("ENG-2026-T-8"), then the compact one
  // ("T-8"). Never the raw `shortId`: the stored value is zero-padded hex, so the
  // card used to read "0000000A" — an internal identifier leaking into the UI,
  // and not the project-code prefix Settings → General promises (#2430).
  const taskRef = task.qualifiedId ?? task.shortIdDisplay ?? null;
  if (streamColor === null && !taskRef && task.storyPoints == null) return null;
  return (
    <div className="flex items-center gap-1.5 mt-1 min-w-0">
      {epicName !== null && streamColor !== null ? (
        <span
          className="inline-flex items-center gap-1 min-w-0 px-1.5 py-px rounded-chip text-xs
                  bg-neutral-surface-sunken border border-neutral-border text-neutral-text-secondary"
          title={`Epic: ${epicName}`}
          data-testid="card-epic-chip"
        >
          <span
            className="inline-block w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: streamColor }}
            aria-hidden="true"
          />
          <span className="sr-only">Epic:</span>
          <span className="truncate max-w-[7rem]">{epicName}</span>
        </span>
      ) : (
        streamColor !== null && (
          <span
            className="inline-block w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: streamColor }}
            title="Stream"
            aria-hidden="true"
          />
        )
      )}
      {taskRef && (
        <span
          role="img"
          className="tppm-mono text-xs text-neutral-text-secondary truncate"
          aria-label={`Task reference ${taskRef}`}
        >
          {taskRef}
        </span>
      )}
      {task.storyPoints != null && (
        <span
          role="img"
          className="ml-auto shrink-0 inline-flex items-center px-1.5 py-px rounded-chip text-xs font-semibold tppm-mono
                  bg-neutral-surface-sunken border border-neutral-border text-neutral-text-secondary"
          aria-label={`${task.storyPoints} story point${task.storyPoints === 1 ? '' : 's'}`}
        >
          {formatStoryPoints(task.storyPoints, estimationScale)}
          {storyPointsUnit(task.storyPoints, estimationScale)}
        </span>
      )}
    </div>
  );
}

/**
 * Notes freshness (ADR-0143, issue 740): when the task has a note, show how
 * recently the last one landed — a lightweight signal that there's a
 * why/decision record worth opening, without crowding compact cards.
 */
function NotesFreshness({ latestNoteAt }: { latestNoteAt: string | null | undefined }) {
  if (!latestNoteAt) return null;
  const relative = formatRelative(new Date(latestNoteAt));
  return (
    <div
      role="group"
      className="mt-1 inline-flex items-center gap-0.5 text-xs text-neutral-text-secondary"
      title={`Last note ${relative}`}
      aria-label={`Last note ${relative}`}
    >
      <NoteIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span className="tppm-mono">{relative}</span>
    </div>
  );
}

interface CardFullBodyProps {
  task: Task;
  view: BoardCardView;
  customFieldDefs?: ProjectCustomField[];
  overallocByResource?: Map<string, number>;
  onShowDeps?: (task: Task) => void;
  onShowRisks?: (task: Task) => void;
  onChainHoverEnter: () => void;
  onChainHoverLeave: () => void;
  /** Board-wide verdict from `readinessIsInformative` (#2430). */
  showReadiness?: boolean;
  /** The accept ✓ renders on this card, so the title must end before it (#4966). */
  reserveAccept?: boolean;
}

/**
 * Comfortable and detailed density body. Owns the worst-offender peek state
 * (issue 1305) because both the badge that toggles it and the chip panel it
 * reveals live inside this subtree — compact density has no peek.
 */
export function CardFullBody({
  task,
  view,
  customFieldDefs,
  overallocByResource,
  onShowDeps,
  onShowRisks,
  onChainHoverEnter,
  onChainHoverLeave,
  showReadiness = true,
  reserveAccept = false,
}: CardFullBodyProps) {
  // Worst-offender peek (issue 1305): on touch (no hover) the primary badge toggles
  // the full chip set open; `peekOpen` keeps it open after blur/un-hover. Desktop
  // hover/focus reveal it without this flag via group-hover.
  const [peekOpen, setPeekOpen] = useState(false);
  const signalBadgeRef = useRef<HTMLButtonElement>(null);

  // Escape collapses a tap-opened peek and returns focus to its badge (issue
  // 1305) — matching the overflow menu's Escape pattern.
  useEffect(() => {
    if (!peekOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPeekOpen(false);
        signalBadgeRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [peekOpen]);

  // 100%-complete nudge: the card claims done but the column says otherwise.
  const showNudge = task.progress === 100 && task.status !== 'COMPLETE';

  // The container this card actually sits in, when the lane above it names a
  // different (higher) one — see LaneCrumbContext.
  const laneCrumb = useLaneCrumb(task.id);

  return (
    <div className="pl-2.5 pr-2.5 pt-2.5 pb-2.5">
      {laneCrumb && (
        <div
          // Ends before the accept ✓ on a pending card, like the title row (web-rule 481).
          className={`mb-1 text-xs text-neutral-text-secondary truncate ${reserveAccept ? 'pr-[60px]' : ''}`}
          // Not aria-hidden: "which phase is this in" is the whole point of the
          // crumb, and it is the one fact the lane header cannot carry for a
          // card that lives below it.
          title={`In ${laneCrumb}`}
        >
          {laneCrumb} <span aria-hidden="true">&#9656;</span>
        </div>
      )}
      {/* Readiness chip — top-left (issue 179). Suppressed board-wide when every
          visible card shares one readiness value: a chip true of everything on
          screen conveys nothing, and it costs a line of the card's scarcest
          resource (#2430). */}
      {task.readiness && showReadiness && (
        <div className="mb-1.5">
          <ReadinessChip readiness={task.readiness} />
        </div>
      )}

      {/* Tech-debt badge (ADR-0178, issue 1076) — debt is the one type surfaced on
          the card face so a team can see remediation work at a glance; other
          types stay unbadged to keep the board calm. Neutral pill, word carries
          the meaning (rule 12). */}
      {task.taskType === 'tech_debt' && (
        <div className="mb-1.5">
          <TypeBadge type="tech_debt" />
        </div>
      )}

      {/* Priority rank — top-right, below the ··· menu. Hidden while the accept ✓
          renders: it sits under it, so tapping the label would accept (web-rule 481). */}
      {task.priorityRank !== undefined && !reserveAccept && (
        <span
          className="absolute top-2 right-8 text-xs text-neutral-text-disabled"
          aria-hidden="true"
        >
          #{task.priorityRank}
        </span>
      )}

      {/* Task name row. A pending card ends the title before the accept ✓ and its
          pad, or a tap on the end of a long title accepts the task (web-rule 481). */}
      <div className={`flex items-center gap-1.5 ${reserveAccept ? 'pr-[60px]' : 'pr-6'} min-w-0`}>
        {!view.isIdea && (
          <BoardProgressRing
            progress={view.effectiveProgress}
            isCritical={view.showCriticalState}
            isStalled={view.isStalled}
          />
        )}
        {/* The title is the card's single tab stop and its open-detail control
            (#2618) — see CardTitleButton. */}
        <CardTitleButton
          task={task}
          view={view}
          // line-clamp-2 (not truncate): comfortable/detailed cards wrap the
          // title to a second row so longer task names stay readable without
          // opening the card (issue #1924). Compact density keeps its
          // single-line bar.
          className="text-xs font-medium line-clamp-2 min-w-0"
        />
      </div>

      <CardIdentityRow task={task} estimationScale={view.estimationScale} />

      <CardBadgeRow
        task={task}
        view={view}
        overallocByResource={overallocByResource}
        peekOpen={peekOpen}
        onTogglePeek={() => setPeekOpen((v) => !v)}
        signalBadgeRef={signalBadgeRef}
        onShowDeps={onShowDeps}
        onShowRisks={onShowRisks}
        onChainHoverEnter={onChainHoverEnter}
        onChainHoverLeave={onChainHoverLeave}
      />

      {/* Custom fields (#2144, web-rule 271) — lowest priority, last, hairline above.
          Comfortable: ≤3 inline + "+N more" peek; detailed: all inline. Empty → nothing. */}
      {customFieldDefs && customFieldDefs.length > 0 && (
        <CustomFieldMarks
          fields={customFieldDefs}
          values={task.customFields}
          density={view.isDetailed ? 'detailed' : 'comfortable'}
        />
      )}

      {/* Entry stamp — comfortable: only when non-empty; detailed: always when available */}
      {view.stampText && (
        <div
          className={[
            'text-xs mt-1',
            view.isStalled ? 'text-semantic-at-risk font-medium' : 'text-neutral-text-disabled',
          ].join(' ')}
        >
          {view.stampText}
        </div>
      )}

      <NotesFreshness latestNoteAt={task.latestNoteAt} />

      <CardHealthPeek
        task={task}
        view={view}
        baselineVarianceDays={baselineFinishVariance(task)}
        peekOpen={peekOpen}
      />
      {/* end health-chip peek (issue 1305) */}

      {/* 100%-complete nudge */}
      {showNudge && (
        <div className="text-xs text-brand-primary mt-1 font-medium">Move to Done?</div>
      )}
    </div>
  );
}
