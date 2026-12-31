import { createContext, use, useEffect, useId, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { Button } from '@/components/Button';
import { Tooltip } from '@/components/Tooltip';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { ABBREVIATIONS } from '@/lib/abbreviations';
import { inboxCopyFor, type InboxCopy } from '../inboxCopy';
import { GROUP_LABEL, type BoardGroup } from './board2Model';
import { SORT_LABEL, type BoardSort } from './boardSort';

export type BoardDensity = 'comfortable' | 'compact';
export const DENSITY_LABEL: Record<BoardDensity, string> = {
  comfortable: 'Comfortable',
  compact: 'Compact',
};
const GROUPS: BoardGroup[] = ['phase', 'person', 'epic', 'none'];
const DENSITIES: BoardDensity[] = ['comfortable', 'compact'];
const SORTS: BoardSort[] = ['priority', 'start_date', 'percent_complete'];

/** Closes the toolbar menu an item sits in, returning focus to its button. */
export const MenuCloseContext = createContext<() => void>(() => undefined);

/** Radio items for a toolbar menu. Picking one closes the menu. */
function MenuRadios<T extends string>({
  options,
  labels,
  value,
  onPick,
}: {
  options: T[];
  labels: Record<T, string>;
  value: T;
  onPick: (v: T) => void;
}) {
  return options.map((o) => (
    <button
      key={o}
      type="button"
      role="menuitemradio"
      aria-checked={o === value}
      onClick={() => onPick(o)}
      className={`flex h-11 w-full items-center gap-2 rounded px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 md:h-9 ${FOCUS_RING}`}
    >
      <span aria-hidden="true" className="w-4">
        {o === value ? '✓' : ''}
      </span>
      {labels[o]}
    </button>
  ));
}

export function GroupItems(props: { value: BoardGroup; onPick: (v: BoardGroup) => void }) {
  return <MenuRadios options={GROUPS} labels={GROUP_LABEL} {...props} />;
}

export function DensityItems(props: { value: BoardDensity; onPick: (v: BoardDensity) => void }) {
  return <MenuRadios options={DENSITIES} labels={DENSITY_LABEL} {...props} />;
}

export interface BoardViewOptions {
  sort: BoardSort;
  onSort: (s: BoardSort) => void;
  showSpi: boolean;
  onShowSpi: () => void;
  /** Opens the column settings: names, colors, WIP limits and which columns show. */
  onOpenColumns: () => void;
}

const MENU_ITEM = `flex h-11 w-full items-center gap-2 rounded px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 md:h-9 ${FOCUS_RING}`;

/** The ⋯ menu's column settings, SPI toggle and card order. */
export function BoardViewItems({
  sort,
  onSort,
  showSpi,
  onShowSpi,
  onOpenColumns,
}: BoardViewOptions) {
  const close = use(MenuCloseContext);
  return (
    <>
      <button
        type="button"
        role="menuitem"
        className={MENU_ITEM}
        onClick={() => {
          // Close first: the settings dialog returns focus to whatever holds it now.
          close();
          onOpenColumns();
        }}
      >
        <span aria-hidden="true" className="w-4" />
        Columns &amp; WIP limits…
      </button>
      <Tooltip content={ABBREVIATIONS.SPI}>
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={showSpi}
          className={MENU_ITEM}
          onClick={onShowSpi}
        >
          <span aria-hidden="true" className="w-4">
            {showSpi ? '✓' : ''}
          </span>
          SPI on cards
        </button>
      </Tooltip>
      <div
        role="group"
        aria-label="Sort cards by"
        className="my-1 border-y border-p1-hairline py-1"
      >
        <div
          aria-hidden="true"
          className="px-3 py-1 text-xs font-semibold uppercase tracking-[.06em] text-p1-text-2"
        >
          Sort cards by
        </div>
        <MenuRadios options={SORTS} labels={SORT_LABEL} value={sort} onPick={onSort} />
      </div>
    </>
  );
}

/**
 * The Backlog toggle, with its count. With cards it shows and hides the pane; with none
 * there is no pane to show, so it says so and offers the two ways to fill it. It takes a
 * dropped card in either state: an empty backlog must still be somewhere to unplan to.
 */
export function BacklogToggle({
  count,
  open,
  onToggle,
  onDropCard,
  onAdd,
  importTo,
  className,
  copy = inboxCopyFor(undefined),
}: {
  copy?: InboxCopy;
  count: number;
  open: boolean;
  onToggle: () => void;
  onDropCard?: () => void;
  onAdd?: () => void;
  importTo?: string;
  className: string;
}) {
  const [notice, setNotice] = useState(false);
  const empty = count === 0;
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({
    open: notice && empty,
    width: 240,
    estimatedHeight: 130,
    align: 'right',
    onDismiss: () => setNotice(false),
  });
  const shown = notice && empty;
  useEffect(() => {
    if (shown) popoverRef.current?.focus();
  }, [shown, popoverRef]);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${className} shrink-0`}
        aria-label={`${copy.listName}, ${count} ${count === 1 ? 'item' : 'items'}`}
        aria-pressed={empty ? undefined : open}
        aria-haspopup={empty ? 'dialog' : undefined}
        aria-expanded={empty ? shown : undefined}
        onClick={() => (empty ? setNotice((v) => !v) : onToggle())}
        onDragOver={(e) => onDropCard && e.preventDefault()}
        onDrop={onDropCard}
      >
        {copy.listName}
        <span
          data-testid="board2-backlog-count"
          className={`inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs font-semibold tabular-nums ${
            empty
              ? 'border border-p1-hairline bg-p1-surface-2 text-p1-text-2'
              : 'bg-p1-text-1 text-p1-surface-1'
          }`}
        >
          {count}
        </span>
      </button>
      {shown &&
        popoverStyle &&
        createPortal(
          // Escape bubbles here from the panel or either action inside it.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={copy.listName}
            tabIndex={-1}
            data-testid="board2-backlog-empty"
            style={popoverStyle}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.stopPropagation();
              e.preventDefault();
              setNotice(false);
              triggerRef.current?.focus();
            }}
            className={`z-40 flex flex-col items-start gap-2 overflow-y-auto rounded-md border border-p1-hairline-strong bg-p1-surface-1 p-3 font-display text-sm text-p1-text-1 shadow-pop ${FOCUS_RING}`}
          >
            <p className="m-0">{copy.listName} is empty</p>
            {onAdd && (
              <Button
                size="sm"
                variant="secondary"
                className={PAGE_BUTTON}
                onClick={() => {
                  setNotice(false);
                  onAdd();
                }}
              >
                {copy.addTo}
              </Button>
            )}
            {importTo && (
              <Link to={importTo} className={`text-p1-text-1 underline ${FOCUS_RING}`}>
                Import tasks
              </Link>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

const ROW = `flex h-11 w-full items-center gap-3 rounded-md px-3 text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 aria-disabled:text-p1-text-2 aria-disabled:hover:bg-transparent ${FOCUS_RING}`;

/** One setting in the phone sheet: its current value, opening to a 44px choice list. */
function SheetChoice<T extends string>({
  name,
  options,
  labels,
  value,
  onPick,
}: {
  name: string;
  options: T[];
  labels: Record<T, string>;
  value: T;
  onPick: (v: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        type="button"
        className={ROW}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
      >
        {name}
        <span className="ml-auto text-p1-text-2">
          {labels[value]} <span aria-hidden="true">{open ? '▾' : '›'}</span>
        </span>
      </button>
      {open && (
        <div id={id} role="group" aria-label={name}>
          {options.map((o) => (
            <button
              key={o}
              type="button"
              className={`${ROW} pl-8`}
              aria-pressed={o === value}
              onClick={() => onPick(o)}
            >
              <span aria-hidden="true" className="w-4">
                {o === value ? '✓' : ''}
              </span>
              {labels[o]}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function SheetToggle({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className={ROW} aria-pressed={checked} onClick={onChange}>
      {children}
      <span aria-hidden="true" className="ml-auto">
        {checked ? '✓' : ''}
      </span>
    </button>
  );
}

export interface PhoneSheetProps {
  copy?: InboxCopy;
  open: boolean;
  onClose: () => void;
  backlogCount: number;
  onBacklog: () => void;
  group: BoardGroup;
  onGroup: (g: BoardGroup) => void;
  density: BoardDensity;
  onDensity: (d: BoardDensity) => void;
  doneCollapsed: boolean;
  onDoneCollapsed: () => void;
  showFields: boolean;
  onShowFields: () => void;
  /** Absent when the board has no lanes to fold. */
  collapseLabel?: string;
  onCollapseAll: () => void;
  onAdd?: () => void;
  onOpenTrash?: () => void;
  view: BoardViewOptions;
}

/** The phone's ⋯ sheet: everything the desktop toolbar carries beside Filter. */
export function BoardPhoneSheet(p: PhoneSheetProps) {
  const headingId = useId();
  const noteId = useId();
  const empty = p.backlogCount === 0;
  const copy = p.copy ?? inboxCopyFor(undefined);
  const then = (act: () => void) => () => {
    p.onClose();
    act();
  };
  return (
    <BottomSheet isOpen={p.open} onClose={p.onClose} titleId={headingId}>
      <div className="flex flex-col overflow-y-auto p-2 font-display">
        <h2 id={headingId} className="sr-only">
          Board options
        </h2>
        <button
          type="button"
          className={ROW}
          // Stays focusable, or a screen reader could never reach the reason.
          aria-disabled={empty || undefined}
          aria-describedby={empty ? noteId : undefined}
          onClick={empty ? undefined : then(p.onBacklog)}
        >
          {empty ? `${copy.listName} · empty` : copy.listName}
          {!empty && (
            <span className="ml-auto tabular-nums text-p1-text-2">
              {p.backlogCount} <span aria-hidden="true">›</span>
            </span>
          )}
        </button>
        {empty && (
          <span id={noteId} className="sr-only">
            Nothing in {copy.inSentence}
          </span>
        )}
        <SheetChoice
          name="Group"
          options={GROUPS}
          labels={GROUP_LABEL}
          value={p.group}
          onPick={p.onGroup}
        />
        <SheetChoice
          name="Density"
          options={DENSITIES}
          labels={DENSITY_LABEL}
          value={p.density}
          onPick={p.onDensity}
        />
        <SheetChoice
          name="Sort"
          options={SORTS}
          labels={SORT_LABEL}
          value={p.view.sort}
          onPick={p.view.onSort}
        />
        <SheetToggle checked={p.doneCollapsed} onChange={p.onDoneCollapsed}>
          Collapse Done
        </SheetToggle>
        <SheetToggle checked={p.showFields} onChange={p.onShowFields}>
          Card fields
        </SheetToggle>
        <SheetToggle checked={p.view.showSpi} onChange={p.view.onShowSpi}>
          Schedule Performance Index (SPI)
        </SheetToggle>
        <button type="button" className={ROW} onClick={then(p.view.onOpenColumns)}>
          Columns &amp; WIP limits…
        </button>
        {p.collapseLabel && (
          <button type="button" className={ROW} onClick={then(p.onCollapseAll)}>
            {p.collapseLabel}
          </button>
        )}
        {p.onAdd && (
          <button type="button" className={ROW} onClick={then(p.onAdd)}>
            Add card
          </button>
        )}
        {p.onOpenTrash && (
          <button type="button" className={ROW} onClick={then(p.onOpenTrash)}>
            Recently deleted…
          </button>
        )}
      </div>
    </BottomSheet>
  );
}
