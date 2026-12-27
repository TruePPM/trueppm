import { beforeEach, describe, expect, it, vi } from 'vitest';
import { lastServerAckAt, recordServerAck, useSyncStatusStore } from './syncStatusStore';

describe('syncStatusStore', () => {
  beforeEach(() => {
    useSyncStatusStore.setState({ lastSyncAt: null, pendingPeak: 0 });
  });

  it('moves lastSyncAt forward only', () => {
    useSyncStatusStore.getState().markSynced(2000);
    useSyncStatusStore.getState().markSynced(1000);
    expect(useSyncStatusStore.getState().lastSyncAt).toBe(2000);
  });

  it("reads the acknowledgment time from the server's Date header", () => {
    recordServerAck('Sun, 06 Dec 2026 09:41:00 GMT');
    expect(lastServerAckAt()).toBe(Date.UTC(2026, 11, 6, 9, 41));
  });

  it('falls back to the client clock only when the header is missing or unreadable', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    for (const header of [undefined, 'not a date']) {
      recordServerAck('Sun, 06 Dec 2026 09:41:00 GMT');
      recordServerAck(header);
      expect(lastServerAckAt()).toBe(1_700_000_000_000);
    }
    vi.restoreAllMocks();
  });

  it('grows pendingPeak monotonically while writes are outstanding', () => {
    const { reportPending } = useSyncStatusStore.getState();
    reportPending(2);
    expect(useSyncStatusStore.getState().pendingPeak).toBe(2);
    reportPending(5);
    expect(useSyncStatusStore.getState().pendingPeak).toBe(5);
    // A dip mid-drain does not shrink the peak — progress is measured from it.
    reportPending(3);
    expect(useSyncStatusStore.getState().pendingPeak).toBe(5);
  });

  it('resets pendingPeak to 0 once the queue drains empty', () => {
    const { reportPending } = useSyncStatusStore.getState();
    reportPending(4);
    reportPending(0);
    expect(useSyncStatusStore.getState().pendingPeak).toBe(0);
  });
});
