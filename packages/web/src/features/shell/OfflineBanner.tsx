import { useEffect, useRef, useState } from 'react';
import { WarningIcon } from '@/components/Icons';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { usePendingWriteCount } from '@/hooks/useSyncStatus';
import { isQueued, needsAttention, useOutboxStore } from '@/lib/pwa/outbox';

/**
 * Below `md` the banner is a bottom sheet (#5246): `order-1` seats it under the
 * page content and above the bottom nav, which takes `order-2`. It stays in flow,
 * so it never covers either. From `md` up it is the strip under the TopBar. Both
 * are one DOM node, so the live region is never remounted by a resize.
 */
const SHEET =
  'order-1 flex min-h-11 items-center justify-center gap-2 rounded-t-card border-t px-4 pt-3 ' +
  'pb-[max(0.75rem,env(safe-area-inset-bottom))] text-xs font-medium shadow-pop ' +
  'md:order-none md:min-h-0 md:rounded-none md:border-b md:border-t-0 md:py-1.5 md:shadow-none';

/**
 * While the phone sheet is showing, publishes the distance from the viewport
 * bottom to the sheet's top edge as `--offline-banner-top` on the root element.
 * Fixed controls don't take part in the flex column, so they offset themselves
 * with `bottom-[max(<own offset>,var(--offline-banner-top,0px))]`. Unset from
 * `md` up, where the banner is at the top, and whenever it is hidden.
 */
function usePublishSheetTop(visible: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!visible || !el) return;
    const root = document.documentElement;
    const phone = window.matchMedia?.('(max-width: 767px)');
    const publish = () => {
      if (phone?.matches) {
        const top = window.innerHeight - el.getBoundingClientRect().top;
        root.style.setProperty('--offline-banner-top', `${Math.ceil(top)}px`);
      } else {
        root.style.removeProperty('--offline-banner-top');
      }
    };
    publish();
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish);
    resize?.observe(el);
    // The bottom nav mounts and unmounts by route, which moves the sheet
    // without resizing it.
    const siblings = new MutationObserver(publish);
    if (el.parentElement) siblings.observe(el.parentElement, { childList: true });
    window.addEventListener('resize', publish);
    return () => {
      resize?.disconnect();
      siblings.disconnect();
      window.removeEventListener('resize', publish);
      root.style.removeProperty('--offline-banner-top');
    };
  }, [visible]);
  return ref;
}

/**
 * Global connectivity indicator (WCAG 4.1.3 status messages).
 *
 * Offline handling elsewhere is reactive — a write fails, then a toast appears.
 * This banner is the proactive signal: it tells the user they're offline *before*
 * they attempt a mutation, so an optimistic create that will later fail isn't a
 * silent surprise. Rendered just below the TopBar in `AppShell`.
 *
 * `role="status" aria-live="polite"` announces the state change to assistive tech
 * without interrupting. The live region is mounted permanently so going offline
 * injects text into an already-present node — a region mounted at the same instant
 * as its content is not reliably announced (#2203). When online it collapses to
 * `sr-only` (no children, no layout footprint) rather than unmounting.
 *
 * Three states (ADR-1523, #1427): `offline` → `syncing` (back online while writes
 * queued offline are still draining, with their count) → cleared. Coming back
 * online with nothing queued clears it at once. `pendingWrites` comes from
 * {@link ConnectedOfflineBanner}: the in-memory paused writes plus the persistent
 * outbox's queued entries. The default keeps this component provider-free.
 *
 * A fourth, online-only state is the outbox's dead-letter count (ADR-1523 §6
 * Durable Execution 8): `needsAttention` entries the server refused, that
 * conflicted, or that expired unsent. Without it a refused offline change would
 * be silent once the user left My Work, where each entry is listed.
 */
export function OfflineBanner({
  pendingWrites = 0,
  needsAttention: attention = 0,
}: {
  pendingWrites?: number;
  needsAttention?: number;
}) {
  const offline = !useOnlineStatus();
  // Latched when the connection drops; released once the queue has drained online.
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => {
    if (offline) setReconnecting(true);
    else if (pendingWrites === 0) setReconnecting(false);
  }, [offline, pendingWrites]);
  const syncing = !offline && reconnecting && pendingWrites > 0;
  const attentionOnly = !offline && !syncing && attention > 0;

  const ref = usePublishSheetTop(offline || syncing || attentionOnly);

  return (
    <div
      ref={ref}
      role="status"
      aria-live="polite"
      className={
        offline || attentionOnly
          ? `${SHEET} border-semantic-at-risk bg-semantic-at-risk-bg text-semantic-at-risk`
          : syncing
            ? `${SHEET} border-brand-primary/40 bg-brand-primary/5 text-neutral-text-primary`
            : 'sr-only'
      }
    >
      {attentionOnly && (
        <>
          <WarningIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
          {attention} {attention === 1 ? 'change' : 'changes'} made offline{' '}
          {attention === 1 ? 'wasn’t' : 'weren’t'} saved — review on My Work.
        </>
      )}
      {syncing && (
        <>
          Back online — syncing {pendingWrites} {pendingWrites === 1 ? 'change' : 'changes'} made
          offline…
        </>
      )}
      {offline && (
        <>
          <WarningIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
          {/* #2028: honest copy. Most offline edits live in an in-memory queue that a
              reload discards, so tell the user to keep the tab open, and name the
              refuse-class (scheduling drags aren't queued at all). */}
          You&rsquo;re offline — edits sync when you reconnect. Keep this tab open; scheduling
          changes need a connection.
        </>
      )}
    </div>
  );
}

/**
 * The shell's banner, fed the live count of queued writes: TanStack's in-memory
 * paused mutations plus the persistent outbox (the two never hold the same write:
 * the outbox kinds resolve their mutation as soon as they are queued). Needs a
 * QueryClient.
 */
export function ConnectedOfflineBanner() {
  const paused = usePendingWriteCount();
  const entries = useOutboxStore((s) => s.entries);
  const queued = entries.filter(isQueued).length;
  const attention = entries.filter(needsAttention).length;
  return <OfflineBanner pendingWrites={paused + queued} needsAttention={attention} />;
}
