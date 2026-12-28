import { useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ChevronDownIcon, ChevronUpIcon } from '@/components/Icons';
import { toast } from '@/components/Toast';
import { useReorderPin } from '@/hooks/usePinReorder';
import { MAX_RAIL_PINS, type PinnedRow } from './workModel';

const FOCUS = 'focus:outline-none focus:ring-2 focus:ring-p1-focus focus:ring-inset';
const LINK_ROW = `flex h-11 items-center gap-2 rounded-md px-3 text-sm text-p1-text-2 no-underline hover:bg-p1-surface-2 hover:text-p1-text-1 ${FOCUS}`;
const MOVE = `flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-p1-text-2 hover:bg-p1-surface-2 hover:text-p1-text-1 aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent ${FOCUS}`;

type Direction = 'up' | 'down';

/**
 * The Work page's Pinned section and the one place pins are arranged (#2663, ADR-1740).
 *
 * Arranging is two buttons per row, not a drag: the same control serves touch, mouse and
 * keyboard. The pressed button keeps focus while its row moves. React may re-insert that
 * row's DOM node, which drops focus, so it is put back after the commit, and only when a
 * press asked for it (rule 280).
 */
export function PinnedSection({
  rows,
  searching,
  arranging: wantsArranging,
  onArrangingChange,
}: {
  rows: readonly PinnedRow[];
  searching: boolean;
  arranging: boolean;
  onArrangingChange: (next: boolean) => void;
}) {
  const reorder = useReorderPin();
  const [announcement, setAnnouncement] = useState('');
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const refocus = useRef<string | null>(null);

  useLayoutEffect(() => {
    const key = refocus.current;
    refocus.current = null;
    if (key) buttons.current.get(key)?.focus();
  }, [rows]);

  if (rows.length === 0) return null;
  // A search shows part of the list, where "up one" has no honest meaning.
  const canArrange = rows.length > 1 && !searching;
  const arranging = canArrange && wantsArranging;

  const move = (index: number, direction: Direction) => {
    const row = rows[index];
    const target = direction === 'up' ? index - 1 : index + 1;
    const neighbor = rows[target];
    if (!neighbor) {
      setAnnouncement(`${row.label} is already ${direction === 'up' ? 'first' : 'last'}.`);
      return;
    }
    if (!navigator.onLine) {
      toast.info("You're offline — pins can't be moved right now.");
      return;
    }
    refocus.current = `${row.id}:${direction}`;
    setAnnouncement(`${row.label} moved to position ${target + 1} of ${rows.length}.`);
    reorder.mutate(
      {
        id: row.id,
        name: row.label,
        anchor: direction === 'up' ? { before_id: neighbor.id } : { after_id: neighbor.id },
      },
      // The toast says it failed; do not leave "moved" as the last word.
      { onError: () => setAnnouncement('') },
    );
  };

  const moveButton = (row: PinnedRow, index: number, direction: Direction) => {
    const atEnd = direction === 'up' ? index === 0 : index === rows.length - 1;
    const Icon = direction === 'up' ? ChevronUpIcon : ChevronDownIcon;
    return (
      <button
        type="button"
        ref={(el) => {
          const key = `${row.id}:${direction}`;
          if (el) buttons.current.set(key, el);
          else buttons.current.delete(key);
        }}
        aria-label={`Move ${row.label} ${direction}`}
        // Not `disabled`: that would drop focus the moment a row reaches the end.
        aria-disabled={atEnd || undefined}
        onClick={() => move(index, direction)}
        className={MOVE}
      >
        <Icon className="h-4 w-4" aria-hidden="true" />
      </button>
    );
  };

  return (
    <section aria-labelledby="work-pinned">
      <div className="flex min-h-11 items-center justify-between gap-2 pt-1">
        <h2 id="work-pinned" className="px-3 text-xs font-medium text-p1-text-3">
          Pinned
        </h2>
        {canArrange && (
          <button
            type="button"
            aria-label={arranging ? 'Done arranging pins' : 'Arrange pins'}
            onClick={() => {
              setAnnouncement('');
              onArrangingChange(!arranging);
            }}
            className={`flex h-11 items-center rounded-md px-3 text-sm text-p1-text-2 hover:bg-p1-surface-2 hover:text-p1-text-1 ${FOCUS}`}
          >
            {arranging ? 'Done' : 'Arrange'}
          </button>
        )}
      </div>
      {arranging && rows.length > MAX_RAIL_PINS && (
        <p className="px-3 pb-1 text-xs text-p1-text-3">
          The first {MAX_RAIL_PINS} show in the sidebar.
        </p>
      )}
      <ul>
        {rows.map((row, index) =>
          arranging ? (
            <li key={row.key} className="flex h-11 items-center gap-1 pl-3 text-sm text-p1-text-1">
              <span className="min-w-0 flex-1 truncate" title={row.label}>
                {row.label}
              </span>
              {moveButton(row, index, 'up')}
              {moveButton(row, index, 'down')}
            </li>
          ) : (
            <li key={row.key}>
              <Link to={row.to} className={LINK_ROW}>
                <span className="truncate">{row.label}</span>
              </Link>
            </li>
          ),
        )}
      </ul>
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </section>
  );
}
