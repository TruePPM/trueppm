import { createContext, useContext } from 'react';
import type { EstimationScale } from '@/api/types';
import type { ProjectCustomField } from '@/hooks/useProjectCustomFields';
import { baselineFinishVariance } from '@/lib/baselineFinishVariance';
import { formatRelative } from '@/lib/formatRelative';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { formatStoryPoints, storyPointsUnit } from '@/lib/storyPoints';
import { isTaskScheduled } from '@/lib/task';
import { severityRagBand } from '@/hooks/useTaskDependencies';
import type { Task, TaskReadiness, TaskStatus } from '@/types';
import { dueWindowsOf } from '../boardFacets';
import { entryStamp } from '../card/cardFormat';
import { NEAR_CRITICAL_FLOAT_DAYS } from './board2Model';

/** What the board as a whole knows that a single card needs in order to draw itself. */
export interface BoardCardContext {
  estimationScale: EstimationScale;
  /** Epic id to name. Empty when the lanes already name the epic. */
  epicNames: ReadonlyMap<string, string>;
  /** Task id to (resource id to peak load factor over 1). `Infinity` is "no capacity". */
  overalloc: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** The fields marked "Show on card", in order. Empty when the person has muted them. */
  customFields: ProjectCustomField[];
  /** False when every card shares one readiness, which would say nothing about any of them. */
  showReadiness: boolean;
  showSpi: boolean;
  /** Days a card may sit in each column before it counts as aging. */
  ageLimitDays: Partial<Record<TaskStatus, number>>;
}

export const EMPTY_CARD_CONTEXT: BoardCardContext = {
  estimationScale: 'fibonacci',
  epicNames: new Map(),
  overalloc: new Map(),
  customFields: [],
  showReadiness: false,
  showSpi: false,
  ageLimitDays: {},
};

/** A context, not props: the card sits under lane and cell renderers that do not care. */
export const BoardCardContextValue = createContext<BoardCardContext>(EMPTY_CARD_CONTEXT);

export const useBoardCardContext = () => useContext(BoardCardContextValue);

export interface CardFact {
  key: string;
  text: string;
  /** Something to watch: drawn amber behind a glyph, never by color alone. */
  watch?: boolean;
}

const READINESS_WORD: Record<TaskReadiness, string> = {
  idea: 'Idea',
  estimated: 'Estimated',
  ready: 'Ready',
  baselined: 'Baselined',
};

const RISK_WORD = { red: 'high', amber: 'medium', green: 'low' } as const;

const SPI_WORD = { on_track: 'on track', at_risk: 'at risk', behind: 'behind schedule' } as const;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Facts about the plan and the work left. A finished card has none worth a line. */
function openFacts(t: Task, ctx: BoardCardContext, now: Date): CardFact[] {
  const facts: CardFact[] = [];
  // CPM dates every task with a duration; only a committed one has a date to be held to.
  const scheduled = isTaskScheduled(t);
  if (scheduled && t.finish) {
    const overdue = dueWindowsOf(t, now).has('overdue');
    facts.push({
      key: 'due',
      text: `${overdue ? 'Overdue, was due' : 'Due'} ${fmtUtcShort(t.finish)}`,
      watch: overdue,
    });
  }
  if (t.progress > 0) facts.push({ key: 'progress', text: `${t.progress}% done` });

  // CPM leaves backlog rows out, so a backlog card's float is only what it last was.
  const float = t.status === 'BACKLOG' ? null : t.totalFloat;
  if (scheduled && float != null && float < 0) {
    facts.push({ key: 'float', text: `${-float} wd behind its deadline`, watch: true });
  } else if (scheduled && !t.isCritical && float != null && float > NEAR_CRITICAL_FLOAT_DAYS) {
    // At or under the threshold the near-critical chip already states the number.
    facts.push({ key: 'float', text: `${float} wd float` });
  }
  const variance = baselineFinishVariance(t);
  if (variance) {
    facts.push({
      key: 'baseline',
      text: `${Math.abs(variance)} cal d ${variance > 0 ? 'later' : 'earlier'} than baseline`,
      watch: variance > 0,
    });
  }

  const { isStalled, daysAgo } = entryStamp(t);
  const limit = ctx.ageLimitDays[t.status];
  const aging = daysAgo !== null && limit !== undefined && daysAgo > limit;
  if (daysAgo !== null && (aging || isStalled)) {
    const why = aging ? `, limit ${limit}d` : ', stalled';
    facts.push({
      key: 'aging',
      text: `${daysAgo}d in this column${why}`,
      watch: true,
    });
  }
  if (ctx.showSpi && t.spi != null) {
    const band = t.spiBand ? `, ${SPI_WORD[t.spiBand]}` : '';
    facts.push({
      key: 'spi',
      text: `SPI ${t.spi.toFixed(2)}${band}`,
      watch: t.spiBand === 'at_risk' || t.spiBand === 'behind',
    });
  }
  if (t.predecessorCount) {
    facts.push({ key: 'deps', text: count(t.predecessorCount, 'dependency', 'dependencies') });
  }
  const severity = severityRagBand(t.linkedRisksMaxSeverity);
  if (t.linkedRisksCount && severity) {
    facts.push({
      key: 'risks',
      text: `${count(t.linkedRisksCount, 'risk', 'risks')}, ${RISK_WORD[severity]}`,
      watch: severity === 'red',
    });
  }
  if (ctx.showReadiness && t.readiness) {
    facts.push({ key: 'readiness', text: READINESS_WORD[t.readiness] });
  }
  return facts;
}

/**
 * The quiet facts under a Comfortable card's title, in reading order: what it is, when it
 * is due, what to watch, then the rest. A fact the task does not carry is left out, so a
 * plain card stays its title, its ID and its owner.
 */
export function cardFacts(t: Task, ctx: BoardCardContext, now: Date = new Date()): CardFact[] {
  const facts: CardFact[] = [];
  const id = t.qualifiedId ?? t.shortIdDisplay;
  if (id) facts.push({ key: 'id', text: id });
  if (t.storyPoints != null) {
    facts.push({
      key: 'points',
      text:
        formatStoryPoints(t.storyPoints, ctx.estimationScale) +
        storyPointsUnit(t.storyPoints, ctx.estimationScale),
    });
  }
  if (t.priorityRank != null) facts.push({ key: 'priority', text: `Priority #${t.priorityRank}` });
  if (t.taskType === 'tech_debt') facts.push({ key: 'debt', text: 'Tech debt' });
  if (t.status !== 'COMPLETE') facts.push(...openFacts(t, ctx, now));
  if (t.latestNoteAt) {
    facts.push({ key: 'note', text: `Note ${formatRelative(new Date(t.latestNoteAt))}` });
  }
  return facts;
}
