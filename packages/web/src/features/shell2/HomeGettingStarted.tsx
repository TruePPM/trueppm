import { GettingStartedChecklist } from '@/features/shell/gettingStarted/GettingStartedChecklist';
import { GettingStartedPhoneRow } from '@/features/shell/gettingStarted/GettingStartedPhoneRow';
import { useGettingStartedHost } from '@/features/shell/gettingStarted/useGettingStarted';
import { useBreakpoint } from '@/hooks/useBreakpoint';

import { useWhatMovedVisible } from './whatMoved/useWhatMoved';

/**
 * The getting-started checklist in shell v2: at the top of `/home`, above whichever
 * home the server chose, and nowhere else. A card from `md` up, the collapsed summary
 * row on a phone. Exactly one of the two mounts, and each declares itself the host the
 * account menu's re-open row asks about, so the row is offered only where it works.
 * While the one-time "what moved" notice is up it waits: one teaching surface at a time.
 */
export function HomeGettingStarted() {
  const isPhone = useBreakpoint() === 'sm';
  if (useWhatMovedVisible()) return null;
  // The phone row registers its own host.
  return isPhone ? <GettingStartedPhoneRow /> : <HomeCard />;
}

function HomeCard() {
  useGettingStartedHost(true);
  return <GettingStartedChecklist placement="home" />;
}
