/**
 * The Schedule toolbar's mode control — one control, every width (#3263).
 *
 * It shipped in #3076 as the *collapsed* form of a two-pill cluster: below the
 * width where `Build mode` and the `Read / Author` pill both fit, they became
 * one chip. #3263 removed the wide form. Two controls answering "what can I do
 * to this plan right now" did not fit conceptually at any width either — a user
 * asking whether they are allowed to edit got two answers in two places, and
 * nothing on screen said how they composed. The narrow-width reading was the
 * team having already found the collision; this is that reading applied
 * everywhere.
 *
 * **Build mode is not one of the two answers.** `buildModeActive` is
 * `!isMobile` — a constant wherever this renders — so the old "Author · Build"
 * / "Read · Build off" value had a half that could never say anything else.
 * The spec promotes build mode out of the flag: it is a property of authoring
 * on a pointer-and-keyboard machine, not a mode a person chooses. So the chip
 * states the one mode that varies, and the retired `BuildModePill`'s actual
 * job — being the always-on way in to the keyboard cheatsheet — is carried by
 * the `Keyboard shortcuts…` item below.
 *
 * The cluster has no `overflow` state and never demotes into `Actions`: a mode you
 * must open a menu to *read* is a mode you forget you are in, and the cost of
 * that is typing into a plan you believe is read-only (rule 343(e)). The
 * trigger therefore always shows its value, and the accessible name carries the
 * whole value and the consequence, not just "Mode" (rule 287).
 */
import { ToolbarOverflowMenu } from '@/components/toolbar/ToolbarOverflowMenu';
import { formatChord } from '@/lib/platform';
import type { ScheduleAuthorMode } from '@/hooks/useScheduleAuthorMode';
import type { AuthorModeWord } from '../authorModeWord';

export interface ScheduleModeChipProps {
  mode: ScheduleAuthorMode;
  onToggleMode: () => void;
  onShowCheatsheet: () => void;
  /**
   * The active baseline's name, when the plan has one (#3748). In Author it
   * rides on the chip as the thing edits are measured against — a readout, so
   * the fact the confirm stated does not leave the screen with the dialog.
   */
  baselineName?: string;
  /** `Amend` once the plan is committed (#3260). */
  word?: AuthorModeWord;
  /**
   * Drop the hint out of Read and Author's "vs …" from the drawn chip. The mode, and in Read
   * the baseline it protects, stay; the accessible name is the same either way.
   */
  compact?: boolean;
  /** Extra classes for the host toolbar (hit-target cushion). */
  className?: string;
}

export function ScheduleModeChip({
  mode,
  onToggleMode,
  onShowCheatsheet,
  baselineName,
  word = 'Author',
  compact = false,
  className = '',
}: ScheduleModeChipProps) {
  const isRead = mode === 'read';
  // Derived, never spelled — the same rule 326(b)/339(b) reason as the menu row
  // below. A hard-coded "Alt+A" here would have a Mac user HEAR "Alt+A" from the
  // trigger and READ "⌥A" from the row two lines down, for one binding.
  const chord = formatChord('alt+a');
  // Read says what it is AND how to leave it, in text a sighted user reads
  // (#3748). "Read" alone was a state with no next step: authoring controls are
  // absent in Read now, so nothing else on the bar hints that editing exists.
  // The hint names the menu row it leads to ("Author mode") rather than a
  // gesture, so the words match the thing you will click. Visible text sits
  // inside the accessible name verbatim (WCAG 2.5.3, label in name).
  const primary = isRead ? 'Read only' : word;
  // After commit an edit is a change to an agreed plan, and the name says so.
  const allowed =
    word === 'Amend' ? 'edits are allowed and amend the committed plan' : 'edits are allowed';
  // Author: the baseline is what edits are measured against ("vs …"). Read: it is
  // only the plan's reference, so the name rides plain (#3757) ahead of the hint
  // that leads out of Read. Unsettled/absent => no name, and no "no baseline" claim.
  const secondary = isRead
    ? `Switch to ${word} to edit`
    : baselineName
      ? `vs ${baselineName}`
      : null;
  const readBaseline = isRead && baselineName ? baselineName : null;

  const baselineSuffix = readBaseline ? ` · ${readBaseline}` : '';
  return (
    <ToolbarOverflowMenu
      triggerTestId="schedule-mode-chip"
      // The chord belongs on the trigger too, not only on the row inside the
      // popover: rule 343(f) requires a control keep its name AND its
      // `aria-keyshortcuts`, and a chord you must open a menu to discover is not
      // discoverable from the control.
      triggerAriaKeyShortcuts="Alt+A"
      // States the consequence, not just the state: "Read" alone does not tell
      // a screen-reader user that their edits are blocked, and the chord is the
      // one-keystroke way out that the pointer path costs two interactions.
      triggerAriaLabel={
        isRead
          ? `Read only${baselineSuffix} · Switch to ${word} to edit — edits are blocked (${chord}).`
          : baselineName
            ? `Mode: ${word} vs ${baselineName} — ${allowed} and show as differences from ${baselineName}. ${chord} switches to Read.`
            : `Mode: ${word} — ${allowed}. ${chord} switches to Read.`
      }
      // No leading glyph. The word *is* the signal (rule 6 — colour is never
      // the sole carrier), and there is no house icon for "read" —
      // `EyeOffIcon` means hidden, and an emoji is a rule-242 violation, so a
      // chip that needed one would have to mint a glyph to say what the label
      // already says.
      triggerLabel={
        <>
          <span className="whitespace-nowrap">{primary}</span>
          {readBaseline && (
            // Width-capped, full value on `title` (rule 255). Visible text sits in
            // the accessible name verbatim (WCAG 2.5.3).
            <span
              className="max-w-[6rem] min-[1280px]:max-w-[10rem] truncate whitespace-nowrap font-normal"
              title={readBaseline}
              data-testid="schedule-mode-chip-baseline"
            >
              <span aria-hidden="true"> · </span>
              {readBaseline}
            </span>
          )}
          {secondary && !compact && (
            // A baseline name is user-authored and unbounded, so the readout is
            // capped and truncated with the full value on `title` (rule 255); the
            // accessible name above already carries it whole.
            // With a baseline named on a Read chip the hint is the first thing to go
            // below 1280px: the ladder is already exhausted at 1024 and the chip is
            // shrink-0, so the name (up to 10rem) plus the hint overflowed the bar
            // (#3757, rule 343/366). The hint stays in the accessible name.
            <span
              className={[
                'max-w-[14rem] truncate whitespace-nowrap font-normal',
                readBaseline ? 'hidden min-[1280px]:inline' : '',
              ].join(' ')}
              title={isRead ? undefined : secondary}
            >
              {/* Leading space collapses visually at the flex item's line start
                  but keeps the text content readable as "Author · vs …". */}
              <span aria-hidden="true"> · </span>
              {secondary}
            </span>
          )}
        </>
      }
      triggerClassName={[
        'inline-flex shrink-0 items-center gap-1.5 h-7 px-2 rounded-control border',
        'text-xs font-medium whitespace-nowrap',
        // `focus:`, not `focus-visible:` — rule 4's standalone-trigger carve-out
        // outranks the Schedule tree's rule-137 default here: this is a popover
        // trigger, and Firefox/desktop Safari withhold `:focus-visible` on a
        // pointer-initiated focus, leaving a clicked chip with no ring at all.
        'focus:outline-none focus:ring-2 focus:ring-brand-primary',
        'focus:ring-offset-1 focus:ring-offset-neutral-surface',
        isRead
          ? 'border-neutral-border bg-neutral-surface-raised text-neutral-text-secondary hover:bg-neutral-row-hover'
          : 'border-brand-primary/30 bg-brand-primary/8 text-brand-primary hover:bg-brand-primary/12',
        className,
      ].join(' ')}
      items={[
        {
          // A checkbox, not two actions: "am I allowed to type" is one boolean,
          // and `aria-checked` is what carries the current answer.
          kind: 'checkbox',
          id: 'author-mode',
          label: `${word} mode`,
          checked: !isRead,
          onChange: onToggleMode,
          // The only checkbox in this menu, so "stay open to toggle several"
          // buys nothing and costs a third interaction — and an open popover
          // covers the trigger whose value just changed.
          closeOnChange: true,
          shortcut: chord,
          ariaKeyShortcuts: 'Alt+A',
        },
        {
          // The retired `BuildModePill`'s job. #3115 removed the toolbar
          // Milestone button on the strength of a replacement; this entry is
          // the replacement for the pill, and it ships in the same change that
          // removes it rather than being owed.
          kind: 'action',
          id: 'cheatsheet',
          label: 'Keyboard shortcuts…',
          onSelect: onShowCheatsheet,
          shortcut: '?',
          ariaKeyShortcuts: '?',
        },
      ]}
    />
  );
}
