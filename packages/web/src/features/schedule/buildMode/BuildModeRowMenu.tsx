import { type ReactNode, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface RowMenuItem {
  /** Stable key for the item (also used as an accessible label fallback). */
  key: string;
  /** Visible label text. */
  label: string;
  /** Optional leading glyph or house SVG icon rendered to the left. */
  icon?: ReactNode;
  /** Optional hotkey hint rendered right-aligned (e.g. "F2", "Tab"). */
  hint?: string;
  /** When true, the item is rendered with destructive (red) styling. */
  destructive?: boolean;
  /** When true, the item is rendered disabled and cannot be activated. */
  disabled?: boolean;
  /**
   * Why the item is disabled, rendered as a second line under the label (#3256).
   *
   * A greyed item with no reason is the worst of both: it advertises a capability
   * and refuses to say why it is unavailable, so the user cannot tell a missing
   * permission from a wrong row type. Ignored unless `disabled` is set, and carried
   * into the item's accessible name so both channels state the same thing.
   */
  disabledReason?: string;
  /**
   * Marks the item as a toggle rather than a command (#3256). Renders as
   * `role="menuitemcheckbox"` with `aria-checked`, which is the menu-scoped
   * equivalent of the `aria-pressed` a standalone toggle button carries —
   * `aria-pressed` is not valid on a `menuitem`.
   */
  checked?: boolean;
  /**
   * Read-only context shown as a second line under the label and included in the
   * item's accessible name (#480). Never disables the item.
   */
  note?: string;
  /** Inserts a separator above this item. */
  startsGroup?: boolean;
  onSelect: () => void;
}

export interface BuildModeRowMenuProps {
  /** Anchor coordinates in viewport space (clientX, clientY). */
  anchor: { x: number; y: number } | null;
  items: RowMenuItem[];
  onClose: () => void;
}

// 220px (bumped from 200 in ADR-0066) fits "Add predecessor…" + the ⌘D hint
// without truncation while still flipping cleanly inside a 1024-wide viewport.
const MENU_WIDTH = 220;
const ITEM_HEIGHT = 32;
// Extra height of an item carrying a `note` line, for the flip-up estimate.
const NOTE_HEIGHT = 12;

/**
 * Schedule list row right-click menu.
 *
 * Anchored at the cursor; auto-flips to stay inside the viewport.
 * Closes on Escape, on click-outside, on selecting an item, and on scroll.
 * Keyboard navigation: Arrow keys cycle items (DOM focus follows), Enter activates,
 * Esc or Tab closes.
 *
 * Built without Radix to avoid a dependency add for a single surface;
 * the primitive is small enough that re-implementation is cheaper than the
 * license + bundle review of @radix-ui/react-context-menu.
 */
export function BuildModeRowMenu({ anchor, items, onClose }: BuildModeRowMenuProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const menuRef = useRef<HTMLUListElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Real DOM focus moves into the menu (WAI-ARIA menu pattern, same as
  // ToolbarOverflowMenu) so a screen reader announces each item as the user
  // arrows through it — a background highlight alone is silent (#1621). The
  // opener's focus is restored on close unless the chosen action already moved
  // focus somewhere deliberate.
  useEffect(() => {
    if (!anchor) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const current = document.activeElement;
      // The menu's DOM is already gone here, so a focused item reads as <body>.
      const stranded = !current || current === document.body;
      if (stranded && opener?.isConnected) opener.focus();
    };
  }, [anchor]);

  useEffect(() => {
    if (!anchor) return;
    itemRefs.current[activeIndex]?.focus();
  }, [anchor, activeIndex, items]);

  // Reset focus to first non-disabled item whenever the menu opens. `items` is a new
  // array on every parent render, so a refetch while the menu is open must not count
  // as opening: it would move focus off the item the user arrowed to, and Enter would
  // run the wrong one. Only an active item that is gone or now disabled resets.
  const openedFor = useRef<BuildModeRowMenuProps['anchor']>(null);
  useEffect(() => {
    const alreadyOpen = openedFor.current === anchor;
    openedFor.current = anchor;
    if (!anchor) return;
    const active = items[activeIndex];
    if (alreadyOpen && active && !active.disabled) return;
    const firstEnabled = items.findIndex((it) => !it.disabled);
    setActiveIndex(firstEnabled === -1 ? 0 : firstEnabled);
  }, [anchor, items, activeIndex]);

  // Listen for Escape, click-outside, and scroll to dismiss.
  useEffect(() => {
    if (!anchor) return;

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        // Tab leaves a menu: dismiss rather than trap or strand focus inside it.
        onClose();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((idx) => {
          const direction = e.key === 'ArrowDown' ? 1 : -1;
          let next = idx;
          for (let step = 0; step < items.length; step++) {
            next = (next + direction + items.length) % items.length;
            if (!items[next].disabled) return next;
          }
          return idx;
        });
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const item = items[activeIndex];
        if (item && !item.disabled) {
          item.onSelect();
          onClose();
        }
      }
    };

    const handlePointer = (e: MouseEvent) => {
      if (!menuRef.current) return;
      if (!menuRef.current.contains(e.target as Node)) onClose();
    };

    const handleScroll = () => onClose();

    // Capture phase: the menu's own React onKeyDown below stops bubbling, which
    // would otherwise starve a bubble-phase window listener.
    window.addEventListener('keydown', handleKey, true);
    window.addEventListener('mousedown', handlePointer);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('mousedown', handlePointer);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [anchor, activeIndex, items, onClose]);

  if (!anchor) return null;

  // Auto-flip if the menu would overflow the viewport — but only UP when doing
  // so gains more room than staying below. A right-click can land anywhere,
  // including near the TOP of the viewport, where "above" has almost no room;
  // flipping there anyway (because the content merely doesn't fit below)
  // squeezes the menu into a sliver instead of the hundreds of px still
  // available below — the same defect shape fixed in useAnchoredPopover for
  // the Display menu (#4228).
  const noteLines = items.filter((it) => it.note).length;
  const menuHeight = items.length * ITEM_HEIGHT + noteLines * NOTE_HEIGHT + 8;
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;
  const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const spaceBelow = Math.max(0, viewportH - anchor.y);
  const spaceAbove = Math.max(0, anchor.y);
  const flipUp = anchor.y + menuHeight > viewportH && spaceAbove > spaceBelow;
  const top = flipUp ? Math.max(0, anchor.y - menuHeight) : anchor.y;
  const left = anchor.x + MENU_WIDTH > viewportW ? Math.max(0, anchor.x - MENU_WIDTH) : anchor.x;
  // The real gap to the viewport edge the menu opened toward — content taller
  // than the estimate must scroll within this, never spill past the opposite
  // edge.
  const maxHeight = flipUp ? spaceAbove : spaceBelow;

  return createPortal(
    <ul
      ref={menuRef}
      role="menu"
      aria-label="Row actions"
      // The portal is a React child of the row, so with focus now inside the menu its
      // keystrokes would bubble through the React tree into the row's hotkey handler
      // (Delete, Enter, arrows) and act on the task. The window capture listener has
      // already handled the key by the time it gets here.
      onKeyDown={(e) => e.stopPropagation()}
      className="fixed z-50 overflow-y-auto bg-neutral-surface border border-neutral-border rounded-card py-1 text-[13px]"
      style={{ top, left, width: MENU_WIDTH, maxHeight }}
    >
      {items.map((item, idx) => (
        <li key={item.key} role="none">
          {item.startsGroup && idx > 0 && (
            <div className="my-1 border-t border-neutral-border/40" aria-hidden="true" />
          )}
          <button
            type="button"
            role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={item.checked}
            aria-disabled={item.disabled || undefined}
            // Both channels state the refusal: the reason renders as a second line
            // AND joins the accessible name, so a screen-reader user is not left with
            // a bare disabled label (#3256).
            aria-label={
              item.disabled && item.disabledReason
                ? `${item.label} — ${item.disabledReason}`
                : undefined
            }
            disabled={item.disabled}
            ref={(el) => {
              itemRefs.current[idx] = el;
            }}
            tabIndex={idx === activeIndex ? 0 : -1}
            onMouseEnter={() => !item.disabled && setActiveIndex(idx)}
            onClick={(e) => {
              // Stop propagation: portal clicks bubble through the React tree,
              // and the row's onClick would otherwise run after item.onSelect
              // and overwrite any focus-state transition the action just made.
              e.stopPropagation();
              if (item.disabled) return;
              item.onSelect();
              onClose();
            }}
            className={[
              'group flex w-full items-center gap-2 px-3 text-left',
              (item.disabled && item.disabledReason) || item.note ? 'py-1.5' : 'h-8',
              item.disabled
                ? 'text-neutral-text-disabled cursor-not-allowed'
                : item.destructive
                  ? 'text-semantic-critical hover:bg-semantic-critical/10'
                  : 'text-neutral-text-primary hover:bg-neutral-row-hover',
              !item.disabled && idx === activeIndex
                ? item.destructive
                  ? 'bg-semantic-critical-bg'
                  : 'bg-neutral-row-hover'
                : '',
            ].join(' ')}
          >
            {item.icon && (
              <span className="w-4 text-center text-neutral-text-secondary" aria-hidden="true">
                {item.icon}
              </span>
            )}
            <span className="flex-1 min-w-0">
              <span className="block truncate">{item.label}</span>
              {item.note && (
                <span className="block text-xs leading-snug text-neutral-text-secondary">
                  {item.note}
                </span>
              )}
              {item.disabled && item.disabledReason && (
                <span
                  className="block text-xs leading-snug text-neutral-text-secondary whitespace-normal"
                  aria-hidden="true"
                >
                  {item.disabledReason}
                </span>
              )}
            </span>
            {item.hint && (
              <span className="tppm-mono text-xs text-neutral-text-secondary">{item.hint}</span>
            )}
          </button>
        </li>
      ))}
    </ul>,
    document.body,
  );
}
