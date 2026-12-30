import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useProjectPresence } from '@/hooks/useProjectPresence';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { PresenceAvatarStack } from '@/features/shell/PresenceAvatarStack';
import { isSameUser } from '@/lib/userId';

/** Presence is deliberately coarse (#1560): who has the project open, never who edits what. */
const CONTRACT = "Shows who's online, never who's editing what.";

/**
 * Who has this project open, in the shell v2 context header. v1 splits it between the top
 * bar's avatar stack (others only) and the status bar's "Live · N viewing" (everyone);
 * both counts keep those meanings. Nothing on a phone, as in v1. Not a live region: the
 * count ticks (rule 220), and the status slot announces a paused or refused channel.
 */
export function LivePresence({ projectId }: { projectId: string }) {
  const online = useProjectPresence(projectId);
  const { user } = useCurrentUser();
  const live = useWsConnectionStore((s) => s.state) === 'live';
  const others = online.filter((u) => !isSameUser(u.user_id, user?.id));
  const label = `Live — connected, ${online.length} viewing. ${CONTRACT}`;
  return (
    <div className="hidden shrink-0 items-center gap-2 md:flex">
      <PresenceAvatarStack users={others} surface="p1" />
      {live && (
        <span
          role="img"
          aria-label={label}
          title={label}
          className="flex items-center gap-1.5 whitespace-nowrap text-xs text-p1-text-2"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-p1-ok" />
          <span>
            <span className="hidden xl:inline">Live · </span>
            {online.length} viewing
          </span>
        </span>
      )}
    </div>
  );
}
