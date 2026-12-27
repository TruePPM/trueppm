import type { DeliveryMode } from '@/types';
import {
  blankModeSentence,
  gutterBackground,
  isModeVisible,
  modePresentation,
  rowModeSpeech,
  type RowMode,
} from './deliveryModePresentation';

/**
 * Delivery-mode indicators on a Schedule outline row (#2737).
 *
 * Two marks carrying one fact, so it survives a color-vision deficiency and a
 * monochrome print (WCAG 1.4.1): a 3px gutter at the row's left edge, and a
 * text chip beside the task name. The timeline's bar texture (`drawDeliveryModeMark`,
 * #2727) is the third. None of them is load-bearing alone.
 */

/**
 * The 3px left-edge gutter.
 *
 * Absolutely positioned rather than a border, because the row's own
 * `border-l-2 border-brand-primary` already encodes selection — two competing
 * left borders on one row would make the selected state and the mode
 * indistinguishable. `left-0` resolves to the padding edge, i.e. just inside
 * that selection border, so the two stack instead of colliding.
 *
 * A `mixed` row is drawn from the hues actually present in its subtree, so
 * `scrum + kanban` and `waterfall + scrum` are visibly different branches.
 */
export function ModeGutter({ mode }: { mode: RowMode | undefined }) {
  // Only a mode of work has a hue. A gate and an unknown value speak through the chip.
  if (!isModeVisible(mode) || mode.parts.length === 0) return null;
  const { colors } = modePresentation(mode);
  return (
    <span
      aria-hidden="true"
      data-testid="mode-gutter"
      data-mode={mode.kind}
      className="absolute left-0 top-0 bottom-0 w-[3px] pointer-events-none"
      style={{ background: gutterBackground(colors) }}
    />
  );
}

/**
 * The mode chip.
 *
 * Passive, not a control — activating it would have to mean *something*, and
 * the act of changing a classification is `⌘⇧M` / the row menu, which already
 * previews what it will do. A chip that silently opened an editor from a
 * read-looking label would be the worse of the two affordances.
 *
 * The accessible name is the full sentence, not the word: "Scrum" read aloud on its
 * own names what is on screen and nothing about what it governs.
 */
export function ModeChip({ mode }: { mode: RowMode | undefined }) {
  if (!isModeVisible(mode)) return null;
  const { glyph, label, description, colors } = modePresentation(mode);
  return (
    <span
      role="img"
      data-testid="mode-chip"
      data-mode={mode.kind}
      title={description}
      aria-label={description}
      // Shrinks with an ellipsis rather than pushing the task name out (#5355).
      className="inline-block min-w-0 truncate rounded-chip border px-1 py-px
                 text-xs leading-4 text-neutral-text-secondary"
      style={{ borderColor: colors[0] }}
    >
      {glyph} {label}
    </span>
  );
}

/**
 * The outline's Mode cell (#3300). A row in the project's default mode is blank, except
 * on the selected or focused row, where it names that mode: the answer appears where the
 * user is looking, and 400 rows stay quiet. Speech names the mode on every row.
 */
export function ModeCell({
  mode,
  selected,
  widthPx,
}: {
  mode: RowMode | undefined;
  selected: boolean;
  widthPx: number;
}) {
  return (
    <span
      role="gridcell"
      data-testid="mode-cell"
      className="flex shrink-0 items-center overflow-hidden px-1"
      style={{ width: widthPx }}
    >
      {isModeVisible(mode) ? (
        <ModeChip mode={mode} />
      ) : mode === undefined ? (
        // Blank means the project default, so a mode not yet known must not be blank.
        <>
          <span className="sr-only">Loading delivery mode</span>
          <span
            aria-hidden="true"
            data-testid="mode-loading"
            className="h-3 w-10 rounded-control bg-neutral-border/50 motion-safe:animate-pulse"
          />
        </>
      ) : (
        <>
          <span className="sr-only">{rowModeSpeech(mode)}</span>
          <span
            aria-hidden="true"
            data-testid="mode-default-word"
            className={`truncate text-text-3 ${
              selected ? '' : 'invisible group-focus-within:visible group-focus:visible'
            }`}
          >
            {modePresentation(mode).label}
          </span>
        </>
      )}
    </span>
  );
}

/**
 * What a blank Mode cell means, under the outline.
 *
 * Hidden from assistive technology: every row already speaks its mode, and a treegrid
 * may not own a loose paragraph.
 */
export function ModeFootLine({
  defaultMode,
  columnHidden = false,
}: {
  defaultMode: DeliveryMode | undefined;
  columnHidden?: boolean;
}) {
  if (!defaultMode) return null;
  return (
    <div
      aria-hidden="true"
      data-testid="mode-foot-line"
      className="border-t border-neutral-border bg-neutral-surface px-2 py-1 text-xs text-neutral-text-secondary"
    >
      {columnHidden ? 'Mode column hidden' : blankModeSentence(defaultMode)}
    </div>
  );
}
