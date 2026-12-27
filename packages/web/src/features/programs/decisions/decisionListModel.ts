/**
 * Pure display model for the program decision log (ADR-1310, #4772).
 *
 * The one rule this file exists to hold: `impact_note` is the OWNER'S ESTIMATE,
 * free text the server stores and never computes. It is always rendered with its
 * provenance ("Owner's estimate · as of <date>") and never as a forecast figure —
 * a decision row that read "recovers 2 days" in the type the P80 uses would be
 * asserting the engine said so. A computed impact is a separate fact (#4773).
 */

import { ROLE_MEMBER } from '@/lib/roles';

export type ProgramDecisionStatus = 'awaiting' | 'made' | 'withdrawn';

interface ProgramDecisionLink {
  id: string;
  kind: 'task' | 'risk';
  /**
   * The server's display reference (`T-10`, `R-003`), never the stored hex or
   * decimal; `null` when the reader is not a member of the linked item's project.
   */
  short_id: string | null;
  /** `PLAT-T-10`; null on the same terms as `short_id`. Absent on a row cached before 0.5. */
  qualified_id?: string | null;
  /** `null` when the reader is not a member of the linked item's project. */
  title: string | null;
  project_id: string;
}

/** A baseline decision that named this one (ADR-1477); names are null outside that project. */
export interface ProgramDecisionBaselineLink {
  id: string;
  kind: 'taken' | 'kept';
  project_id: string;
  project_name: string | null;
  baseline_name: string | null;
}

/** `GET /api/v1/programs/{id}/decisions/` row. */
export interface ProgramDecision {
  id: string;
  server_version: number;
  program: string;
  title: string;
  owner: number | null;
  owner_detail: { id: number; username: string; display_name: string } | null;
  /** Calendar date, `YYYY-MM-DD`. */
  due_date: string | null;
  status: ProgramDecisionStatus;
  /** Server-stamped on the move to `made`; cleared on reopen. */
  decided_at: string | null;
  linked_task: string | null;
  linked_risk: string | null;
  link: ProgramDecisionLink | null;
  /** Absent on a row cached before 0.5. */
  baseline_links?: ProgramDecisionBaselineLink[];
  impact_note: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

type FormatDate = (iso: string) => string;

/**
 * Whether the viewer may write to this program's log, and if not, why.
 *
 * Two different "no"s (web rule 302): a Viewer has no rights here (`none`, the
 * controls are simply absent), while a closed program is read-only for everyone
 * until it is reopened (`closed`, which the page says out loud). Checking the
 * role alone offered Log / Record outcome on a closed program, and every click came
 * back as a 403.
 */
export function decisionWriteAccess(
  program: { my_role: number | null; is_closed: boolean } | undefined,
): 'write' | 'closed' | 'none' {
  if (!program || (program.my_role ?? 0) < ROLE_MEMBER) return 'none';
  return program.is_closed ? 'closed' : 'write';
}

/** The owner's name, or an explicit "No owner" — never a blank slot. */
export function ownerName(decision: ProgramDecision): string {
  return decision.owner_detail?.display_name ?? 'No owner';
}

/**
 * Due-date phrase for an awaiting decision. `todayIso` is the viewer's local
 * calendar date (`localTodayIso()`), compared as strings because both sides are
 * `YYYY-MM-DD` — no Date parsing, so no timezone can move the day.
 */
export function dueLabel(
  decision: ProgramDecision,
  todayIso: string,
  formatDate: FormatDate,
): { text: string; overdue: boolean } | null {
  const due = decision.due_date;
  if (!due || decision.status !== 'awaiting') return null;
  if (due === todayIso) return { text: 'Due today', overdue: false };
  if (due < todayIso) return { text: `Overdue · due ${formatDate(due)}`, overdue: true };
  return { text: `Due ${formatDate(due)}`, overdue: false };
}

/** Shown under the dotted "Owner's estimate" term. */
export const ESTIMATE_DEFINITION =
  "Owner's estimate: written by the decision owner when the entry is logged; not computed by the engine.";

/**
 * "· as of <date>" beside the owner's estimate, or `null` when there is no estimate.
 * Dated by `updated_at` (the issue's contract): it is when the row last changed,
 * which is the latest moment the owner's estimate is known to have stood.
 */
export function estimateAsOf(
  decision: ProgramDecision,
  formatInstantDate: FormatDate,
): string | null {
  if (!decision.impact_note.trim()) return null;
  return `· as of ${formatInstantDate(decision.updated_at)}`;
}

/** What a baseline decision that named this one did, as far as the reader may know. */
export function baselineLinkLabel(link: ProgramDecisionBaselineLink): string {
  if (link.project_name === null) {
    return link.kind === 'taken'
      ? "Led to a new baseline in a project you're not a member of"
      : "Kept the baseline in a project you're not a member of";
  }
  const name = link.baseline_name ?? 'a baseline';
  return `${link.kind === 'taken' ? 'Led to' : 'Kept'} ${name} · ${link.project_name}`;
}

/** "Decided Oct 30" for a made decision; `null` otherwise. */
export function decidedLabel(
  decision: ProgramDecision,
  formatInstantDate: FormatDate,
): string | null {
  if (decision.status !== 'made' || !decision.decided_at) return null;
  return `Decided ${formatInstantDate(decision.decided_at)}`;
}

/**
 * What the linked task or risk reads as. A link the viewer cannot read is still
 * disclosed — hiding it would misstate the decision — but by kind only.
 */
export function linkLabel(decision: ProgramDecision): string | null {
  const link = decision.link;
  if (!link) return null;
  const noun = link.kind === 'task' ? 'Task' : 'Risk';
  if (link.title === null) return `${noun} in a project you're not a member of`;
  const ref = link.qualified_id ?? link.short_id;
  return ref ? `${noun} ${ref} · ${link.title}` : `${noun} · ${link.title}`;
}
