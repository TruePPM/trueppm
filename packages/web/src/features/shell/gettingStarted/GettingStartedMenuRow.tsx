import { announcePolite } from '@/components/emptyStateAnnouncements';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useShellStore } from '@/stores/shellStore';

import {
  useGettingStarted,
  useGettingStartedFocusStore,
  useSetGettingStartedDismissed,
} from './useGettingStarted';

/**
 * The account menu's "Getting started" row (#1413 `D6`): restores a dismissed
 * checklist, expands the rail first if it is collapsed, and hands focus to the
 * panel (its heading, or the phone's summary row). Gated on a mounted host and on
 * the same predicate as the panel (#3272), so a user who
 * will never see the panel never sees a row that restores it.
 */
export function GettingStartedMenuRow({
  onClose,
  className,
}: {
  onClose: () => void;
  className: string;
}) {
  const { eligible, dismissed, remaining } = useGettingStarted();
  const setDismissed = useSetGettingStartedDismissed();
  const setSidebarCollapsed = useShellStore((s) => s.setSidebarCollapsed);
  const requestFocus = useGettingStartedFocusStore((s) => s.requestFocus);
  const isPhone = useBreakpoint() === 'sm';
  const hosted = useGettingStartedFocusStore((s) => s.hosts > 0);
  if (!eligible || !hosted) return null;

  const residual = remaining === 0 ? 'all done' : `${remaining} left`;
  return (
    <button
      type="button"
      onClick={() => {
        onClose();
        if (dismissed) {
          setDismissed.mutate(false);
          announcePolite('Getting started restored.');
        }
        // A phone has no rail to expand, and this would overwrite the saved
        // desktop preference.
        if (!isPhone) setSidebarCollapsed(false, true);
        requestFocus();
      }}
      className={`${className} w-full text-left text-sm text-neutral-text-primary`}
    >
      Getting started
      <span className="ml-1 text-neutral-text-secondary">· {residual}</span>
    </button>
  );
}
