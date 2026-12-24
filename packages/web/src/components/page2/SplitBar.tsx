/** One named share of the bar. */
export interface SplitBarShare {
  /** What the share is, printed in the text line: "This project", a project's name. */
  label: string;
  /**
   * Percent, as the server sent it. Null when the reader may not see the figure: the
   * text says "withheld", and the bar marks that something is there without giving it a
   * size. Never pass 0 for a withheld share.
   */
  pct: number | null;
  tone: 'this' | 'other' | 'time_off' | 'unbooked';
}

export type SplitBarProps =
  | {
      /** Percent of the person's capacity booked on this project. */
      thisProject: number;
      /** Percent booked on other projects. */
      otherProjects: number;
      /** Percent not booked. Passed in, never derived here. */
      unbooked: number;
      shares?: undefined;
    }
  | {
      /** Every share by name, for a caller that can say which project each one is. */
      shares: readonly SplitBarShare[];
    };

const hatch = (gap: number) =>
  `repeating-linear-gradient(45deg, var(--hatch-limited-view) 0 2px, transparent 2px ${gap}px)`;

const FILL: Record<SplitBarShare['tone'], string> = {
  this: 'bg-p1-text-1 forced-colors:bg-[CanvasText]',
  other: 'bg-p1-load-3 forced-colors:bg-[GrayText]',
  time_off: 'bg-p1-surface-3 forced-colors:bg-[ButtonFace]',
  unbooked: '',
};

function toShares(props: SplitBarProps): readonly SplitBarShare[] {
  if (props.shares) return props.shares;
  return [
    { label: 'This project', pct: props.thisProject, tone: 'this' },
    { label: 'Other projects', pct: props.otherProjects, tone: 'other' },
    { label: 'Unbooked', pct: props.unbooked, tone: 'unbooked' },
  ];
}

/**
 * Pass 3 split bar (#4802): this project in ink, other projects in load-3,
 * unbooked in a hatch. The text line under it names every share, so the bar is
 * `aria-hidden` and never the only signal. When the shares total more than 100
 * (over-booked) the segments scale to that total; the printed numbers do not.
 */
export function SplitBar(props: SplitBarProps) {
  const shares = toShares(props);
  const total = Math.max(
    100,
    shares.reduce((sum, share) => sum + (share.pct ?? 0), 0),
  );
  return (
    <div className="flex flex-col gap-1">
      <div
        aria-hidden="true"
        className="flex h-3 w-full overflow-hidden rounded-sm border border-p1-hairline-strong bg-p1-surface-1"
      >
        {shares.map((share, i) =>
          share.pct === null ? (
            <span
              key={`${share.label}-${i}`}
              data-segment="withheld"
              className="h-full w-3 shrink-0 border-l border-p1-hairline-strong"
              style={{ backgroundImage: hatch(4) }}
            />
          ) : (
            <span
              key={`${share.label}-${i}`}
              data-segment={share.tone}
              className={`h-full border-r border-p1-surface-1 last:border-r-0 ${FILL[share.tone]}`}
              style={{
                width: `${(Math.max(0, share.pct) / total) * 100}%`,
                ...(share.tone === 'unbooked' && { backgroundImage: hatch(6) }),
              }}
            />
          ),
        )}
      </div>
      <p className="break-words text-xs text-p1-text-2">
        {shares
          .map((s) => (s.pct === null ? `${s.label} withheld` : `${s.label} ${s.pct}%`))
          .join(' · ')}
      </p>
    </div>
  );
}
