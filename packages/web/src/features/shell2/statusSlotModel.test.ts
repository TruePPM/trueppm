import { describe, expect, it } from 'vitest';
import { resolveStatusSlot, type StatusSlotInput } from './statusSlotModel';

const base: StatusSlotInput = {
  online: true,
  sessionExpired: false,
  sessionReadOnly: false,
  demoReadOnly: false,
  rateLimitDisabled: false,
  sync: { kind: 'synced', lastSyncAt: null },
};

describe('resolveStatusSlot', () => {
  it('names offline changes the server did not save, above the sync machine', () => {
    const m = resolveStatusSlot({
      ...base,
      offlineUnsaved: 2,
      sync: { kind: 'syncing', count: 1, lastSyncAt: null },
    });
    expect(m).toMatchObject({
      kind: 'offline-unsaved',
      label: '2 offline changes not saved',
      tone: 'warn',
      more: 1,
    });
  });

  it('folds unsaved offline changes behind the offline pill, which counts queued outbox writes', () => {
    const m = resolveStatusSlot({
      ...base,
      online: false,
      offlineUnsaved: 1,
      sync: { kind: 'offline', pending: 3, lastSyncAt: null },
    });
    expect(m).toMatchObject({ kind: 'offline', label: 'Offline · 3 changes pending', more: 1 });
    expect(m.folded).toEqual(['1 offline change not saved']);
  });

  it('is a quiet "Synced" when nothing is wrong', () => {
    expect(resolveStatusSlot(base)).toEqual({
      kind: 'synced',
      label: 'Synced',
      tone: 'quiet',
      more: 0,
      folded: [],
    });
  });

  it('offline wins over everything and carries the pending count', () => {
    const m = resolveStatusSlot({
      ...base,
      online: false,
      sessionExpired: true,
      demoReadOnly: true,
      rateLimitDisabled: true,
      sync: { kind: 'offline', pending: 3, lastSyncAt: null },
    });
    expect(m.kind).toBe('offline');
    expect(m.label).toBe('Offline · 3 changes pending');
    expect(m.tone).toBe('warn');
    expect(m.more).toBe(3);
    expect(m.folded).toEqual([
      'Session expired',
      'Read-only demo · no live updates',
      'Rate limiting off',
    ]);
  });

  it('singularises one pending change', () => {
    expect(
      resolveStatusSlot({
        ...base,
        online: false,
        sync: { kind: 'offline', pending: 1, lastSyncAt: null },
      }).label,
    ).toBe('Offline · 1 change pending');
  });

  // #4296: a sibling tab's refresh holding the lock is named, quietly.
  it('says "Signing in…" while waiting on a sibling tab, quietly, above demo', () => {
    const m = resolveStatusSlot({ ...base, waitingOnSiblingTab: true, demoReadOnly: true });
    expect(m.kind).toBe('signing-in');
    expect(m.label).toBe('Signing in…');
    expect(m.tone).toBe('quiet');
    expect(m.folded).toEqual(['Read-only demo · no live updates']);
  });

  it('drops "Signing in…" once the session has expired, which is the fact to act on', () => {
    const m = resolveStatusSlot({ ...base, waitingOnSiblingTab: true, sessionExpired: true });
    expect(m.kind).toBe('session');
    expect(m.more).toBe(0);
  });

  it('session outranks demo, and the read-only escape is named', () => {
    const m = resolveStatusSlot({
      ...base,
      sessionExpired: true,
      sessionReadOnly: true,
      demoReadOnly: true,
    });
    expect(m.kind).toBe('session');
    expect(m.label).toBe('Session expired · read-only');
    expect(m.more).toBe(1);
  });

  it('demo outranks rate-limit', () => {
    const m = resolveStatusSlot({ ...base, demoReadOnly: true, rateLimitDisabled: true });
    expect(m.kind).toBe('demo');
    expect(m.more).toBe(1);
  });

  it('a failed write surfaces when nothing above it is active, and folds under demo', () => {
    const sync = { kind: 'error', errorCount: 2, lastError: 'boom', lastSyncAt: null } as const;
    expect(resolveStatusSlot({ ...base, sync })).toMatchObject({
      kind: 'sync-error',
      label: '2 writes failed',
      more: 0,
    });
    expect(resolveStatusSlot({ ...base, demoReadOnly: true, sync })).toMatchObject({
      kind: 'demo',
      more: 1,
    });
  });

  it('stale live updates and syncing are reported, syncing quietly', () => {
    expect(resolveStatusSlot({ ...base, sync: { kind: 'stale', lastSyncAt: null } })).toMatchObject(
      {
        kind: 'sync-stale',
        tone: 'warn',
      },
    );
    expect(
      resolveStatusSlot({ ...base, sync: { kind: 'syncing', count: 4, lastSyncAt: null } }),
    ).toMatchObject({
      kind: 'syncing',
      label: 'Syncing 4…',
      tone: 'quiet',
    });
  });

  it('never double-counts offline through the sync machine', () => {
    // The sync status says offline too; that must not appear a second time in `more`.
    const m = resolveStatusSlot({
      ...base,
      online: false,
      sync: { kind: 'offline', pending: 0, lastSyncAt: null },
    });
    expect(m).toMatchObject({ kind: 'offline', label: 'Offline', more: 0 });
  });
});
