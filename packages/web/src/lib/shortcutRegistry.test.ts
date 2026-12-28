import { describe, it, expect } from 'vitest';
import scheduleViewSource from '@/features/schedule/ScheduleView.tsx?raw';
import { boardKeyboardBindings } from '@/features/board/boardView/boardKeyboardBindings';
import { BOARD_KEY_BINDINGS, type BoardKeyboardHandlers } from '@/hooks/useBoardKeyboard';
import type { Task } from '@/types';
import { appShortcutGroups, BOARD_SHORTCUT_GROUPS, type ShortcutGroup } from './shortcutRegistry';

const bound = (groups: ShortcutGroup[]) =>
  new Set(groups.flatMap((g) => g.shortcuts).flatMap((s) => s.bindings ?? []));

/** Table keys whose handler the board never supplies, so the key does nothing. */
const BOARD_UNWIRED: Record<string, keyof BoardKeyboardHandlers> = { c: 'onShowComments' };

describe('shortcut registry conformance (#1783)', () => {
  it('lists every key the board binds', () => {
    const listed = bound(BOARD_SHORTCUT_GROUPS);
    const keys = [...Object.keys(BOARD_KEY_BINDINGS), 'Escape'];
    expect(keys.filter((k) => !listed.has(k) && !(k in BOARD_UNWIRED))).toEqual([]);
  });

  it('lists no board key that the hook does not bind', () => {
    const table = new Set([...Object.keys(BOARD_KEY_BINDINGS), 'Escape']);
    expect([...bound(BOARD_SHORTCUT_GROUPS)].filter((k) => !table.has(k))).toEqual([]);
  });

  it('keeps the unwired allowlist honest: the board supplies none of those handlers', () => {
    const noop = () => {};
    const handlers = boardKeyboardBindings({
      overlayOpen: false,
      focusedTask: { id: 't1' } as Task,
      focusedCardId: 't1',
      focusedColumn: null,
      moveFocusInColumn: noop,
      moveFocusInPhase: noop,
      onEditTask: noop,
      onShowDeps: noop,
      onShowCheatsheet: noop,
      onFocusSearch: noop,
      onOpenFilter: noop,
      onCloseOverlay: noop,
    });
    for (const name of Object.values(BOARD_UNWIRED)) expect(handlers[name]).toBeUndefined();
  });

  it('lists exactly the keys the Schedule view binds', () => {
    const wired = [...scheduleViewSource.matchAll(/out\['([^']+)'\] =/g)].map((m) => m[1]);
    expect(wired.length).toBeGreaterThan(10);
    const listed = bound(appShortcutGroups().filter((g) => g.heading.startsWith('Schedule')));
    expect(wired.filter((k) => !listed.has(k))).toEqual([]);
    expect([...listed].filter((k) => !wired.includes(k))).toEqual([]);
  });
});
