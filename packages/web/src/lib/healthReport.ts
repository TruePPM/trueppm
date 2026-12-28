/**
 * The age of a project manager's health report (ADR-1464 §2).
 *
 * A report outranks the engine for as long as it stands, so an old one is a claim
 * nobody has repeated. The UI shows its age and, from this many days on, asks for a
 * confirmation. It never expires a report by itself: only a person withdraws one.
 */
export const HEALTH_REPORT_RECONFIRM_DAYS = 14;

const DAY_MS = 86_400_000;

/**
 * Whole days since the report was filed or last confirmed. `null` when its date is
 * unknown (a report filed before the date was recorded).
 */
export function healthReportAgeDays(reportedAt: string | null, now: Date): number | null {
  if (reportedAt === null) return null;
  return Math.max(0, Math.floor((now.getTime() - new Date(reportedAt).getTime()) / DAY_MS));
}

/**
 * Whether to ask for a confirmation. An unknown date counts as old, because nobody can
 * say it is recent; `undefined` (a server that does not send the field) never asks.
 */
export function needsReconfirm(reportedAt: string | null | undefined, now: Date): boolean {
  if (reportedAt === undefined) return false;
  const age = healthReportAgeDays(reportedAt, now);
  return age === null || age >= HEALTH_REPORT_RECONFIRM_DAYS;
}

/** The report's age as a sentence fragment. */
export function healthReportAgeText(reportedAt: string | null, now: Date): string {
  const age = healthReportAgeDays(reportedAt, now);
  if (age === null) return 'Report date not recorded';
  if (age === 0) return 'Reported today';
  return `Reported ${age} ${age === 1 ? 'day' : 'days'} ago`;
}
