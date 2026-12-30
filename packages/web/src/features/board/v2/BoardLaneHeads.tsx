import { DefinitionTip } from '@/components/page2/DefinitionTip';
import type { BoardTrack } from '../statusLanes';
import type { LaneHead } from './boardLanes';

const LANE_WIP_DEFINITION =
  'Work-in-progress limit for this lane, on top of any limit on its column. It is advisory; a card can still be dropped over it.';

/**
 * A lane's name, its card count and its own WIP limit. In a narrow lane "over limit" is
 * read out but not drawn, so the name keeps the room; ▲ and the numbers still say it.
 */
function LaneFacts({
  head,
  showWip,
  narrow = false,
}: {
  head: LaneHead;
  showWip: boolean;
  /** Inside a `container-type: inline-size` box that may be down at the column floor. */
  narrow?: boolean;
}) {
  const over = head.wip === 'over';
  return (
    <>
      <span className="truncate text-p1-text-1">
        <span className="sr-only">{head.columnLabel}, </span>
        {head.label}
      </span>
      <span role="img" aria-label={`${head.count} cards`}>
        {head.count}
      </span>
      {showWip && head.wipLimit != null && (
        <span
          className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap ${
            over ? 'font-semibold text-p1-risk-text' : head.wip === 'at' ? 'text-p1-risk-text' : ''
          }`}
        >
          <DefinitionTip
            term={`${over ? '▲ ' : ''}WIP ${head.count}/${head.wipLimit}`}
            definition={LANE_WIP_DEFINITION}
          />
          {over && (
            <span
              className={
                narrow ? 'sr-only shrink-0 [@container(min-width:200px)]:not-sr-only' : undefined
              }
            >
              over limit
            </span>
          )}
        </span>
      )}
    </>
  );
}

/**
 * Second tier of the column header, drawn only on a board that splits a column into named
 * lanes. Unsplit columns leave their cell empty so the tiers stay aligned.
 */
export function BoardLaneHeadRow({
  tracks,
  heads,
  showWip,
}: {
  tracks: readonly BoardTrack[];
  heads: readonly LaneHead[];
  showWip: boolean;
}) {
  if (heads.length === 0) return null;
  return tracks.map((t) => {
    const head = heads.find((h) => h.key === t.key);
    if (!head) return <div key={t.key} aria-hidden="true" />;
    return (
      <div
        key={t.key}
        data-testid={`board2-lanehead-${t.key}`}
        data-wip={head.wip}
        // The shared 44px tap pad is right on touch, where this row is 44px. For a mouse it
        // would lie over the column's own limit just above, so it is held to the row.
        className="flex h-[22px] min-w-0 items-center gap-1.5 border-t border-p1-hairline px-1 text-xs font-medium text-p1-text-2 [container-type:inline-size] [@media(pointer:coarse)]:h-11 [@media(pointer:fine)]:[&_button]:before:h-5"
      >
        <LaneFacts head={head} showWip={showWip} narrow />
      </div>
    );
  });
}

/** The phone's stand-in for the lane tier: the lanes of the status on screen. */
export function BoardPhoneLanes({
  heads,
  showWip,
}: {
  heads: readonly LaneHead[];
  showWip: boolean;
}) {
  if (heads.length === 0) return null;
  return (
    <ul aria-label="Lanes in this column" className="m-0 flex flex-wrap gap-x-5 p-0">
      {heads.map((head) => (
        <li
          key={head.key}
          data-testid={`board2-lanehead-${head.key}`}
          data-wip={head.wip}
          className="flex min-h-11 min-w-0 list-none items-center gap-1.5 text-xs text-p1-text-2"
        >
          <LaneFacts head={head} showWip={showWip} />
        </li>
      ))}
    </ul>
  );
}
