import { describe, expect, it } from 'vitest';
import { resolveStatusSlot, type StatusSlotInput } from './statusSlotModel';

const base: StatusSlotInput = {
  online: true,
  sessionExpired: false,
  sessionReadOnly: false,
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
      rateLimitDisabled: true,
      sync: { kind: 'offline', pending: 3, lastSyncAt: null },
    });
    expect(m.kind).toBe('offline');
    expect(m.label).toBe('Offline · 3 changes pending');
    // Neutral: the changes are waiting, not failed (AC6.11).
    expect(m.tone).toBe('quiet');
    expect(m.more).toBe(2);
    expect(m.folded).toEqual(['Session expired', 'Rate limiting off']);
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
  it('says "Signing in…" while waiting on a sibling tab, quietly', () => {
    const m = resolveStatusSlot({ ...base, waitingOnSiblingTab: true, rateLimitDisabled: true });
    expect(m.kind).toBe('signing-in');
    expect(m.label).toBe('Signing in…');
    expect(m.tone).toBe('quiet');
    expect(m.folded).toEqual(['Rate limiting off']);
  });

  it('drops "Signing in…" once the session has expired, which is the fact to act on', () => {
    const m = resolveStatusSlot({ ...base, waitingOnSiblingTab: true, sessionExpired: true });
    expect(m.kind).toBe('session');
    expect(m.more).toBe(0);
  });

  it('session outranks rate-limit, and the read-only escape is named', () => {
    const m = resolveStatusSlot({
      ...base,
      sessionExpired: true,
      sessionReadOnly: true,
      rateLimitDisabled: true,
    });
    expect(m.kind).toBe('session');
    expect(m.label).toBe('Session expired · read-only');
    expect(m.more).toBe(1);
  });

  it('a failed write surfaces when nothing above it is active, and folds under rate-limit', () => {
    const sync = { kind: 'error', errorCount: 2, lastError: 'boom', lastSyncAt: null } as const;
    expect(resolveStatusSlot({ ...base, sync })).toMatchObject({
      kind: 'sync-error',
      label: '2 changes not saved',
      tone: 'critical',
      more: 0,
    });
    expect(resolveStatusSlot({ ...base, rateLimitDisabled: true, sync })).toMatchObject({
      kind: 'rate-limit',
      more: 1,
    });
  });

  it('carries the acknowledged time on Synced, and only there', () => {
    expect(resolveStatusSlot({ ...base, syncedAt: '09:41' }).label).toBe('Synced · 09:41');
    expect(resolveStatusSlot({ ...base, syncedAt: null }).label).toBe('Synced');
    expect(resolveStatusSlot({ ...base, syncedAt: '09:41', notSaved: 1 }).label).toBe(
      '1 change not saved',
    );
  });

  it('keeps a refused change counted while offline', () => {
    const m = resolveStatusSlot({
      ...base,
      online: false,
      sync: { kind: 'offline', pending: 3, lastSyncAt: null },
      notSaved: 2,
    });
    expect(m.label).toBe('Offline · 3 changes pending');
    expect(m.folded).toEqual(['2 changes not saved']);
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

describe('resolveStatusSlot: background operations and refused live updates', () => {
  it('names running background operations and folds them behind a higher condition', () => {
    expect(resolveStatusSlot({ ...base, backgroundRuns: 1 })).toMatchObject({
      kind: 'background',
      label: '1 background operation running',
      tone: 'quiet',
    });
    const busy = resolveStatusSlot({
      ...base,
      sync: { kind: 'syncing', count: 2, lastSyncAt: null },
      backgroundRuns: 2,
    });
    expect(busy).toMatchObject({ kind: 'syncing', folded: ['2 background operations running'] });
  });

  it('says No live updates instead of Synced for a refused role', () => {
    const m = resolveStatusSlot({ ...base, liveRefused: true, syncedAt: '09:41' });
    expect(m).toMatchObject({ kind: 'no-live', label: 'No live updates', tone: 'quiet', more: 0 });
  });

  it('says neither while offline', () => {
    const m = resolveStatusSlot({
      ...base,
      online: false,
      sync: { kind: 'offline', pending: 0, lastSyncAt: null },
      liveRefused: true,
      backgroundRuns: 3,
    });
    expect(m).toMatchObject({ kind: 'offline', more: 0 });
  });
});
