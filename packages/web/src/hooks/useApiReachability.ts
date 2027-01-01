import { useQuery } from '@tanstack/react-query';
import axios from 'axios';
import { isRateLimited } from '@/lib/rateLimit';

/** How often to ask again while the API is not answering: a waiting user should not. */
export const API_DOWN_POLL_MS = 5_000;
/** How often to re-check an API that answered, so the page cannot keep a stale claim. */
export const API_UP_POLL_MS = 30_000;
/** Bound on one probe. Axios has no default timeout, and a hung proxy is "not answering". */
export const API_PROBE_TIMEOUT_MS = 5_000;

export type ApiReachability = 'checking' | 'reachable' | 'unreachable';

/**
 * Ask the public liveness probe whether the API is answering.
 *
 * Only the API's own answer counts as reachable. While the API container is starting
 * the web server still answers for it: nginx sends 502 or 504, the Vite dev proxy 500,
 * and a static host sends `index.html` with a 200. So the body is checked, not just
 * the status. A 429 is the API's own throttle talking, which means it is up.
 */
async function probeApi(): Promise<boolean> {
  try {
    const res = await axios.get<{ status?: unknown } | null>('/api/v1/health/', {
      timeout: API_PROBE_TIMEOUT_MS,
    });
    return res.data?.status === 'ok';
  } catch (err: unknown) {
    return isRateLimited(err);
  }
}

/**
 * Whether the API is answering, polled for as long as the caller is mounted.
 *
 * For public pages, so vanilla axios rather than `apiClient`, whose 401 interceptor
 * must not run before there is a session. `gcTime: 0` because a cached answer from an
 * earlier visit says nothing about now: every mount starts at `checking`.
 */
export function useApiReachability(): { status: ApiReachability; recheck: () => void } {
  const { data, refetch } = useQuery({
    queryKey: ['api-reachability'],
    queryFn: probeApi,
    staleTime: 0,
    gcTime: 0,
    // The default `online` mode pauses the query when the browser is offline, which
    // would freeze the last answer instead of reporting that the API is out of reach.
    networkMode: 'always',
    refetchInterval: (query) => (query.state.data === true ? API_UP_POLL_MS : API_DOWN_POLL_MS),
  });
  return {
    status: data === undefined ? 'checking' : data ? 'reachable' : 'unreachable',
    recheck: () => void refetch(),
  };
}
