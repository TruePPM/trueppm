import { useLocation, Link } from 'react-router';
import { useShellStore } from '@/stores/shellStore';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useUnreadNotificationCount } from '@/hooks/useNotifications';
import { usePinned } from '@/hooks/usePins';
import { useProjectId } from '@/hooks/useProjectId';
import { useProgramId } from '@/hooks/useProgramId';
import { programPath, projectPath } from '@/lib/refPath';
import { ArrowLeftIcon, ArrowRightIcon, LogoMark } from '@/components/Icons';
import { UserMenu } from '@/features/shell/UserMenu';
import { useCommandPaletteStore } from '@/stores/commandPaletteStore';
import { Tooltip } from '@/components/Tooltip';
import { resolveRailItems, type RailItem } from './railItems';
import { WorkFlyout } from './WorkFlyout';
import { HOME_PATH } from './homeModel';
import { ARRANGE_PINS_PATH, MAX_RAIL_PINS } from './workModel';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { useIntentPrefetch, type IntentHandlers } from '@/hooks/useIntentPrefetch';
import { railPrefetch } from '@/hooks/destinationPrefetch';

/**
 * The item row recipe. 44px tall (rule 5) rather than the design's 32: the floor
 * is a floor. Labels stay in the DOM as `sr-only` when the rail is collapsed so
 * the accessible name never changes with width (rule 330(d)).
 */
const ROW =
  'group relative flex h-11 items-center gap-2.5 rounded-md px-2.5 text-sm font-medium text-p1-text-2 no-underline ' +
  'hover:bg-p1-surface-2 hover:text-p1-text-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-focus ' +
  'focus-visible:ring-offset-2 focus-visible:ring-offset-p1-surface-0 aria-[current=true]:bg-p1-brand-tint aria-[current=true]:text-p1-text-1';

/**
 * A plain `Link`, not `NavLink`: NavLink overrides `aria-current` with its own
 * URL match, and that match is wrong for this rail — Work points at `/programs`
 * but is "current" on every project route, and Home points at the server's
 * landing path (often a project) but must NOT be current inside the work tree.
 * Active state is resolved once in `resolveRailItems` so the rail, the phone bar
 * and the tests agree. `aria-current="true"` (a current location), not `"page"`:
 * the rail says which tree you are in, the tab row says which page.
 *
 * Icon-only at 64px, so the label rides in a Tooltip as well as `sr-only` (rule 287).
 */
function RailRow({
  item,
  collapsed,
  intent,
}: {
  item: RailItem;
  collapsed: boolean;
  intent: IntentHandlers;
}) {
  const { Icon } = item;
  const link = (
    <Link
      to={item.to}
      aria-current={item.active ? 'true' : undefined}
      className={`${ROW} ${collapsed ? 'justify-center px-0' : ''}`}
    >
      <Icon
        className={`h-4 w-4 shrink-0 ${item.active ? 'text-p1-brand' : ''}`}
        aria-hidden="true"
      />
      <span className={collapsed ? 'sr-only' : 'truncate'}>{item.label}</span>
      {item.badge !== undefined && (
        <span
          className={[
            'rounded-full bg-p1-surface-3 font-mono text-xs leading-4 text-p1-text-1 tabular-nums',
            collapsed
              ? 'absolute right-1 top-1 min-w-[16px] px-1 text-center'
              : 'ml-auto min-w-[20px] px-1.5 text-center',
          ].join(' ')}
        >
          <span className="sr-only">{item.label === 'Inbox' ? 'unread' : 'pending'}: </span>
          {item.badge}
        </span>
      )}
    </Link>
  );
  // On a wrapper, not the link: Tooltip replaces its child's pointer and focus
  // handlers. `contents` keeps the wrapper out of the layout.
  return (
    <div className="contents" {...intent}>
      {collapsed ? (
        <Tooltip content={item.label} describe={false}>
          {link}
        </Tooltip>
      ) : (
        link
      )}
    </div>
  );
}

export interface Rail2Props {
  /** Collapsed to the 64px icon rail — the caller folds viewport width and the user's choice. */
  collapsed: boolean;
  /**
   * Whether expanding is possible at this width. Between 768 and 1279px the rail
   * is collapsed by the shell, not by the person, so an Expand control there
   * would flip the saved preference without changing anything on screen.
   */
  canExpand: boolean;
}

/**
 * The five-item global rail: Home · Inbox · Work · People · Agents, then the
 * person's pins, then the only identity in the app. It answers "where am I";
 * the context header's tab row answers "how am I looking at it". No health
 * dots, no view list, no gear — those were the four jobs that grew the v1
 * sidebar to 2,000 lines.
 */
export function Rail2({ collapsed, canExpand }: Rail2Props) {
  const { pathname } = useLocation();
  const { user } = useCurrentUser();
  const { count: inboxCount } = useUnreadNotificationCount();
  const { data: pins } = usePinned();
  const projectId = useProjectId();
  const programId = useProgramId();
  const toggleSidebar = useShellStore((s) => s.toggleSidebar);
  const openQuickLog = useCommandPaletteStore((s) => s.openQuickLog);
  const logTimeOff = useCapabilities().isPathOff('/me/timesheet');
  const intent = useIntentPrefetch();

  const { isPathOff } = useCapabilities();
  const items = resolveRailItems({
    pathname,
    landingPath: HOME_PATH,
    inboxCount,
    agentsCount: 0,
  }).filter((item) => !isPathOff(item.to));

  const visiblePins = (pins ?? []).slice(0, MAX_RAIL_PINS);

  return (
    <aside
      aria-label="Primary navigation"
      data-collapsed={collapsed ? 'true' : 'false'}
      className={`flex h-full shrink-0 flex-col gap-0.5 bg-p1-surface-0 p-2 text-p1-text-1 ${collapsed ? 'w-16' : 'w-[248px]'}`}
    >
      <div
        className={`mb-2 flex h-11 items-center gap-2.5 px-2 ${collapsed ? 'justify-center px-0' : ''}`}
      >
        <LogoMark className="h-7 w-7 shrink-0" aria-hidden="true" />
        <span className={collapsed ? 'sr-only' : 'truncate font-semibold'}>TruePPM</span>
        {!collapsed && (
          <Tooltip content="Collapse navigation" describe={false}>
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label="Collapse navigation"
              className="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-p1-text-3 hover:bg-p1-surface-2 hover:text-p1-text-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-focus focus-visible:ring-offset-2 focus-visible:ring-offset-p1-surface-0"
            >
              <ArrowLeftIcon className="h-4 w-4" aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>

      <nav aria-label="Destinations" className="flex flex-col gap-0.5">
        {items.map((item) =>
          item.key === 'work' && collapsed ? (
            <WorkFlyout key={item.key} item={item} intent={intent(railPrefetch(item.key))} />
          ) : (
            <RailRow
              key={item.key}
              item={item}
              collapsed={collapsed}
              intent={intent(railPrefetch(item.key, user?.landing))}
            />
          ),
        )}
      </nav>

      {!collapsed && visiblePins.length > 0 && (
        <nav aria-label="Pinned" className="mt-3 flex flex-col gap-0.5">
          <div className="flex min-h-11 items-center justify-between px-2.5 text-xs font-medium text-p1-text-3">
            Pinned
            {visiblePins.length > 1 && (
              <Link
                to={ARRANGE_PINS_PATH}
                aria-label="Arrange pins"
                className="-mr-2.5 flex h-11 items-center rounded-md px-2.5 text-p1-text-2 no-underline hover:bg-p1-surface-2 hover:text-p1-text-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-p1-focus"
              >
                Arrange
              </Link>
            )}
          </div>
          {visiblePins.map((pin) => {
            const to =
              pin.kind === 'program'
                ? programPath({ id: pin.id, code: pin.code }, 'overview')
                : projectPath({ id: pin.id, code: pin.code });
            const active = pin.kind === 'project' ? pin.id === projectId : pin.id === programId;
            return (
              <Link
                key={`${pin.kind}:${pin.id}`}
                to={to}
                aria-current={active ? 'true' : undefined}
                className={`${ROW} font-normal`}
              >
                <span
                  className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded bg-p1-surface-3 text-xs font-semibold text-p1-text-2"
                  aria-hidden="true"
                >
                  {pin.name.charAt(0)}
                </span>
                <span className="truncate" title={pin.name}>
                  {pin.name}
                </span>
              </Link>
            );
          })}
        </nav>
      )}

      {collapsed && canExpand && (
        <Tooltip content="Expand navigation" describe={false}>
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label="Expand navigation"
            className="mt-3 flex h-11 w-11 items-center justify-center self-center rounded-md text-p1-text-3 hover:bg-p1-surface-2 hover:text-p1-text-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-focus focus-visible:ring-offset-2 focus-visible:ring-offset-p1-surface-0"
          >
            <ArrowRightIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        </Tooltip>
      )}

      <div
        className={`mt-auto flex h-11 items-center gap-2.5 px-1 ${collapsed ? 'justify-center px-0' : ''}`}
      >
        <UserMenu onLogTime={logTimeOff ? undefined : openQuickLog} />
        {!collapsed && user && (
          <span className="flex min-w-0 flex-col leading-4" aria-hidden="true">
            <span className="truncate text-sm font-medium">{user.display_name}</span>
          </span>
        )}
      </div>
    </aside>
  );
}
