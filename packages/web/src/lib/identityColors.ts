/**
 * Categorical *identity* colors — role chips, methodology accents, group-avatar
 * swatches — that carry no semantic-status meaning and therefore map to no
 * Design System status token (on-track / at-risk / …). Following the
 * programColor.ts precedent, identity hues are single-sourced here as documented
 * RRGGBB hex and applied via inline `style`, never as raw arbitrary-value
 * Tailwind color classes (`bg-[hex]`) — which scatter the same hue across files
 * and trip the design-system-v2 arbitrary-color gate. Like the program square,
 * these hues are theme-static by nature (an identity color is the same in light
 * and dark); single-sourcing is about consistency and the gate, not dark-mode
 * adaptivity.
 */

/** Sage — the primary brand identity hue. */
export const IDENTITY_SAGE = '#3E8C6D';
/** Amber — the accent identity hue. */
export const IDENTITY_AMBER = '#C17A10';
/** Violet — the highest workspace role chip (Owner / Admin) and Agile accent. */
export const IDENTITY_VIOLET = '#7C3AED';
/** Sky — shared by the identity and phase sets. */
const IDENTITY_SKY = '#0EA5E9';
/** Red — shared by the identity and phase sets. */
const IDENTITY_RED = '#DC2626';
/** Cool gray — a phase swatch, and the fill shown for a phase with no saved color. */
export const PHASE_COOL_GRAY = '#94A3B8';

/**
 * The shared categorical identity palette (design-handoff "General" set), used
 * to color group-avatar swatches and any other "N distinct, meaningless hues"
 * surface. Order is stable so a given index keeps its color across renders.
 */
export const IDENTITY_SWATCHES = [
  IDENTITY_SAGE,
  IDENTITY_AMBER,
  IDENTITY_VIOLET,
  IDENTITY_SKY,
  IDENTITY_RED,
  '#0F766E', // teal
] as const;

/**
 * The phase / status color set (#1783): the swatches offered by both the project
 * workflow settings and the board column settings. These hex values are persisted
 * (a phase's `color`, a board column's `color`, including the board's default
 * columns), so a value may be added but never changed or removed — a saved color
 * must keep matching a swatch. Names are what the swatch buttons announce, so
 * they are unique (WCAG 1.4.1 / 4.1.2). The board's phase rail does not hash over
 * this set; see `features/board/phaseColors.ts`.
 */
export const PHASE_SWATCHES = [
  { value: IDENTITY_SAGE, name: 'Sage' },
  { value: IDENTITY_AMBER, name: 'Amber' },
  { value: IDENTITY_VIOLET, name: 'Violet' },
  { value: IDENTITY_SKY, name: 'Sky blue' },
  { value: IDENTITY_RED, name: 'Red' },
  { value: '#16A34A', name: 'Green' },
  { value: '#6B6965', name: 'Slate gray' },
  { value: PHASE_COOL_GRAY, name: 'Cool gray' },
  { value: '#64748B', name: 'Steel gray' },
  { value: '#3B82F6', name: 'Blue' },
  { value: '#A855F7', name: 'Purple' },
  { value: '#22C55E', name: 'Bright green' },
  { value: '#F59E0B', name: 'Bright amber' },
  { value: '#EF4444', name: 'Bright red' },
  { value: '#4D7C0F', name: 'Lime' },
  { value: '#DB2777', name: 'Pink' },
] as const;

/**
 * Project dot colors, cycled by the project's index in the list (no server-side
 * color assignment). Order is what keeps a project's dot color, so only append.
 * Consume `Project.colorDot`, not this array.
 */
export const PROJECT_DOT_COLORS: ReadonlyArray<string> = [
  '#3E8C6D',
  '#E8A020',
  '#B91C1C',
  '#6B6965',
  '#316F57',
  '#1D4ED8',
  '#7C3AED',
  '#0E7490',
];

/**
 * The program accent choices offered in program General settings (#698). The
 * chosen value is persisted on the program, so never change or remove one.
 */
export const PROGRAM_ACCENT_SWATCHES = [
  IDENTITY_SAGE,
  IDENTITY_SKY,
  IDENTITY_AMBER,
  IDENTITY_VIOLET,
  IDENTITY_RED,
  '#475569',
] as const;

/**
 * Assignee avatar fills on the board queue and backlog band, hashed from the
 * initials. Changing the order or length recolors people.
 */
export const ASSIGNEE_AVATAR_SWATCHES = [
  IDENTITY_SAGE,
  IDENTITY_AMBER,
  IDENTITY_SKY,
  IDENTITY_VIOLET,
  IDENTITY_RED,
  '#0891B2', // cyan
] as const;

/**
 * Inline style for a tinted identity chip: a 10% wash of the accent behind
 * solid accent text. Matches the prior `bg-[hex]/10 text-[hex]` treatment that
 * the role chips used before they were single-sourced here.
 */
export function tintedChipStyle(hex: string): { backgroundColor: string; color: string } {
  return { backgroundColor: `${hex}1a`, color: hex };
}
