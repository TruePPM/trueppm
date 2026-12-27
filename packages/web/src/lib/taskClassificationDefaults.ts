import type { DeliveryMode, GovernanceClass, Methodology } from '@/types';

/*
 * How the task dialog groups the governance and delivery options for a project's preset.
 * Which value a new task starts on is not decided here: the server states it as
 * `Project.default_governance_class` and `Project.default_delivery_mode`.
 */

/** A methodology-consistent subset of a taxonomy field's values, and the rest. */
export interface TaxonomyGroups<V extends string> {
  /** Values consistent with the project's own preset — shown first. */
  primary: V[];
  /** Every other value — still selectable, just de-emphasized (never removed;
   *  the taxonomy is a documented hybrid seam, ADR-0036). */
  other: V[];
}

/**
 * How to group `governance_class` options for a project's preset, or `null`
 * to render the flat, ungrouped list.
 *
 * `HYBRID` returns `null` — it is the preset that deliberately mixes both
 * governance overlays, so there is no "off-preset" value to de-emphasize.
 */
export function governanceClassGroups(
  methodology: Methodology,
): TaxonomyGroups<GovernanceClass> | null {
  switch (methodology) {
    case 'WATERFALL':
      return { primary: ['gated'], other: ['flow', 'hybrid'] };
    case 'AGILE':
      return { primary: ['flow'], other: ['gated', 'hybrid'] };
    default:
      return null;
  }
}

/**
 * How to group `delivery_mode` options for a project's preset, or `null` to
 * render the flat, ungrouped list.
 *
 * Both `scrum` and `kanban` count as on-preset for `AGILE` — the split between
 * them is a board-cadence choice, not a methodology mismatch. `milestone`
 * always sits in `other`: it is driven by the `is_milestone` toggle rather
 * than chosen directly, and only ever appears on this control when editing an
 * existing milestone task.
 */
export function deliveryModeGroups(
  methodology: Methodology,
): TaxonomyGroups<DeliveryMode> | null {
  switch (methodology) {
    case 'WATERFALL':
      return { primary: ['waterfall'], other: ['scrum', 'kanban', 'milestone'] };
    case 'AGILE':
      return { primary: ['scrum', 'kanban'], other: ['waterfall', 'milestone'] };
    default:
      return null;
  }
}
