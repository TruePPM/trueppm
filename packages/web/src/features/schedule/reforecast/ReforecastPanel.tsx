import { useContext, useMemo } from 'react';
import { CloseIcon } from '@/components/Icons';
import type { Task } from '@/types';
import { orderByCausalChain, summarizeCausalChain, type ChainLink } from './causalChain';
import type { ReconcileEntries, UnitemizedRun } from '../reconcile/reconcileState';
import { unitemizedRunSentence } from '../reconcile/reconcileCopy';
import { LinksStateContext } from '../linksState';

interface Props {
  entries: ReconcileEntries;
  /**
   * A CPM run too large to ship as a delta (#3158). Known only by its count, so
   * it renders as one statement — never as per-task rows the client cannot know.
   */
  unitemizedRun?: UnitemizedRun | null;
  links: readonly ChainLink[];
  tasks: readonly Task[];
  /** Deterministic CPM finish, formatted. */
  cpmFinish: string | null;
  /** P80 from the last Monte Carlo run, formatted. `null` when none has run. */
  p80: string | null;
  onDismiss: () => void;
}

/**
 * What moved, and why (#2965).
 *
 * The per-row markers (#2725) already tell a planner *that* a date changed. This
 * answers the question they actually have next: is this twelve problems, or one
 * problem and eleven consequences? A flat list cannot distinguish those, and they
 * call for completely different responses.
 *
 * Rows are ordered by causal chain — causes first, each consequence naming the
 * change that pushed it and indented under it.
 *
 * **The two finish numbers are shown together, always.** A deterministic CPM
 * date on its own reads as a promise; a P80 on its own hides the critical path.
 * The engine computes both, so presenting either alone is a choice to withhold
 * half of what is known.
 */
export function ReforecastPanel({
  entries,
  unitemizedRun = null,
  links,
  tasks,
  cpmFinish,
  p80,
  onDismiss,
}: Props) {
  // Without the links, `links` is empty for want of them, so no row can be called
  // independent or a consequence: the panel lists what moved and no cause (#3382).
  const linksState = useContext(LinksStateContext);
  const causesKnown = linksState === 'ready';
  const rows = useMemo(() => {
    // `diverged` AND `cascade` (#3041). Before this, a row only reached the panel
    // if it had held an open client preview — i.e. if THIS user had just written
    // it — so the panel that exists to explain a cascade could show every row
    // except the cascade. A cascade entry carries no `taskName` (the delta path
    // has no name to give), so it is resolved from `tasks` here.
    const nameById = new Map(tasks.map((t) => [t.id, t.name]));
    const moved = Object.values(entries)
      .filter((e) => e.status === 'diverged' || e.status === 'cascade')
      .map((e) => ({ taskId: e.taskId, taskName: e.taskName || (nameById.get(e.taskId) ?? '') }));
    // One row per task: a task whose start AND finish both moved is one change
    // to a planner, not two.
    const seen = new Set<string>();
    const unique = moved.filter((m) => !seen.has(m.taskId) && seen.add(m.taskId));
    return orderByCausalChain(unique, links, tasks);
  }, [entries, links, tasks]);

  // A truncated run with no itemizable rows still opens the panel (#3158).
  // Before this, the largest cascades — the runs a planner most needs explained
  // — returned null here and the panel simply was not there.
  if (rows.length === 0 && !unitemizedRun) return null;

  const dateCount = rows.length === 1 ? '1 date' : `${rows.length} dates`;
  const summary = causesKnown ? summarizeCausalChain(rows) : `${dateCount} changed.`;

  return (
    <section
      aria-label="What moved and why"
      className="border-t border-neutral-border bg-neutral-surface-raised flex-shrink-0"
    >
      <div className="flex items-center gap-3 px-4 py-2 border-b border-neutral-border">
        <span className="text-[13px] font-semibold text-neutral-text-primary">
          {/* With a run present the causal summary would undercount — it covers
              only the rows that could be itemized — so the header says the list
              is partial and the summary moves above the list as "Listed below". */}
          {unitemizedRun
            ? rows.length > 0
              ? 'Not every change can be listed.'
              : unitemizedRun.source === 'reloaded'
                ? 'Some changes are not listed.'
                : 'Too many changes to list.'
            : summary}
        </span>

        {/* Both numbers, never one. */}
        <span className="flex items-center gap-2 text-xs text-neutral-text-secondary">
          {cpmFinish && (
            <span>
              Finish <span className="tppm-mono text-neutral-text-primary">{cpmFinish}</span>
            </span>
          )}
          {p80 ? (
            <span>
              P80 <span className="tppm-mono text-neutral-text-primary">{p80}</span>
            </span>
          ) : (
            // Says why the second number is absent rather than showing one date
            // as though it were the whole answer.
            <span>P80 — no forecast run yet</span>
          )}
        </span>

        <span className="flex-1" />
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="shrink-0 text-neutral-text-secondary hover:text-neutral-text-primary
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded-control"
        >
          <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {unitemizedRun && (
        // One statement, not rows: the truncated frame carried a count and
        // nothing per-task, so listing tasks or naming a driver here would be
        // invented (ADR-0784 §D5). It makes no claim that the dates on screen
        // are already current: the re-fetch is debounced, paginated, and can
        // fail, and this renders before it lands.
        <p
          data-testid="reforecast-unitemized"
          className="px-4 py-1.5 text-xs text-neutral-text-secondary"
        >
          {unitemizedRunSentence(unitemizedRun.count, unitemizedRun.source)} The cause of each
          change is not shown.
        </p>
      )}

      {unitemizedRun && rows.length > 0 && (
        <p
          data-testid="reforecast-listed-summary"
          className="px-4 pt-1 text-xs text-neutral-text-secondary"
        >
          Listed below: {summary}
        </p>
      )}

      {!causesKnown && rows.length > 0 && (
        <p className="px-4 pt-1 text-xs text-neutral-text-secondary">
          {linksState === 'error' ? 'Dependencies couldn’t load' : 'Dependencies are not loaded yet'}
          , so causes are not shown.
        </p>
      )}

      {rows.length > 0 && (
        <ol className="max-h-[220px] overflow-y-auto py-1">
          {rows.map((row) => (
            <li
              key={row.taskId}
              className="flex items-baseline gap-2 px-4 py-1 text-xs"
              // Indent by depth so a chain reads as a chain. Capped: past three
              // levels the indent stops carrying meaning and starts eating width.
              style={{ paddingLeft: 16 + Math.min(row.depth, 3) * 14 }}
            >
              <span className="text-neutral-text-primary">{row.taskName || 'Untitled'}</span>
              {!causesKnown ? null : row.driverName ? (
                <span className="text-neutral-text-secondary">
                  moved because <span className="text-neutral-text-primary">{row.driverName}</span>{' '}
                  moved
                </span>
              ) : (
                // The rows worth reading. Named plainly rather than left blank,
                // because "no driver" is the finding, not missing data.
                <span className="text-neutral-text-secondary">changed on its own</span>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
