import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { CellWriteStatus, fieldWriteClass } from '@/components/FieldWrite';
import type { FieldWrite } from '@/stores/fieldWriteStore';
import type { EditableColumn } from './useScheduleFocus';

export type EditableCellInputType = 'text' | 'number' | 'duration';

export interface EditableCellProps {
  /** Current committed value (string form for display + input). */
  value: string;
  /** True when this cell is the active CellEdit target per the focus reducer. */
  isEditing: boolean;
  /** Which input parser to apply on commit. */
  inputType: EditableCellInputType;
  /** Outcome of this cell's last write. The caller passes a refused value as `value`. */
  write?: FieldWrite;
  /** Visible static label when not editing (e.g. "5d", "70%"). Falls back to value. */
  display?: string;
  /** ARIA label for the static (non-editing) cell. */
  ariaLabel: string;
  /** Tailwind classes for the static cell wrapper. */
  className?: string;
  /** Inline style for the static cell (used for column width). */
  style?: CSSProperties;
  /** Cell role — defaults to "gridcell". */
  role?: string;
  /** Which column this cell represents. Forwarded to focus actions. */
  column: EditableColumn;
  /** Called when the user enters edit mode (click, F2, letter key). */
  onStartEdit: () => void;
  /** Called with the parsed new value on Enter / blur. Server PATCH happens in the parent. */
  onCommit: (parsed: string | number) => void;
  /** Called when the user presses Esc — value reverts. */
  onRollback: () => void;
  /** Called when Tab is pressed inside the input. Parent advances column. */
  onTabForward: () => void;
  /** Called when Shift-Tab is pressed inside the input. Parent retreats column. */
  onTabBackward: () => void;
  /** Called on every keystroke with the current draft value. Used to feed autocomplete. */
  onQueryChange?: (query: string) => void;
  /**
   * Called after a SUCCESSFUL Enter-commit (not blur, not Tab, not Esc). Used by
   * the Name cell for commit-and-continue (#1666, extended #2727): after
   * committing the edit, insert a new row and move into its Name cell — plain
   * Enter below, Shift+Enter above, ⌘/Ctrl+Enter as a child. `mods` carries the
   * modifier keys held on the Enter that triggered the commit. Not fired when
   * the commit is rejected (see `emptyIsNoop`).
   */
  onEnterCommit?: (mods: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => void;
  /**
   * When true, an Enter on an empty/whitespace value is a calm no-op — no error
   * flash, no `onCommit`, no `onEnterCommit`. Used by the Name cell so the
   * double-Enter blank guard (#1666) reads as "cursor stays" rather than an
   * error. Only meaningful for text cells.
   */
  emptyIsNoop?: boolean;
  /**
   * Fired when Backspace is pressed on an already-empty text draft (#2727) —
   * the outliner "merge into the row above" convention. Used by the Name
   * cell; not fired for duration/percent cells. When set, this cell should
   * also pass `caretPosition="end"` on the NEXT row it renders as the
   * merge target, so the caret lands correctly rather than re-selecting all.
   */
  onEmptyBackspace?: () => void;
  /**
   * How the input focuses on entering edit mode: `'select-all'` (default —
   * the existing "type over the placeholder" UX) or `'end'` (caret placed
   * after the last character, no selection — used when this cell is the
   * merge target of a `mergeIntoPreviousRow`, #2727).
   */
  caretPosition?: 'select-all' | 'end';
  /**
   * An externally-authored replacement for the live draft, applied whenever the
   * object identity changes (#2722).
   *
   * Accepting a token suggestion has to REWRITE the draft — `@an` becomes
   * `@"Ana Rivera"` and the author keeps typing — rather than commit the row, because
   * focus never leaves the row and more tokens may follow. The draft otherwise lives
   * inside this component, so a picker sitting outside it has no other way in.
   *
   * Keyed on identity rather than value so that re-applying the *same* text (picking
   * the same suggestion twice) still takes.
   */
  draftOverride?: { value: string } | null;
  /**
   * Extra key handling for the input, run **before** this component's own
   * Enter/Escape/Tab handling; call `preventDefault()` to claim the key (#2722).
   *
   * Lives here rather than on a wrapper element because the interaction belongs to
   * the focusable input — a keydown handler on a plain wrapper div is both an
   * accessibility smell (`jsx-a11y/no-static-element-interactions`) and a lie about
   * where focus is.
   */
  onInputKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
}

/**
 * Parse a duration cell value. Accepts plain integers ("5"), explicit days
 * ("5d"), and weeks ("2w" → 10). Rejects negatives. Returns null on parse
 * failure — caller treats null as "discard edit".
 */
export function parseDurationInput(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const m = trimmed.match(/^(\d+)\s*([dw])?$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return null;
  return m[2] === 'w' ? n * 5 : n;
}

/**
 * Parse a percent cell value (0–100, integer). Rejects negatives and >100.
 * Trailing "%" is tolerated. Returns null on parse failure.
 */
export function parsePercentInput(raw: string): number | null {
  const trimmed = raw.trim().replace(/%$/, '');
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 0 || n > 100) return null;
  return n;
}

function commitParse(inputType: EditableCellInputType, raw: string): string | number | null {
  if (inputType === 'duration') return parseDurationInput(raw);
  if (inputType === 'number') return parsePercentInput(raw);
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

type FlashKind = 'commit' | 'rollback' | 'error' | null;

export function EditableCell({
  value,
  isEditing,
  inputType,
  display,
  write,
  ariaLabel,
  className,
  style,
  role = 'gridcell',
  column,
  onStartEdit,
  onCommit,
  onRollback,
  onTabForward,
  onTabBackward,
  onQueryChange,
  onEnterCommit,
  emptyIsNoop = false,
  onEmptyBackspace,
  caretPosition = 'select-all',
  draftOverride = null,
  onInputKeyDown,
}: EditableCellProps) {
  const [draft, setDraft] = useState(value);
  const [flash, setFlash] = useState<FlashKind>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const prevEditingRef = useRef(false);
  // Whether the user typed during this edit, even back to the same value.
  const touchedRef = useRef(false);
  // Set once a key already settled this edit, so the blur fired as the input
  // unmounts cannot send it a second time.
  const settledRef = useRef(false);

  // Reset draft when the committed value changes from the outside (e.g. WS broadcast).
  useEffect(() => {
    if (!isEditing) {
      touchedRef.current = false;
      settledRef.current = false;
    }
    if (!isEditing) setDraft(value);
  }, [value, isEditing]);

  // Apply an externally-authored draft edit (a token picker completing a token) and
  // put the caret at the end, so the author keeps typing where the token finished.
  useEffect(() => {
    if (!draftOverride) return;
    setDraft(draftOverride.value);
    const input = inputRef.current;
    if (input) {
      input.focus();
      requestAnimationFrame(() => {
        input.setSelectionRange(draftOverride.value.length, draftOverride.value.length);
      });
    }
  }, [draftOverride]);

  // Focus input on entering edit mode — select all by default (the "type
  // over the placeholder" UX), or just place the caret at the end when this
  // cell is a `mergeIntoPreviousRow` target (#2727) so Backspace-merge lands
  // exactly where a human would expect, not with the whole line re-selected.
  useEffect(() => {
    if (isEditing && !prevEditingRef.current && inputRef.current) {
      inputRef.current.focus();
      if (caretPosition === 'end') {
        const len = inputRef.current.value.length;
        inputRef.current.setSelectionRange(len, len);
      } else {
        inputRef.current.select();
      }
    }
    prevEditingRef.current = isEditing;
  }, [isEditing, caretPosition]);

  // Auto-clear flash after the brief animation window.
  useEffect(() => {
    if (!flash) return;
    const ms = flash === 'commit' ? 80 : flash === 'rollback' ? 120 : 200;
    const t = setTimeout(() => setFlash(null), ms);
    return () => clearTimeout(t);
  }, [flash]);

  const tryCommit = (raw: string): boolean => {
    const parsed = commitParse(inputType, raw);
    if (parsed === null) {
      // Blank text with emptyIsNoop set is a calm no-op (double-Enter guard,
      // #1666) — no error flash, and the caller's onEnterCommit won't fire.
      if (emptyIsNoop && inputType === 'text' && raw.trim() === '') {
        return false;
      }
      setFlash('error');
      return false;
    }
    // A numeric cell parses to a number, so compare its string form too. Entering
    // and leaving without typing must not PATCH: the server reads a resent
    // duration as a chosen estimate (#2760). Retyping the same value does.
    if (parsed === value || (!touchedRef.current && String(parsed) === value)) {
      // No-op edit — silent return (no flash).
      return true;
    }
    onCommit(parsed);
    setFlash('commit');
    return true;
  };

  const handleRollback = () => {
    setDraft(value);
    setFlash('rollback');
    onRollback();
  };

  // Static cell — clicking enters edit mode (when caller has set RowFocused first).
  if (!isEditing) {
    const flashClass =
      flash === 'commit'
        ? 'bg-semantic-on-track-bg'
        : flash === 'rollback'
          ? 'bg-semantic-critical-bg'
          : flash === 'error'
            ? 'bg-semantic-critical-bg'
            : '';
    return (
      // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- the cell is never a focus target; keyboard entry to edit is row-level (useScheduleFocus -> enterCellEdit), see the note below (#4397)
      <div
        role={role}
        aria-label={ariaLabel}
        data-column={column}
        className={[
          'flex items-center cursor-text transition-colors duration-150',
          flashClass,
          fieldWriteClass(write),
          className ?? '',
        ].join(' ')}
        style={style}
        onClick={(e) => {
          // Shift-click is a SELECTION gesture, never an edit one (#2955). A cell
          // occupies most of a row's width, so swallowing it here is what made
          // shift-click-to-extend unreachable by pointer: the row's own handler — the
          // only place the range is computed — never ran. Let it bubble.
          if (e.shiftKey) return;
          // Otherwise stop propagation so the parent row's onClick (which would set
          // RowFocused) does not run after the cell's onStartEdit transitions
          // us to CellEdit. The row and the cell share an event tick; React
          // does not re-read `anyCellInEdit` between the two handlers.
          e.stopPropagation();
          onStartEdit();
        }}
        // No onKeyDown / tabIndex on purpose (#4397): the static cell is never a
        // focus target. Keyboard entry to edit mode is row-level (useScheduleFocus
        // -> enterCellEdit); a cell-level Enter/Space handler here was unreachable.
      >
        {display ?? value}
        <CellWriteStatus write={write} compact />
      </div>
    );
  }

  return (
    <div
      role={role}
      data-column={column}
      data-editing="true"
      className={['flex items-center', className ?? ''].join(' ')}
      style={style}
    >
      <input
        ref={inputRef}
        value={draft}
        onInput={() => {
          settledRef.current = false;
          touchedRef.current = true;
        }}
        onChange={(e) => {
          settledRef.current = false;
          touchedRef.current = true;
          setDraft(e.target.value);
          onQueryChange?.(e.target.value);
        }}
        onBlur={() => {
          // Blur outside Enter/Tab/Esc paths — commit silently if the value
          // changed, or a numeric cell was retyped to the same value (#2760).
          if (settledRef.current) return;
          if (draft !== value || (touchedRef.current && inputType !== 'text')) tryCommit(draft);
        }}
        onKeyDown={(e) => {
          // Caller-supplied bindings get first refusal; a handler that calls
          // preventDefault() has claimed the key.
          onInputKeyDown?.(e);
          if (e.defaultPrevented) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            if (tryCommit(draft)) {
              settledRef.current = true;
              // Commit succeeded (onCommit already ran + caller transitioned to
              // RowFocused). Commit-and-continue: insert a new row and move into
              // its Name cell — sibling below by default, above/child per
              // modifier (#1666, extended #2727). No-op commits (blank guard)
              // return false above, so this never spawns a second blank row.
              onEnterCommit?.({ shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey });
            }
          } else if (e.key === 'Escape') {
            e.preventDefault();
            settledRef.current = true;
            handleRollback();
          } else if (e.key === 'Tab') {
            e.preventDefault();
            // Commit before advancing — even if invalid, the caller still wants
            // to move focus; we discard the bad draft and keep the prior value.
            tryCommit(draft);
            settledRef.current = true;
            if (e.shiftKey) onTabBackward();
            else onTabForward();
          } else if (
            e.key === 'Backspace' &&
            inputType === 'text' &&
            draft === '' &&
            onEmptyBackspace
          ) {
            // Backspace on an already-empty draft (#2727) — merge into the
            // row above, outliner-style. Nothing left in this field to
            // delete a character from, so re-purposing the keypress is safe.
            e.preventDefault();
            onEmptyBackspace();
          }
        }}
        className="w-full h-full bg-neutral-surface text-neutral-text-primary text-xs px-1
          outline-none border border-brand-primary
          focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
          focus-visible:ring-offset-neutral-surface"
        aria-label={ariaLabel}
      />
    </div>
  );
}
