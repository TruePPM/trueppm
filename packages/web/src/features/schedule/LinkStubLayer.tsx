import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { Task, TaskLink } from '@/types';
import type { BaselineDates, BaselineMoves } from './engine/GanttRenderer';
import type { GanttEngine, GanttScaleData } from './engine';
import { planLinkStubs, STUB_COARSE_PX, STUB_PX, type LinkStub, type StubGroup } from './linkStubs';
import { useIsCoarsePointer } from '@/hooks/useIsCoarsePointer';
import { useRowViewport } from './useRowViewport';
import { linkDrawnAt, useCountedSelection, type OutlineSelection } from './useScheduleDensity';

/** What the host hands the aids for finding your way round a large plan. */
export interface LinkStubHost {
  /** The reader has dependency links switched on. */
  linksVisible: boolean;
  engine: GanttEngine | null;
  outline: OutlineSelection;
  showAll: boolean;
  /** The drawn baseline's dates while its marks are on, so stubs stay off them. */
  baselineDates?: ReadonlyMap<string, BaselineDates> | null;
  /** Which of those dates the chart marks; see `baselineMarkDays`. */
  baselineMoves?: BaselineMoves | null;
  /** Scrolls to the task, at `date` if given, and moves focus to its row. */
  onGoTo: (task: Task, date?: string) => void;
}

/** The host's inputs, or null on shell v1, which has none of these. */
export function useLinkStubHost(
  host: LinkStubHost & {
    shellV2: boolean;
    /** Null while the baseline marks are off, so their dates move no stub. */
    drawnBaselineId: string | null;
  },
): LinkStubHost | null {
  const { shellV2, engine, outline, showAll, onGoTo, linksVisible, baselineMoves } = host;
  const baselineDates = host.drawnBaselineId !== null ? host.baselineDates : null;
  return useMemo(
    () =>
      shellV2
        ? { engine, outline, showAll, onGoTo, linksVisible, baselineDates, baselineMoves }
        : null,
    [shellV2, engine, outline, showAll, onGoTo, linksVisible, baselineDates, baselineMoves],
  );
}

interface Props extends Omit<LinkStubHost, 'linksVisible'> {
  tasks: readonly Task[];
  links: readonly TaskLink[];
  scales: GanttScaleData | null;
  canvasScrollRef: RefObject<HTMLDivElement | null>;
}

const STUB_CLASS =
  'pointer-events-auto flex h-6 [@media(pointer:coarse)]:h-full items-center gap-1 rounded-chip border border-neutral-border ' +
  'bg-neutral-surface px-1 text-xs text-neutral-text-secondary hover:text-neutral-text-primary ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary';

const arrow = (side: StubGroup['side']) => (side === 'out' ? '→' : '←');

/** "4 Handover, Oct 4: follows 3.1 Foundation. Go there" */
function stubName(stub: LinkStub, side: StubGroup['side']): string {
  const verb = side === 'out' ? 'follows' : 'leads to';
  return `${stub.label}: ${verb} ${stub.near.name}. Go there`;
}

/**
 * Short stubs in place of links that run for more than two screens (ADR-1485). A line that
 * long shows neither of its ends, so each end gets a button that names the other one and
 * goes there.
 *
 * One Tab stop for the lot, moved by the arrow keys: a dense plan would otherwise put
 * dozens of stops between the chart and what follows it. The buttons sit in the chart's
 * scrolled content, so panning moves them without a render.
 */
export function LinkStubLayer({
  engine,
  outline,
  showAll,
  onGoTo,
  baselineDates,
  baselineMoves,
  tasks,
  links,
  scales,
  canvasScrollRef,
}: Props) {
  const viewport = useRowViewport(canvasScrollRef, engine);
  const { rowHeight, headerHeight } = viewport;
  const selected = useCountedSelection(engine, outline);
  const stubPx = useIsCoarsePointer() ? STUB_COARSE_PX : STUB_PX;
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const plan = useMemo(
    () =>
      planLinkStubs({
        tasks,
        links,
        scales,
        viewportPx: viewport.width,
        drawn: linkDrawnAt({ tasks, links, scales, selected, showAll }),
        stubPx,
        open,
        baselineDates,
        baselineMoves,
      }),
    [
      tasks,
      links,
      scales,
      viewport.width,
      selected,
      showAll,
      stubPx,
      open,
      baselineDates,
      baselineMoves,
    ],
  );
  useEffect(() => {
    engine?.setLinkStubs(plan);
    return () => engine?.setLinkStubs(null);
  }, [engine, plan]);

  const [stop, setStop] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // The count button goes away when it opens, so focus moves to the first stub it held.
  const focusFirstOf = useRef<string | null>(null);
  useEffect(() => {
    if (!focusFirstOf.current) return;
    root.current?.querySelector<HTMLElement>(`[data-stub="${focusFirstOf.current}"]`)?.focus();
    focusFirstOf.current = null;
  }, [open]);
  const shown = plan.groups.filter((g) => g.row >= viewport.first && g.row <= viewport.last);
  if (shown.length === 0) return null;
  const ids = shown.flatMap((g) =>
    g.bundled ? [g.key] : g.stubs.map((s) => `${g.side}:${s.linkId}`),
  );
  const tabStop = stop !== null && ids.includes(stop) ? stop : ids[0];

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    const buttons = [...(root.current?.querySelectorAll('button') ?? [])];
    const at = buttons.findIndex((b) => b === document.activeElement);
    buttons[Math.min(buttons.length - 1, Math.max(0, at + step))]?.focus();
  };

  return (
    <div
      ref={root}
      role="toolbar"
      aria-label="Links to tasks off screen"
      data-testid="schedule-link-stubs"
      onKeyDown={onKeyDown}
      className="pointer-events-none absolute left-0 top-0 z-[5]"
    >
      {shown.map((g) => (
        <div
          key={g.key}
          className="absolute flex items-center"
          style={{ top: headerHeight + g.row * rowHeight, left: g.left, height: rowHeight }}
        >
          {g.bundled ? (
            <button
              type="button"
              className={STUB_CLASS}
              style={{ width: g.width }}
              tabIndex={tabStop === g.key ? 0 : -1}
              onFocus={() => setStop(g.key)}
              aria-expanded={false}
              aria-label={`×${g.stubs.length} links ${g.side === 'out' ? 'from' : 'into'} ${g.near.name} run off screen. Show each`}
              onClick={() => {
                setOpen((prev) => new Set(prev).add(g.key));
                focusFirstOf.current = `${g.side}:${g.stubs[0].linkId}`;
              }}
            >
              <span aria-hidden="true">{arrow(g.side)}</span>×{g.stubs.length}
            </button>
          ) : (
            g.stubs.map((s) => {
              const id = `${g.side}:${s.linkId}`;
              const labeled = g.stubs.length === 1;
              return (
                <button
                  key={s.linkId}
                  data-stub={id}
                  type="button"
                  className={STUB_CLASS}
                  style={{ width: labeled ? g.width : stubPx }}
                  tabIndex={tabStop === id ? 0 : -1}
                  onFocus={() => setStop(id)}
                  title={s.label}
                  aria-label={stubName(s, g.side)}
                  onClick={() => onGoTo(s.far, s.date)}
                >
                  <span aria-hidden="true">{arrow(g.side)}</span>
                  {labeled && <span className="truncate">{s.label}</span>}
                </button>
              );
            })
          )}
        </div>
      ))}
    </div>
  );
}
