import type { ScopeChangeEvent } from '@/hooks/useSprints';

/**
 * Who decided a scope change, and whether that was the team or an admin acting without
 * the Scrum Master or Product Owner facet (ADR-0102 amendment). Every surface that lists
 * decided rows uses this, so the two never read alike on one and differently on another.
 *
 * The server records the capacity at decision time; a row without one says so rather
 * than implying either. Null for a row nobody decided: undecided, or closed by the system.
 */
export function scopeDecisionLabel(event: ScopeChangeEvent): string | null {
  if (event.status !== 'accepted' && event.status !== 'rejected') return null;
  const via = event.decided_via ?? null;
  if (via === null && event.decided_by_name == null) return null;
  const who = `Decided by ${event.decided_by_name || 'someone'}`;
  if (via === 'admin_override') return `${who} as an admin override`;
  if (via === 'team') return `${who} for the team`;
  return `${who} (team or admin not recorded)`;
}
