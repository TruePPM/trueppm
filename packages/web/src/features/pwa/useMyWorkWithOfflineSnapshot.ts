/**
 * My Work with the offline fallback (ADR-1523 §4, #1427). See `lib/pwa/pwaStore`
 * for the storage rules (user binding, TTL, purge).
 */
import { useEffect, useState } from 'react';
import { useMyWork, type MyWorkPage } from '@/hooks/useMyWork';
import type { InfiniteData } from '@tanstack/react-query';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { isSameUser } from '@/lib/userId';
import {
  isNetworkFailure,
  loadMyWorkSnapshot,
  purgePwaUserData,
  saveMyWorkSnapshot,
  type MyWorkSnapshot,
} from '@/lib/pwa/pwaStore';

type MyWorkQuery = ReturnType<typeof useMyWork>;

/** The `useMyWork` fields the page reads, plus the offline-copy facts. */
export interface MyWorkWithSnapshot {
  data: MyWorkQuery['data'];
  isLoading: boolean;
  error: MyWorkQuery['error'];
  fetchNextPage: MyWorkQuery['fetchNextPage'];
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  refetch: MyWorkQuery['refetch'];
  /** When the page is rendering the saved copy: the time it was saved. */
  snapshotSavedAt: number | null;
  /** Offline with nothing saved on this device yet. */
  offlineWithoutSnapshot: boolean;
}

/**
 * The device's saved My Work, read while `wanted` (the live list is out of reach).
 * The one place the copy is bound to its owner: another user's is never returned
 * once the signed-in user is known. Before that (a cold offline launch), the purge
 * on sign-out and sign-in is what protects it.
 * `checked` goes true once storage has answered, with or without a copy.
 */
export function useSavedMyWork(wanted: boolean): {
  snapshot: MyWorkSnapshot | null;
  checked: boolean;
} {
  const { user } = useCurrentUser();
  const userId = user ? String(user.id) : null;
  const [snapshot, setSnapshot] = useState<MyWorkSnapshot | null>(null);
  const [checked, setChecked] = useState(false);
  const foreign = !!userId && !!snapshot && !isSameUser(snapshot.userId, userId);

  // A different signed-in user must never see the previous user's copy.
  useEffect(() => {
    if (!foreign) return;
    setSnapshot(null);
    // The outbox stays: the replayer deletes the previous user's entries once this
    // user is confirmed, and a full purge here could take this user's own with it.
    void purgePwaUserData({ keepOutbox: true });
  }, [foreign]);

  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    void loadMyWorkSnapshot().then((snap) => {
      if (cancelled) return;
      setSnapshot(snap);
      setChecked(true);
    });
    return () => {
      cancelled = true;
    };
  }, [wanted]);

  return { snapshot: foreign ? null : snapshot, checked };
}

/**
 * Keeps the device's saved copy current: writes each live `/me/work/` load for
 * the signed-in user. Every page that shows the person's work calls it (My Work,
 * and shell v2's contributor home, which is where a contributor lands), so the
 * copy exists whether or not they ever open `/me/work`.
 */
export function useSaveMyWorkSnapshot(data: MyWorkQuery['data']): void {
  const { user } = useCurrentUser();
  const userId = user ? String(user.id) : null;
  useEffect(() => {
    if (data && userId) void saveMyWorkSnapshot(userId, data);
  }, [data, userId]);
}

/**
 * `useMyWork`, plus the offline fallback: saves each successful load and, when
 * the network is unreachable and there is no live data, serves the saved copy.
 */
export function useMyWorkWithOfflineSnapshot(): MyWorkWithSnapshot {
  const query = useMyWork();
  const online = useOnlineStatus();
  useSaveMyWorkSnapshot(query.data);

  const unreachable = !query.data && (!online || isNetworkFailure(query.error));
  const { snapshot, checked } = useSavedMyWork(unreachable);

  const base = {
    fetchNextPage: query.fetchNextPage,
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    refetch: query.refetch,
  };
  if (unreachable && snapshot) {
    const saved: InfiniteData<MyWorkPage> = snapshot.data;
    return {
      ...base,
      data: saved,
      error: null,
      isLoading: false,
      snapshotSavedAt: snapshot.savedAt,
      offlineWithoutSnapshot: false,
    };
  }
  return {
    ...base,
    data: query.data,
    error: query.error,
    isLoading: query.isLoading,
    snapshotSavedAt: null,
    offlineWithoutSnapshot: unreachable && checked && !snapshot,
  };
}
