import { useToastStore, TOAST_ACTION_DURATION_MS, UNDO_WINDOW_MS } from './toastStore';
import type { ToastAction, ToastInput, ToastLink, ToastVariant } from './toastStore';

/**
 * Imperative toast API (v2 fluidity, ADR-0126; issue 1225). Callable from
 * anywhere — mutation `onSuccess` callbacks, event handlers, plain modules —
 * without a React hook, because it reads the store via `getState()`. Backs the
 * global `ToastHost` mounted once in `AppShell`.
 *
 * Use for app-wide confirmations only. Board-local transient notices stay in
 * `BoardDropNotice` (web rule 170 — do not route those here).
 */
function show(message: string, variant: ToastVariant, durationMs?: number): string {
  return useToastStore.getState().push({ message, variant, durationMs });
}

export const toast = {
  success: (message: string, durationMs?: number) => show(message, 'success', durationMs),
  info: (message: string, durationMs?: number) => show(message, 'info', durationMs),
  error: (message: string, durationMs?: number) => show(message, 'error', durationMs),
  /**
   * A neutral toast carrying one inline link (#4502). Dwells as long as an action
   * toast so the link can be reached.
   */
  linked: (message: string, link: ToastLink) =>
    useToastStore
      .getState()
      .push({ message, link, variant: 'info', durationMs: TOAST_ACTION_DURATION_MS }),
  /** A success-toned toast with celebratory copy (e.g. the task-complete moment). */
  warm: (message: string, durationMs?: number) => show(message, 'success', durationMs),
  /**
   * A toast carrying a single inline action button (issue 1113) — the "Deleted — Undo"
   * affordance. Dwells longer (`TOAST_ACTION_DURATION_MS`) so the user can reach the
   * button on a phone, and an Undo gets the shared `UNDO_WINDOW_MS`. Defaults to the neutral `info` tone; pass `variant` to override.
   *
   * Pass `trailBacked: true` **only** if this action is also recorded somewhere that
   * outlives the pill — a session trail, a server ledger — so a user who loses the
   * toast can still reach the undo. It governs whether a later actionable toast may
   * displace this one (#3149 D6); left `false`, a later one queues behind it instead.
   * A task delete sets it: ⌘Z and Trash both still reach that undo.
   */
  action: (
    message: string,
    action: ToastAction,
    opts?: Pick<
      ToastInput,
      'variant' | 'durationMs' | 'trailBacked' | 'detail' | 'detailOptional' | 'link'
    >,
  ) =>
    useToastStore.getState().push({
      message,
      action,
      detail: opts?.detail,
      detailOptional: opts?.detailOptional,
      link: opts?.link,
      variant: opts?.variant ?? 'info',
      durationMs:
        opts?.durationMs ?? (action.label === 'Undo' ? UNDO_WINDOW_MS : TOAST_ACTION_DURATION_MS),
      trailBacked: opts?.trailBacked ?? false,
    }),
  dismiss: (id: string) => useToastStore.getState().dismiss(id),
};
