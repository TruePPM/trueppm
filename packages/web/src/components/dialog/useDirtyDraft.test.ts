import { describe, it, expect } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useDirtyDraft } from './useDirtyDraft';

interface Draft {
  name: string;
  points: number | null;
}

describe('useDirtyDraft', () => {
  it('starts clean and mirrors the initial value in both draft and baseline', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));
    expect(result.current.dirty).toBe(false);
    expect(result.current.draft).toEqual({ name: 'Alpha', points: 3 });
    expect(result.current.baseline).toEqual({ name: 'Alpha', points: 3 });
  });

  it('goes dirty when a field changes and clean again when it returns to baseline', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));

    act(() => result.current.setField('name', 'Beta'));
    expect(result.current.dirty).toBe(true);
    expect(result.current.draft.name).toBe('Beta');

    // Typing the original value back clears dirty (structural, not identity, compare).
    act(() => result.current.setField('name', 'Alpha'));
    expect(result.current.dirty).toBe(false);
  });

  it('reset() reverts the draft to the baseline (Cancel)', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));

    act(() => result.current.setField('points', 8));
    expect(result.current.dirty).toBe(true);

    act(() => result.current.reset());
    expect(result.current.draft).toEqual({ name: 'Alpha', points: 3 });
    expect(result.current.dirty).toBe(false);
  });

  it('commit() adopts the current draft as the new baseline (post-save)', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));

    act(() => result.current.setField('name', 'Gamma'));
    act(() => result.current.commit());

    expect(result.current.dirty).toBe(false);
    expect(result.current.baseline.name).toBe('Gamma');
    // A subsequent edit is dirty again relative to the new baseline.
    act(() => result.current.setField('name', 'Delta'));
    expect(result.current.dirty).toBe(true);
  });

  it('markSaved(sent) re-baselines to the submitted snapshot without touching the live draft (#3658)', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));

    act(() => result.current.setField('name', 'Sent'));
    const sent = result.current.draft;
    // The user keeps typing while the save request is in flight.
    act(() => result.current.setField('name', 'Typed mid-save'));
    act(() => result.current.markSaved(sent));

    expect(result.current.baseline).toEqual({ name: 'Sent', points: 3 });
    expect(result.current.draft.name).toBe('Typed mid-save');
    // The unsent keystroke is still an unsaved change, so a close still guards it.
    expect(result.current.dirty).toBe(true);
  });

  it('markSaved(sent) clears dirty when nothing changed during the save', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));

    act(() => result.current.setField('points', 8));
    const sent = result.current.draft;
    act(() => result.current.markSaved(sent));

    expect(result.current.dirty).toBe(false);
    expect(result.current.baseline.points).toBe(8);
  });

  it('commit(next) adopts an explicit value as the baseline and draft', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));

    act(() => result.current.commit({ name: 'Server', points: 13 }));
    expect(result.current.draft).toEqual({ name: 'Server', points: 13 });
    expect(result.current.dirty).toBe(false);
  });

  it('does not auto-resync when the initial argument changes (no clobber of an edit)', () => {
    const { result, rerender } = renderHook(
      ({ init }: { init: Draft }) => useDirtyDraft<Draft>(init),
      { initialProps: { init: { name: 'Alpha', points: 3 } } },
    );

    act(() => result.current.setField('name', 'Editing…'));
    // A concurrent server update arrives as a new initial prop — must NOT clobber.
    rerender({ init: { name: 'ServerRenamed', points: 3 } });

    expect(result.current.draft.name).toBe('Editing…');
    expect(result.current.dirty).toBe(true);
  });

  it('commitField re-baselines ONE field, leaving other pending edits dirty (#1985)', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));

    // Two pending edits.
    act(() => result.current.setField('name', 'Editing…'));
    act(() => result.current.setField('points', 8));
    expect(result.current.dirty).toBe(true);

    // A side-write re-baselines only `points` to the server-applied value.
    act(() => result.current.commitField('points', 13));
    expect(result.current.draft.points).toBe(13);
    expect(result.current.baseline.points).toBe(13);
    // The other pending edit survives and the form is still dirty for it.
    expect(result.current.draft.name).toBe('Editing…');
    expect(result.current.baseline.name).toBe('Alpha');
    expect(result.current.dirty).toBe(true);
  });

  it('commitField on the last pending field clears the dirty flag', () => {
    const { result } = renderHook(() => useDirtyDraft<Draft>({ name: 'Alpha', points: 3 }));
    act(() => result.current.setField('points', 8));
    act(() => result.current.commitField('points', 8));
    expect(result.current.dirty).toBe(false);
  });
});

describe('Cancel during an in-flight save (#2062)', () => {
  it('markSaved(sent) after reset() leaves the reverted draft dirty, never silently baselined', () => {
    const { result } = renderHook(() => useDirtyDraft({ name: 'old' }));
    act(() => result.current.setField('name', 'new'));
    const sent = result.current.draft; // handleSave captures this when the PATCH goes out
    act(() => result.current.reset()); // Cancel while the PATCH is in flight
    act(() => result.current.markSaved(sent)); // PATCH lands
    expect(result.current.baseline).toEqual({ name: 'new' });
    expect(result.current.draft).toEqual({ name: 'old' });
    expect(result.current.dirty).toBe(true);
  });
});
