import { GettingStartedChecklist } from '@/features/shell/gettingStarted/GettingStartedChecklist';
import { GettingStartedPhoneRow } from '@/features/shell/gettingStarted/GettingStartedPhoneRow';
import { useGettingStartedHost } from '@/features/shell/gettingStarted/useGettingStarted';
import { useBreakpoint } from '@/hooks/useBreakpoint';

/**
 * The getting-started checklist in shell v2: at the top of `/home`, above whichever
 * home the server chose, and nowhere else. A card from `md` up, the collapsed summary
 * row on a phone. Exactly one of the two mounts, and each declares itself the host the
 * account menu's re-open row asks about, so the row is offered only where it works.
 */
export function HomeGettingStarted() {
  // The phone row registers its own host.
  return useBreakpoint() === 'sm' ? <GettingStartedPhoneRow /> : <HomeCard />;
}

function HomeCard() {
  useGettingStartedHost(true);
  return <GettingStartedChecklist placement="home" />;
}
