import { modifierKeyLabel, altKeyLabel } from '@/lib/platform';

/**
 * The single list of the app's keyboard shortcuts (#1783). Both cheatsheets render
 * from it: the app-wide `KeyboardShortcutsModal` (every group) and the board's
 * `KeyboardCheatsheet` ({@link BOARD_SHORTCUT_GROUPS}).
 *
 * Every entry is a live binding; read the handler before adding a row (#1556).
 * `bindings` names the tokens of the handler table the row documents, and
 * `shortcutRegistry.test.ts` fails when a key in `useBoardKeyboard` or in the
 * Schedule view's binding map has no row here.
 *
 * The Schedule's author-mode cell editing keys are listed in full by
 * `BuildModeCheatsheet`, which this registry does not feed.
 */
export interface ShortcutEntry {
  keys: string[];
  label: string;
  bindings?: string[];
}

export interface ShortcutGroup {
  heading: string;
  shortcuts: ShortcutEntry[];
}

/**
 * The board's shortcuts (`useBoardKeyboard`; `[` / `]` are on the focused lane's
 * toggle in `BoardView`). Arrows act only once a card or column is focused.
 */
export const BOARD_SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    heading: 'Navigation',
    shortcuts: [
      { keys: ['J', '↓'], label: 'Next card in column', bindings: ['j', 'ArrowDown'] },
      { keys: ['K', '↑'], label: 'Previous card in column', bindings: ['k', 'ArrowUp'] },
      { keys: ['L', '→'], label: 'Next column', bindings: ['l', 'ArrowRight'] },
      { keys: ['H', '←'], label: 'Previous column', bindings: ['h', 'ArrowLeft'] },
      { keys: ['Tab'], label: 'Move focus through interactive parts' },
    ],
  },
  {
    heading: 'Actions',
    shortcuts: [
      { keys: ['Enter'], label: 'Open card detail', bindings: ['Enter'] },
      { keys: ['E'], label: 'Edit card', bindings: ['e'] },
      { keys: ['D'], label: 'Show dependencies', bindings: ['d'] },
      { keys: ['/'], label: 'Search cards', bindings: ['/'] },
      { keys: ['F'], label: 'Filter cards', bindings: ['f'] },
      { keys: ['⋯'], label: 'Move card between columns (open the card actions menu)' },
    ],
  },
  {
    heading: 'Lanes',
    shortcuts: [
      { keys: ['['], label: 'Collapse focused lane' },
      { keys: [']'], label: 'Expand focused lane' },
    ],
  },
  {
    heading: 'Help',
    shortcuts: [
      { keys: ['?'], label: 'Show this cheatsheet', bindings: ['?'] },
      { keys: ['Esc'], label: 'Close popover or cheatsheet', bindings: ['Escape'] },
    ],
  },
];

/** Every group of the app-wide sheet, with this platform's modifier labels. */
export function appShortcutGroups(): ShortcutGroup[] {
  const mod = modifierKeyLabel();
  const alt = altKeyLabel();
  return [
    {
      heading: 'Global',
      shortcuts: [
        { keys: [`${mod}K`], label: 'Open the command palette' },
        { keys: [`${mod}B`], label: 'Show or hide the sidebar' },
        { keys: [`${mod},`], label: 'Open settings' },
        { keys: ['?'], label: 'Show keyboard shortcuts' },
        { keys: ['Esc'], label: 'Close an open dialog or menu' },
      ],
    },
    {
      heading: 'Command palette',
      shortcuts: [
        { keys: ['↑', '↓'], label: 'Move between results' },
        { keys: ['↵'], label: 'Run the selected action' },
        { keys: ['Esc'], label: 'Close the palette' },
      ],
    },
    {
      // ⌘S saves a dirty form on the settings shell, which owns a save bar (rule
      // 115). Task fields have none: each saves when you leave it (rule 501).
      heading: 'Editing',
      shortcuts: [{ keys: [`${mod}S`], label: 'Save your changes' }],
    },
    {
      heading: 'My Work',
      shortcuts: [{ keys: ['L'], label: 'Log time on the focused task row' }],
    },
    {
      heading: 'Board',
      shortcuts: BOARD_SHORTCUT_GROUPS.flatMap((g) => g.shortcuts).map((s) =>
        // In this sheet the board's own `?` and Esc rows would repeat Global.
        s.bindings?.includes('?')
          ? { ...s, label: 'Show the board cheatsheet' }
          : s.bindings?.includes('Escape')
            ? { ...s, label: 'Close a card popover' }
            : s,
      ),
    },
    {
      // Board2Page's own listeners.
      heading: 'Board (new layout)',
      shortcuts: [
        { keys: ['/'], label: 'Open the filter panel' },
        { keys: ['⇧', '['], label: 'Collapse or expand all lanes' },
      ],
    },
    {
      // useViewFilters: Schedule, Grid and the new board layout.
      heading: 'Filters (Schedule, Grid, new board)',
      shortcuts: [
        { keys: ['F'], label: 'Show or hide filter chips' },
        { keys: ['M'], label: 'Show only my tasks, or everyone’s' },
      ],
    },
    {
      // Rebound from ⌘K, which collided with the command palette (#2162).
      heading: 'Sprints',
      shortcuts: [{ keys: ['C'], label: 'Add a task to the active sprint' }],
    },
    {
      // Reschedule: useKeyboardReschedule (rule 51). Zoom: rules 127/129. Pan: 130/131.
      heading: 'Schedule (Gantt)',
      shortcuts: [
        { keys: ['↵'], label: 'Open the focused task details' },
        { keys: ['⇧', '↵'], label: 'Reschedule the selected task (or R)' },
        { keys: ['←', '→'], label: 'Nudge by one working day' },
        { keys: ['⇧', '←', '→'], label: 'Nudge by five working days' },
        { keys: ['D'], label: 'Enter an exact date' },
        { keys: ['↵'], label: 'Confirm the reschedule' },
        {
          keys: ['Esc'],
          label: 'Cancel the reschedule, or clear the selection',
          bindings: ['escape'],
        },
        { keys: [`${mod}=`, `${mod}−`], label: 'Zoom in or out', bindings: ['mod+=', 'mod+-'] },
        { keys: [`${mod}0`], label: 'Fit the schedule to the project', bindings: ['mod+0'] },
        { keys: ['Space'], label: 'Hold and drag to pan (or middle-drag)' },
        { keys: [`${mod}M`], label: 'Add a milestone (needs edit rights)', bindings: ['mod+m'] },
        {
          keys: [alt, `${mod}P`],
          label: 'Add a phase (needs edit rights)',
          bindings: ['mod+alt+p'],
        },
      ],
    },
    {
      // Bound only while build mode is active; the handlers refuse a read-only viewer.
      heading: 'Schedule build mode',
      shortcuts: [
        { keys: ['?'], label: 'Show the Schedule cheatsheet (every editing key)', bindings: ['?'] },
        { keys: [alt, 'A'], label: 'Toggle Author or Read mode', bindings: ['alt+a'] },
        { keys: [alt, '↑', '↓'], label: 'Reorder a task among siblings (build mode)' },
        {
          keys: [alt, `${mod}G`],
          label: 'Group selected rows into a phase',
          bindings: ['mod+alt+g'],
        },
        { keys: [alt, '⇧', `${mod}G`], label: 'Ungroup a phase', bindings: ['mod+shift+alt+g'] },
        { keys: [`${mod}⇧M`], label: 'Classify a subtree', bindings: ['mod+shift+m'] },
        { keys: [`${mod}⇧K`], label: 'Bulk edit selected rows', bindings: ['mod+shift+k'] },
        { keys: [`${mod}Z`], label: 'Undo the last paste or outline change', bindings: ['mod+z'] },
        {
          keys: ['F8', '⇧F8'],
          label: 'Next or previous row needing attention',
          bindings: ['f8', 'shift+f8'],
        },
        {
          keys: ['F7', '⇧F7'],
          label: 'Next or previous unscheduled task',
          bindings: ['f7', 'shift+f7'],
        },
      ],
    },
    {
      heading: 'Product backlog',
      shortcuts: [
        { keys: [`${mod}⇧M`], label: 'Classify the selected item’s subtree' },
        { keys: [`${mod}Z`], label: 'Undo the last paste' },
      ],
    },
    {
      heading: 'Grid',
      shortcuts: [{ keys: ['⌫'], label: 'Delete selected rows' }],
    },
  ];
}
