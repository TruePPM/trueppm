/**
 * List codec for a comma-separated query value of opaque ids. The shared task filter has
 * its own validating parser (`shared/sharedFilters`); this one serves the older `?fl=`
 * label facet on the backlog and v1 board pages.
 */

/**
 * Parse a comma-separated param value into ids, dropping blanks and duplicates
 * while preserving first-seen order — so the chip strip renders in the order
 * the user picked and stays stable across a reload.
 */
export function parseIdList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Serialize ids back into a param value. An empty selection yields `''` so the
 * caller drops the key entirely and an unfiltered view keeps a clean URL.
 */
export function serializeIdList(ids: string[]): string {
  return ids.join(',');
}
