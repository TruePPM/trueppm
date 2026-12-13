import axios from 'axios';

/**
 * The sentence to show when a task restore is refused, or `null` for anything else.
 *
 * `POST /tasks/:id/restore/` answers **409** when the task's WBS position was given to
 * another live task while it sat in the trash (#3071). Retrying can never clear that —
 * the occupant has to move first — so the generic "try again" copy is actively wrong
 * here, and the server's `detail` already names the occupying task.
 *
 * **Its own module, deliberately, rather than an export of `useTaskMutations`.** That
 * module is mocked by 35 test files, most with factories that list the few exports the
 * file under test needs; under `fileParallelism: false` (one forked process for the
 * whole suite) such a factory shadows the real module for *later* files too, so a
 * component calling a newly-added export gets `undefined` — in a spec that passes on
 * its own and fails only in the shard that happens to run the two together. A pure
 * function has no reason to live behind a hooks module anyway.
 */
export function restoreRefusalMessage(error: unknown): string | null {
  if (!axios.isAxiosError(error)) return null;
  const data = error.response?.data as { detail?: unknown; code?: unknown } | undefined;
  if (error.response?.status === 409 && data?.code === 'wbs_path_occupied') {
    return typeof data.detail === 'string' ? data.detail : null;
  }
  return linkRefusalMessage(error);
}

/**
 * Dwell for a toast carrying the server's refusal sentence. It names the blocking link and a
 * remedy (~250 characters), which the 2.6 s default cannot be read in (WCAG 2.2.1).
 */
export const LINK_REFUSAL_TOAST_MS = 10000;

/**
 * Refusals of a structural edit whose sentence is worth showing verbatim: `summary_start_link`
 * and `summary_descendant_link` (#4830, #4705) name the link a summary cannot carry, and
 * `unschedulable_change` (#4828, #5046) names the graph the recalculation would refuse. All
 * three arrive in the same two body shapes (see {@link linkRefusalMessage}).
 */
const LINK_REFUSAL_CODES = new Set([
  'summary_start_link',
  'summary_descendant_link',
  'unschedulable_change',
]);

/**
 * The server's own sentence when a structural edit (indent, outdent, reparent, restore, or
 * a create under a parent) is refused with a 400 because it would make a task a summary
 * while it still has links a summary cannot carry (#4830), or would leave a graph the
 * recalculation refuses (#4828).
 *
 * Two body shapes carry the sentence, and both are read:
 * - the WBS endpoints and restore answer `{code, detail, blocking_dependencies?}`;
 * - `POST /tasks/` with a `parent_id` raises a field error, so the body is
 *   `{parent_id: ["<sentence>"], code}` — no `detail` — with `code` attached by the
 *   server's exception handler.
 *
 * The sentence already names the blocking links ("it drives “B” (SS)…"), so it is shown
 * verbatim. Always read from the error of the call that was refused (the per-call
 * `mutate(…, { onError })`), never from a shared mutation's `.error`, so the message
 * cannot describe a different row than the one the user just acted on.
 */
export function linkRefusalMessage(error: unknown): string | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 400) return null;
  const data = error.response.data as
    | { detail?: unknown; code?: unknown; parent_id?: unknown }
    | undefined;
  if (typeof data?.code !== 'string' || !LINK_REFUSAL_CODES.has(data.code)) return null;
  if (typeof data.detail === 'string' && data.detail) return data.detail;
  const field: unknown = Array.isArray(data.parent_id) ? data.parent_id[0] : data.parent_id;
  return typeof field === 'string' && field ? field : null;
}
