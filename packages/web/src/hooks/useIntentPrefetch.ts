import { useCallback, useContext, useEffect, useRef, type PointerEvent } from 'react';
import { QueryClientContext, type QueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/authStore';

/** How long a pointer or focus must rest before it counts as intent. */
export const INTENT_DWELL_MS = 100;

/** Starts one destination's first read. Built in `destinationPrefetch.ts`. */
export type Prefetch = (client: QueryClient) => unknown;

/** Props to spread on a navigation control. Empty when there is nothing to prefetch. */
export interface IntentHandlers {
  onPointerEnter?: (e: PointerEvent) => void;
  onPointerLeave?: () => void;
  onPointerDown?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

interface NetworkInformation {
  saveData?: boolean;
  effectiveType?: string;
}

/**
 * Whether a speculative read is welcome now. Refused when the person asked to
 * save data, on 2G or offline, when signed out, and once the session is known to
 * be expired. A token that has lapsed unnoticed is not detected here: that read
 * goes through the API client's interceptor like any other.
 */
export function canPrefetch(): boolean {
  const { sessionExpired, isAuthenticated } = useAuthStore.getState();
  if (sessionExpired || !isAuthenticated) return false;
  if (navigator.onLine === false) return false;
  const { connection } = navigator as Navigator & { connection?: NetworkInformation };
  return !(connection?.saveData || connection?.effectiveType?.endsWith('2g'));
}

/**
 * Starts a destination's read when the person shows intent: hover or keyboard
 * focus that rests for {@link INTENT_DWELL_MS} (so sweeping the rail or tabbing
 * through it does not fire every destination), or a press at once (touch has no
 * hover). One timer per caller, so moving to a sibling cancels the last one.
 *
 * Returns `bind(prefetch)`; a failed prefetch is silent, and the page shows its
 * own error state if it is opened.
 */
export function useIntentPrefetch(): (prefetch: Prefetch | undefined) => IntentHandlers {
  // The context, not `useQueryClient`, which throws: navigation chrome must render
  // with no provider, and then there is simply nothing to warm.
  const client = useContext(QueryClientContext);
  const timer = useRef<number | undefined>(undefined);
  const cancel = useCallback(() => window.clearTimeout(timer.current), []);
  useEffect(() => cancel, [cancel]);

  return useCallback(
    (prefetch) => {
      if (!prefetch) return {};
      const run = () => {
        cancel();
        // Re-checked when the timer fires: the session may have ended meanwhile.
        if (!client || !canPrefetch()) return;
        try {
          void prefetch(client);
        } catch {
          // Speculative work must never surface as an error.
        }
      };
      const schedule = () => {
        cancel();
        timer.current = window.setTimeout(run, INTENT_DWELL_MS);
      };
      return {
        onPointerEnter: (e) => {
          // A touch "enter" is the start of a tap or a scroll; the press covers it.
          if (e.pointerType !== 'touch') schedule();
        },
        onPointerLeave: cancel,
        onPointerDown: run,
        onFocus: schedule,
        onBlur: cancel,
      };
    },
    [client, cancel],
  );
}
