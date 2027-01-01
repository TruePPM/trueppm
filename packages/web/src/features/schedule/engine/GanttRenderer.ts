/**
 * Pure canvas draw functions for the TruePPM Gantt renderer.
 *
 * All functions are stateless: they accept a CanvasRenderingContext2D plus
 * data and return void. No React, no DOM queries, no side effects.
 *
 * Design rules enforced:
 * - Rule 59: draw functions target the correct canvas layer (bg / bars / ix)
 * - Rule 61: virtualisation — callers must pass firstRow/lastRow
 * - Rule 62: devicePixelRatio scaling applied once at canvas init; logical px here
 * - Rule 71: canvas font set once at engine init, not per draw call
 * - Bar label text uses neutral-text-primary (#1A1917) on light surface
 * - Critical path bars use semantic-critical (#B91C1C) on light surface
 * - Rule 74: weekend shading = rgba(255,255,255,0.03)
 * - Rule 75: FS arrows use Manhattan routing with merge junctions, charcoal stroke for all
 *   arrows (no critical-red), summary rollups excluded as endpoints. SS/FF/SF Bézier.
 */

import { STUB_BUNDLE_MAX } from './ganttLayers';
import type { ResourceKind } from '@/api/types';
import { isNearCriticalByFloat } from '../nearCritical';
import type { DeliveryMode, ExternalLinkStatus, Task, TaskLink } from '@/types';
import type { CadenceSegment, SprintBand } from '../sprintBands';
import type { RowMode, SingleModeKind } from '../deliveryModePresentation';
import {
  MON_FRI_WORKING_TIME,
  type FiscalConfig,
  type GanttScaleData,
  type HeaderUnit,
  type WorkingTimeConfig,
} from './GanttScaleData';
import {
  CALENDAR_QUARTERS,
  dateToLeft,
  dateToRight,
  fiscalQuarterKey,
  fiscalYearKey,
  headerUnitsForPxPerDay,
  isoDayDelta,
  milestoneX,
  parseUTCDate,
} from './GanttScaleData';
import { timescaleLabel } from './timescaleLabels';
import { todayISO } from '@/features/resource/resourceUtils';
import {
  CADENCE_RAIL_HEIGHT,
  CHART_HEADER_HEIGHT,
  HEADER_HEIGHT,
  MARKER_LANE_HEIGHT,
  getMarkerLane,
  markerLaneTop,
  ROW_HEIGHT,
  BAR_TOP_OFFSET,
  BAR_HEIGHT,
} from '../scheduleConstants';

// ---------------------------------------------------------------------------
// Constants (exported — used by GanttEngineImpl and GanttHitIndex)
// ---------------------------------------------------------------------------

/**
 * Re-exported, not redeclared (#2997) — see the note in `GanttHitIndex.ts`.
 * `ROW_HEIGHT`/`BAR_TOP_OFFSET` are live bindings that change with the pointer
 * class, so read them **inside** the drawing function. Hoisting into a local
 * `const` at the top of a per-row loop is the right thing and is what the hot
 * loops below do; hoisting to module scope would freeze the fine-pointer value.
 */
export { ROW_HEIGHT, BAR_TOP_OFFSET, BAR_HEIGHT };
export const SUMMARY_BAR_HEIGHT = 8;
// Minimum bar width (px) below which a selection ring will NOT nest inside a red
// critical frame — the two concentric rings would collide (#1699). Below this the
// ring uses the standard inset and the critical frame paints over it (risk >
// selection), so a narrow selected critical bar keeps its red frame.
const MIN_NEST_WIDTH = 12;
export const MILESTONE_SIZE = 12;

/**
 * Opacity of a bar the filter did not match (ADR-0631, ADR-1697).
 *
 * Deliberately far higher than the hover-chain's 0.25: hover dimming is
 * momentary and follows the cursor, whereas a filter can sit applied for
 * minutes while the PM reads the plan. The dimmed rows still have to be
 * *readable* — they are the dependency context that explains where the matching
 * bars sit — so this is a de-emphasis, not a fade-out. Paired with the task
 * table's own dim class, which keeps name text at >= 4.5:1 on `--gantt-surface`.
 */
export const FILTER_DIM_ALPHA = 0.42;

/** Width of the leading accent bar marking a filter-matched row. */
export const FILTER_MARKER_WIDTH = 3;
/** Baseline ghost bar and actual-date overlay height (rule 14). */
export const GHOST_BAR_HEIGHT = 6;
// ---------------------------------------------------------------------------
// Canvas text-only zoom (#1758, WCAG 1.4.4)
// ---------------------------------------------------------------------------
// Browser *page* zoom already scales canvas text (element + devicePixelRatio scale
// together, rule 62). What it does NOT scale is *text-only* zoom (e.g. Firefox
// "Zoom Text Only") or a large default document font-size: canvas glyphs are drawn
// at hardcoded px and stay put. We therefore scale every canvas font by the
// document root font-size relative to the 16px default. At 16px the factor is
// exactly 1, so `canvasFont()` / `chipFont()` / `scaledFontPx()` return
// byte-identical strings to the previous hardcoded constants — a strict
// no-regression guarantee.
//
// Row and bar heights do NOT scale (changing them reshapes layout everywhere).
// Bar-internal text (% chip, assignee initials) therefore caps its scaled font at
// what fits the fixed interior (`barChipFont()` / `barInitialsFont()`, #2288)
// instead of being vertically clipped. The recompute runs off the container
// ResizeObserver AND a rem-sized sentinel in the engine, so a text-only zoom on a
// px-fixed container is also seen (#2288).
let _fontScale = 1;

/**
 * Recompute the canvas font scale from the document root font-size. Clamped to a
 * sane band so an extreme user/browser setting can't yield degenerate or huge
 * canvas text. A no-op when the DOM or `getComputedStyle` is unavailable, which
 * keeps the factor-1 default under SSR and unit tests that don't stub it. Called
 * by the engine at init, on container resize, and from the rem-sized root-font
 * sentinel (which sees a text-only zoom or default-font change even when the
 * container is px-fixed and never resizes).
 */
export function refreshFontScale(): void {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return;
  const rootPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  if (!Number.isFinite(rootPx) || rootPx <= 0) return;
  _fontScale = Math.min(2, Math.max(0.75, rootPx / 16));
}

/** Active canvas font scale (1 at the 16px root default). Exposed for tests. */
export function getFontScale(): number {
  return _fontScale;
}

/** `base` px scaled by the active font scale, rounded to a whole pixel for crisp
 *  canvas text. Returns `base` unchanged at scale 1 (no regression). */
function scaledFontPx(base: number): number {
  return Math.round(base * _fontScale);
}

/** Engine default body font, scaled for text-only zoom (#1758). Rule 71: set once
 *  at engine init / resize, not per draw call. */
export function canvasFont(): string {
  return `${scaledFontPx(12)}px Inter, system-ui, sans-serif`;
}

/** Font used inside % completion chips — JetBrains Mono for tabular numerals,
 *  scaled for text-only zoom (#1758). */
export function chipFont(): string {
  return `${scaledFontPx(11)}px "JetBrains Mono", monospace`;
}

/** Tallest font that fits inside the % chip pill (`CHIP_H`) without vertical clipping. */
const CHIP_H = 12;
const CHIP_FONT_MAX_PX = CHIP_H - 1;
/** Tallest font that fits inside the bar interior (`BAR_HEIGHT`) with 2px headroom. */
const INITIALS_FONT_MAX_PX = BAR_HEIGHT - 4;

/**
 * Chip font for bar-internal use: the text-only-zoom scaled size, capped to fit
 * the fixed-height pill. WCAG 1.4.4 note: the capped content stays available —
 * the % is redundant with the bar's progress fill and is in the task option's
 * aria-label (ScheduleAriaOverlay `buildTaskAriaLabel`). The cap only ever
 * lowers the size: at scale 1 the result is identical to `chipFont()` (11px),
 * and below scale 1 it shrinks with the text (8px at scale 0.75).
 */
export function barChipFont(): string {
  const px = Math.min(scaledFontPx(11), CHIP_FONT_MAX_PX);
  return `${px}px "JetBrains Mono", monospace`;
}

/** Tallest font that fits the cadence rail band (`CADENCE_RAIL_HEIGHT`) with 1px headroom each side. */
const CADENCE_FONT_MAX_PX = CADENCE_RAIL_HEIGHT - 2;

/**
 * Cadence-rail label font: the scaled body font capped to fit the fixed-height
 * rail band. At scale 1 it is identical to `canvasFont()` (12px).
 */
export function cadenceRailFont(): string {
  return `${Math.min(scaledFontPx(12), CADENCE_FONT_MAX_PX)}px Inter, system-ui, sans-serif`;
}

/**
 * Assignee-initials font for bar-internal use, capped to fit the bar interior.
 * The cap deliberately trades WCAG 1.4.4 growth for fit inside the fixed-height
 * bar. Assignee initials are drawn only on the canvas and are NOT in the task's
 * accessible label (`buildTaskAriaLabel`, ScheduleAriaOverlay.tsx), so at 200%
 * text zoom they stay at ~14px rather than growing with the rest of the text.
 *
 * Residual: the near-critical ◆ also uses this font. It is the non-color carrier
 * of the near-critical state (WCAG 1.4.1, #5106) and `buildTaskAriaLabel` does
 * not mention near-critical, so at 200% the glyph stays 14px and a screen reader
 * gets no equivalent. That gap is known and out of scope here.
 *
 * Invariant 50 corollary (a) says a size that cannot hold legible type should
 * drop the glyphs and lean on an adjacent label, and that if nothing adjacent
 * carries the meaning the container is the wrong one. This cap does not apply
 * that corollary: it only stops growth and never shrinks below the scale-1 size,
 * and dropping the initials or the ◆ would lose information that has no other
 * carrier on the canvas. That is a judgment call, not a ruling of the invariant.
 */
export function barInitialsFont(): string {
  return `${Math.min(scaledFontPx(12), INITIALS_FONT_MAX_PX)}px Inter, system-ui, sans-serif`;
}

/** Extract initials from a full name (e.g. "Jane Smith" → "JS"). */
function getInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/);
  if (parts.length === 0 || parts[0] === '') return '?';
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts.at(-1)![0]).toUpperCase();
}

/** Height of the major label row inside the HEADER_HEIGHT ruler band. */
const HEADER_MAJOR_HEIGHT = 14;
/** Height of the minor label row inside the HEADER_HEIGHT ruler band. */
const HEADER_MINOR_HEIGHT = 14;

/** Unscaled header label size; also the reference size `timescaleLabels.ts` rungs assume. */
const HEADER_FONT_BASE_PX = 11;

/** Tallest header font that fits a 14px label row with 1px headroom each side. */
const HEADER_FONT_MAX_PX = HEADER_MINOR_HEIGHT - 2;

/** Header label pixel size: text-only-zoom scaled, capped to the fixed-height row
 *  (each header row is clipped to its own band, so an uncapped 22px label is cut). */
function headerFontPx(): number {
  return Math.min(scaledFontPx(HEADER_FONT_BASE_PX), HEADER_FONT_MAX_PX);
}

/**
 * Timeline-header label font, capped to the fixed 14px header rows. At scale 1
 * it is `11px Inter, system-ui, sans-serif`, identical to the pre-#2288 draw.
 * Header text is redundant with the schedule's dates, which are in the task
 * accessible labels, so the cap never removes information.
 */
export function headerFont(): string {
  return `${headerFontPx()}px Inter, system-ui, sans-serif`;
}

// ---------------------------------------------------------------------------
// Color palettes — light and dark surfaces.
// setRendererColorMode() switches the active palette before each paint pass.
// ---------------------------------------------------------------------------

// Sage brand stops, named once so the canvas consumes the brand token instead of
// repeating the hex (globals.css --brand-primary / --semantic-on-track, ADR-0103).
// The drag-to-link affordance preview (#1666) shares the exact affordance stop:
// sage-700 on light, sage-400 on dark — the same value the on-track/today marks use.
const AMBER_ACCENT = '#E8A020'; // brand-accent amber — milestones; near-critical frame on dark
const ORANGE_700 = '#C2410C'; // orange-700 — draft links; near-critical frame on light
const SAGE_600 = '#3E8C6D'; // sage-600 — light on-track / today
const SAGE_700 = '#316F57'; // sage-700 — light brand-primary affordance, 5.93:1 on white
const SAGE_400 = '#66B998'; // sage-400 — dark on-track / today / affordance, holds on navy

// Agile violet stops (globals.css --violet/--agile), named once for the same reason
// the sage stops are: the delivery-mode cue and the sprint-window band MUST be the
// same hue — the band is a claim about the bars it covers, and two independently
// spelled violets could drift apart in review without either looking wrong.
const VIOLET_600 = '#6D4AC4'; // violet-600 — light agile accent (BurnChart, scrum gutter)
const VIOLET_400 = '#A78BFA'; // violet-400 — dark agile accent, reads on navy

export const COLOR = {
  surface: '#FFFFFF',
  rowBandAlt: 'rgba(0,0,0,0.02)',
  rowHover: 'rgba(0,0,0,0.04)', // synced row-hover wash (#2096) — mirrors --chrome-row-hover exactly
  weekend: 'rgba(0,0,0,0.03)',
  gridLine: 'rgba(0,0,0,0.08)',
  todayLine: SAGE_600, // sage-600 — the "now" on the path (ADR-0103)
  text: '#1A1917', // neutral-text-primary — dark text on light surface
  textSecondary: '#6B6965', // neutral-text-secondary
  // Non-CP task fill = brand `info` blue (= --info light, globals.css), not the
  // off-brand Tailwind blue-500 (#1700 / #1740). Deliberately NOT navy: navy is
  // the selection-ring ink (ADR-0103 D4), so a navy bar would erase its own ring —
  // the distinguishability triad stays info(normal) / sage(complete) / navy(ring) /
  // amber(milestone). The DOM legend TaskSwatch is single-sourced to the same
  // var(--info).
  barNormal: '#2F6FD1', // info (--info light) — non-CP task
  barCritical: '#B91C1C', // semantic-critical — dark red, WCAG on light surface
  barNearCritical: ORANGE_700, // shell v2 near-critical frame, 5.2:1 on white (#4796)
  barComplete: SAGE_600, // semantic on-track = sage-600 (brand v1.0, ADR-0103)
  barSummary: '#353E4B', // slate-700 (brand neutral) — visible on white
  milestone: AMBER_ACCENT, // brand-accent (amber) — kept in sync with the PDF export renderer (rule 234)
  // Dependency arrows are charcoal regardless of critical-path state.
  // Critical path is conveyed by red bar fill (rule 73), not by arrow color.
  // The previous "critical = red arrow" rule made arrows visually merge with
  // bars where they crossed (issue #466 gap analysis P0-1).
  arrowNormal: '#444441',
  arrowCritical: '#444441',
  // Selection ring is navy INK (not sage) so it stays visible on a sage
  // complete bar — distinguishability triad (ADR-0103 D4): complete=sage fill,
  // selected=navy ring, today=sage line. navy/white = 12.6:1.
  selectionRing: '#1B2A4A', // navy-700
  // Drag-preview / actual-date ghost bar (slate-500). Border alpha raised from
  // 0.55 → 0.85 for WCAG 1.4.11 non-text contrast (#2207): slate-500 @55% was
  // only 2.12:1 on the white surface (the old "3.05:1" comment was wrong);
  // @85% ≈ 3.6:1, clearing the 3:1 bar. Fill stays a subtle 0.14 wash (matches
  // the DOM --ghost-fill token). Border, not fill, carries the affordance.
  ghostFill: 'rgba(100,116,139,0.14)',
  ghostBorder: 'rgba(100,116,139,0.85)',
  // Chip text token (ADR-0040 #212): named so a future high-contrast theme can
  // override it without touching draw call sites. Light mode uses the darker
  // 500/600 bar stops, where white in-bar text reads (the dark palette flips this
  // to ink — see COLOR_DARK, issue #1032). Only the "OnSurface" pairing remains:
  // no bar is red-filled anymore (#1699, ADR-0280), so the critical chip treatment
  // was removed.
  chipTextOnSurface: '#FFFFFF', // semantic-on-surface
  // The % chip's translucent backing pill. It flips with the chip TEXT (issue
  // 1032): a dark pill sits behind white text on the light surface. In dark
  // mode the pill flips to light (COLOR_DARK) so it never darkens the area
  // behind the ink chip text — a fixed rgba(0,0,0,…) pill would reduce contrast
  // on the light 400-stop dark-mode bars (issue 1638).
  chipPillOnSurface: 'rgba(0,0,0,0.18)',
  // External-link worst-status dot (issue 767, ADR-0155). Only the two hues the
  // bar palette lacks live here; closed/merged/unknown reuse the bar stops
  // (barCritical/barComplete/textSecondary) via LINK_DOT_FILL — same hue mapping
  // as the DOM badge. Darker 600/700 stops so the solid fill reads on the white
  // surface (strong fill, never white-on-color; the dot carries no text).
  linkDraft: ORANGE_700, // semantic-at-risk (orange-700)
  linkOpen: '#15803D', // semantic-on-track (green-700)
  // Drag-to-link preview line + valid-target ring (#1666). brand-primary =
  // sage-700 (the action/affordance token, globals.css) — the same hue the
  // crosshair link affordance carries, so the preview reads as "an action in
  // progress" rather than a data state. 5.93:1 on the white surface.
  linkPreview: SAGE_700, // sage-700 — brand-primary (light)
  // Leading accent on a label-filter match (#2384). brand-primary, the same
  // ink as the link preview: both mean "this is the thing you are acting on".
  filterMarker: SAGE_700,
  // Delivery-mode gutter/texture (#2727 pt.7, WCAG 1.4.1): a redundant,
  // non-color cue for which methodology governs a task, on top of the hue
  // here. Waterfall (the default/baseline mode) draws neither a gutter nor a
  // texture — omission is itself the "nothing special" signal, the same
  // convention drawTaskBarChip already uses for a fresh NOT_STARTED task.
  // Hues chosen to not collide with any existing bar-state color (info blue,
  // sage complete/today, critical red, slate summary, amber milestone, navy
  // selection ring).
  deliveryScrum: VIOLET_600, // --violet/--agile (globals.css) — the codebase's agile-methodology accent (BurnChart)
  deliveryKanban: '#0D9488', // teal-600 — same hue as --teal/--kanban (globals.css), shared with ScheduleLegend's KanbanSwatch
  // Texture stroke/dot color — low alpha so the pattern reads as a secondary
  // cue and never fights the progress overlay's own 30%-alpha black tint.
  deliveryTexture: 'rgba(0,0,0,0.12)',
  // Sprint-window band (#2738, ADR-0803) — the SAME violet the scrum delivery
  // mode already owns (deliveryScrum above, --agile in globals.css, the outline
  // gutter in deliveryModePresentation.ts). Reusing the hue is the point: the
  // band and the hatched bars inside it must read as one statement about the
  // same work, not as two independent overlays that happen to be purple.
  //
  // The wash is deliberately far below bar-fill intensity — it sits UNDER every
  // bar on the bg layer and must never compete with the bar states (blue
  // in-progress, sage complete, red critical frame) it is drawn behind.
  sprintBandFill: 'rgba(109,74,196,0.055)',
  // Ink for a pill filled with `sprintBandEdge`. Distinct from chipTextOnSurface
  // because under forced-colors that pill is `Highlight`, whose only guaranteed
  // contrast partner is `HighlightText` — `Canvas` happens to read on the shipped
  // Windows themes, but nothing in the spec promises it will.
  chipTextOnHighlight: '#FFFFFF',
  // Window edges + the name pill. Full-strength violet: the two vertical rules
  // ARE the sprint window, so they carry the fact even where the wash washes out
  // against the weekend shading.
  sprintBandEdge: VIOLET_600,
  // Band hatch — the same diagonal direction as the scrum bar texture, at a
  // wider pitch (see SPRINT_BAND_HATCH_PITCH) because it covers a whole region
  // rather than an 18px bar. Tinted violet rather than reusing deliveryTexture's
  // neutral ink so it belongs to the band and not to whatever it overlaps.
  sprintBandTexture: 'rgba(109,74,196,0.14)',
} as const;

/** Semantic type for the color palette. Both COLOR and COLOR_DARK satisfy this. */
export type ColorPalette = Record<keyof typeof COLOR, string>;

/** Dark-surface palette — light tokens for readability on neutral-surface dark (#12141E). */
export const COLOR_DARK: ColorPalette = {
  surface: '#15223C', // neutral-surface dark — navy-800 (brand v1.0, ADR-0103)
  rowBandAlt: 'rgba(255,255,255,0.025)',
  rowHover: 'rgba(255,255,255,0.05)', // synced row-hover wash (#2096) — mirrors --chrome-row-hover exactly
  weekend: 'rgba(255,255,255,0.03)',
  gridLine: 'rgba(255,255,255,0.08)',
  todayLine: SAGE_400, // sage-400 — the "now" on the path, holds on dark (ADR-0103)
  text: '#E8E8E8', // neutral-text-primary dark
  textSecondary: '#94A3B8', // Slate-400 — neutral-text-secondary dark
  barNormal: '#6FA0E8', // info (--info dark) — non-CP task, readable on the dark surface
  barCritical: '#F87171', // Red-400 — semantic-critical dark, 4.87:1 on #12141E
  barNearCritical: AMBER_ACCENT, // shell v2 near-critical frame on dark (#4796)
  barComplete: SAGE_400, // sage-400 — semantic on-track, holds on dark (ADR-0103)
  barSummary: '#9AA4B2', // slate-400 (brand neutral)
  milestone: AMBER_ACCENT, // brand-accent — unchanged
  // Light charcoal for arrows on the dark surface. Unified — no red variant.
  arrowNormal: '#B8B5AE',
  arrowCritical: '#B8B5AE',
  selectionRing: '#E9EDF3', // reversed ink — pale ring, distinct from sage bars on dark (ADR-0103)
  // Ghost bar on the dark navy surface (#2207). slate-500 @55% was only 1.91:1
  // on navy — the border vanished. Flip to the lighter slate-400 stop at 0.85
  // alpha ≈ 4.6:1, clearing WCAG 1.4.11 (3:1) — the mode-aware counterpart to
  // the light palette's slate-500 border. Fill flips to slate-400 @0.14 too.
  ghostFill: 'rgba(148,163,184,0.14)',
  ghostBorder: 'rgba(148,163,184,0.85)',
  // In dark mode the bar fills are the 400 stops (sage-400 #66B998, blue-400,
  // red-400) — light enough that white in-bar text fails WCAG 1.4.3 (white on
  // sage-400 ≈ 2.27:1). Near-black reads on every 400 fill (≈15.5:1 on sage-400),
  // so the dark-surface chip/initial text is ink, not white (brand skill, "Contrast on colored fills",
  // issue #1032). Light mode keeps white because its fills are the darker
  // 500/600 stops.
  chipTextOnSurface: '#1A1917',
  // Pill flips to light on the dark surface so it lightens (never darkens) the
  // area behind the ink chip text — the mode-aware counterpart to the light
  // palette's dark pill (issue 1638; mirrors the chipText white↔ink flip, 1032).
  chipPillOnSurface: 'rgba(255,255,255,0.18)',
  // Link worst-status dot on the dark surface — the lighter 400 stops read on
  // navy (mirrors the bar-fill light/dark flip above; issue 767, ADR-0155).
  linkDraft: '#FB923C', // orange-400
  linkOpen: '#4ADE80', // green-400
  // Drag-to-link preview on the dark surface — sage-400 brand-primary, the
  // lighter affordance stop that reads on navy (mirrors the light/dark flip of
  // barComplete / todayLine; #1666).
  linkPreview: SAGE_400, // sage-400 — brand-primary (dark)
  filterMarker: SAGE_400,
  deliveryScrum: VIOLET_400, // --violet/--agile dark (globals.css) — readable on the dark navy surface
  deliveryKanban: '#2DD4BF', // teal-400 — same hue as --teal/--kanban dark (globals.css)
  deliveryTexture: 'rgba(255,255,255,0.14)',
  // Sprint band on the dark navy surface (#2738) — the lighter violet stop, the
  // same light/dark flip deliveryScrum makes. The wash alpha rises slightly:
  // a 5.5% tint that reads on white disappears on navy.
  sprintBandFill: 'rgba(167,139,250,0.09)',
  chipTextOnHighlight: '#1A1917', // ink on the light violet-400 pill (issue #1032 flip)
  sprintBandEdge: VIOLET_400, // violet-400 — --agile dark
  sprintBandTexture: 'rgba(167,139,250,0.18)',
};

/**
 * Forced-colors (Windows High Contrast / `forced-colors: active`) palette (#1742).
 *
 * A `<canvas>` draws raw pixels that the forced-colors user-agent transform does
 * NOT touch — so a normally-painted Gantt is invisible or unreadable under a
 * high-contrast theme. The remedy (per MDN) is to detect the mode and repaint
 * using the CSS *system color* keywords, which the 2D context resolves to the
 * user's active theme: `Canvas`/`CanvasText` for surface/ink, `GrayText` for
 * de-emphasis, `Highlight` for the accent/selection, `LinkText` for links. The
 * system palette is intentionally flat (few colors), so bar *kinds* lean on
 * shape (milestone diamond, summary endcaps) and the Highlight accent for
 * critical/selection rather than hue — color is never the sole differentiator
 * here either. Semi-transparent tints (banding, weekend, ghost) collapse to the
 * solid surface/ink so nothing depends on alpha the theme may not honor.
 */
export const COLOR_FORCED: ColorPalette = {
  surface: 'Canvas',
  rowBandAlt: 'Canvas',
  rowHover: 'Canvas', // forced-colors: no decorative wash — other cues carry hover
  weekend: 'Canvas',
  gridLine: 'GrayText',
  todayLine: 'Highlight',
  text: 'CanvasText',
  textSecondary: 'GrayText',
  barNormal: 'CanvasText',
  barCritical: 'Highlight', // critical-path frame reads via the accent, not red
  barNearCritical: 'CanvasText', // near-critical reads by its dash, not hue (#4796)
  barComplete: 'GrayText',
  barSummary: 'CanvasText',
  milestone: 'CanvasText', // the diamond shape carries the distinction
  arrowNormal: 'CanvasText',
  arrowCritical: 'CanvasText',
  selectionRing: 'Highlight',
  ghostFill: 'Canvas',
  ghostBorder: 'GrayText',
  chipTextOnSurface: 'Canvas', // ink-filled bars → surface-colored in-bar text
  chipPillOnSurface: 'CanvasText',
  linkDraft: 'LinkText',
  linkOpen: 'LinkText',
  linkPreview: 'Highlight',
  // Forced colors: the marker must survive a high-contrast theme, and dimming
  // is suppressed there entirely (the OS palette has no opacity budget).
  filterMarker: 'Highlight',
  // Both delivery modes collapse to plain ink under forced-colors — the
  // texture PATTERN (stripes vs. dots), not hue, carries the distinction
  // here, matching the file's existing shape-over-hue policy for bar kinds.
  deliveryScrum: 'CanvasText',
  deliveryKanban: 'CanvasText',
  deliveryTexture: 'CanvasText', // alpha tints aren't honored under forced-colors
  // Sprint band under forced colors (#2738): the wash collapses to the surface —
  // a solid ink region behind every bar would swallow the bars it exists to
  // frame, and the system palette has no opacity budget to soften it. The window
  // survives as its two `Highlight` edge rules and a `GrayText` hatch, which is
  // the same shape-and-line-over-hue policy the bar kinds already follow here.
  sprintBandFill: 'Canvas',
  sprintBandEdge: 'Highlight',
  sprintBandTexture: 'GrayText',
  chipTextOnHighlight: 'HighlightText',
};

/**
 * Pick the palette for a paint pass. Forced-colors wins over dark/light because
 * the high-contrast theme is a hard user preference (accessibility), not a
 * cosmetic mode. Pure + exported so the selection is unit-testable without a
 * canvas.
 */
export function pickPalette(dark: boolean, forced: boolean): ColorPalette {
  if (forced) return COLOR_FORCED;
  return dark ? COLOR_DARK : COLOR;
}

// Active palette — swapped by GanttEngineImpl before each paint pass.
// Synchronous access only: set immediately before any draw call, never in async context.
let _palette: ColorPalette = COLOR;

/**
 * Switch the active color palette for all subsequent draw calls in the current pass.
 * Called by GanttEngineImpl at the start of each paint method.
 */
// Whether the ACTIVE palette is the forced-colors one. Kept alongside `_palette`
// because a few marks need more than a different color under a high-contrast
// theme — see `drawSprintBands`, where the correct forced-colors treatment is to
// skip a fill entirely rather than to paint it in a system color (rule 295).
let _forcedColors = false;

export function setRendererColorMode(dark: boolean, forced = false): void {
  _palette = pickPalette(dark, forced);
  _forcedColors = forced;
}

/**
 * Where the on-canvas task name renders relative to its bar (#2097 Chart menu):
 * - `next`   — immediately right of the bar end, capped to the room it has
 * - `hidden` — not drawn at all (the default on both surfaces since #2960, where
 *              the outline carries every name)
 *
 * A third value, `left`, drew a canvas-owned frozen name column and was retired
 * in #2960 along with the Timeline layout that hid the outline.
 */
export type TaskNamePlacement = 'next' | 'hidden';

/**
 * Presentation toggles for what the canvas paints, controlled by the Schedule
 * Display menu's "Chart" section (#2097). Dependency-line visibility is handled
 * upstream by filtering the links array (so hidden arrows also drop out of
 * hit-testing), so it is deliberately absent here — this struct covers only the
 * per-bar decorations the engine draws internally.
 */
export interface ChartRenderOptions {
  taskNamePlacement: TaskNamePlacement;
  showProgressPills: boolean;
  /** Draw sprint-window bands over the rows of sprint-driven subtrees (#2738).
   *  A presentation toggle, NOT a view switch: turning it off hides the band and
   *  changes nothing else — the same bars, the same links, the same one plan. */
  showSprintBands: boolean;
  /** Draw the drawn baseline's ghost bar behind each task bar (#3821). The host
   *  resolves this to `pref && a baseline's dates are loaded`, so the engine never
   *  has to know why it is off. */
  showBaselineBars?: boolean;
  /**
   * Shell v2 critical path at rest (#4796). When set, a critical bar wears a
   * SOLID red frame and a near-critical one (not critical, total float at or
   * under `nearCriticalDays` — the server's effective project threshold) a
   * DASHED amber frame, so the two differ by line pattern as well as hue and
   * survive grayscale. `nearCriticalDays` is null until the project has loaded:
   * no near-critical frame is drawn from a guessed threshold. Absent (v1), the
   * dashed critical frame of #4397 stands.
   */
  criticalAtRest?: { nearCriticalDays: number | null } | null;
  /**
   * Shell v2 density rules (`resolveDensity`, ADR-1485). Present, the engine thins
   * links and drops on-bar labels on a crowded chart, unless the reader chose
   * `showAll`. Absent (v1, the program schedule), everything always draws.
   */
  density?: { showAll: boolean } | null;
}

// Active chart options — swapped by GanttEngineImpl before each paint pass,
// mirroring the _palette module-state pattern. Synchronous access only.
let _chartOptions: ChartRenderOptions = {
  taskNamePlacement: 'next',
  showProgressPills: true,
  showSprintBands: true,
  showBaselineBars: false,
};

/** Set the chart presentation toggles for subsequent draw calls (#2097). */
export function setRendererChartOptions(opts: ChartRenderOptions): void {
  _chartOptions = opts;
}

/** Read the active chart options (for callers that must skip a whole draw pass). */
export function getRendererChartOptions(): ChartRenderOptions {
  return _chartOptions;
}

/**
 * Rolled-up delivery mode per task id — the SAME map the outline's gutter and
 * chip are built from (`computeRowModes`, #2737), pushed by GanttEngineImpl
 * before each bar-painting pass (#3040).
 *
 * Module state mirroring the `_palette` / `_chartOptions` pattern: synchronous
 * access only, set immediately before any draw call.
 *
 * Empty is a legitimate state, not a bug — a host with no rollup to push (the
 * read-only program schedule) gets the pre-#3040 behavior, each bar drawn from
 * its own stored field. `resolveBarMode` implements that fallback.
 */
let _rowModes: ReadonlyMap<string, RowMode> = new Map();

/** Push the outline's rolled-up row modes for subsequent draw calls (#3040). */
export function setRendererRowModes(modes: ReadonlyMap<string, RowMode>): void {
  _rowModes = modes;
}

/**
 * What a bar's mode mark should draw.
 *
 * `'milestone'` is returned for a row whose OWN stored field is `milestone`,
 * ahead of any rollup lookup, and that ordering is load-bearing: `computeRowModes`
 * deliberately treats milestones as contributing nothing (a gate inside a scrum
 * phase must not make the phase read MIXED), so the rollup can never describe a
 * milestone row — it would report `waterfall` and silently drop the cross-hatch this
 * rare edge case has drawn since #2727.
 */
function resolveBarMode(task: Task): RowMode | 'milestone' {
  if (task.deliveryMode === 'milestone') return 'milestone';
  const rolled = _rowModes.get(task.id);
  // A gate or a value this client does not know has no work mode to draw.
  if (rolled && rolled.parts.length > 0) return rolled;
  if (task.deliveryMode === 'scrum') return { kind: 'scrum', parts: ['scrum'] };
  if (task.deliveryMode === 'kanban') return { kind: 'kanban', parts: ['kanban'] };
  return { kind: 'waterfall', parts: ['waterfall'] };
}

// ---------------------------------------------------------------------------
// Helper: is a UTC date a weekend?
// ---------------------------------------------------------------------------

/**
 * Is this UTC day non-working for the project's calendar (#1498)? The weekly mask
 * uses the server's `1 << pythonWeekday` bits, and `getUTCDay()` — never the local
 * getter — so a viewer behind UTC never shades Friday (rule 56). Exceptions are
 * checked by ISO string; the string is built only when there are any.
 */
export function isNonWorkingDay(date: Date, workingTime: WorkingTimeConfig): boolean {
  const dow = date.getUTCDay(); // 0 = Sun … 6 = Sat
  const bit = 1 << (dow === 0 ? 6 : dow - 1);
  if ((workingTime.mask & bit) === 0) return true;
  if (workingTime.exceptions.length === 0) return false;
  return expandedExceptionDays(workingTime.exceptions).has(date.toISOString().slice(0, 10));
}

/**
 * Expanded non-working ISO days per exceptions array. Shading asks once per visible
 * day column per repaint, so a linear range scan over every holiday each time is
 * wasted work; the array identity changes only when the calendar does, so a WeakMap
 * keyed on it expands each calendar once. Expansion is capped per range so a
 * malformed multi-century exception cannot allocate unboundedly.
 */
const _exceptionDayCache = new WeakMap<object, ReadonlySet<string>>();
const MAX_EXCEPTION_RANGE_DAYS = 3660;

function expandedExceptionDays(exceptions: WorkingTimeConfig['exceptions']): ReadonlySet<string> {
  const cached = _exceptionDayCache.get(exceptions);
  if (cached) return cached;
  const days = new Set<string>();
  const dayMs = 86_400_000;
  for (const e of exceptions) {
    const start = Date.parse(`${e.start}T00:00:00Z`);
    const end = Date.parse(`${e.end}T00:00:00Z`);
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    const last = Math.min(end, start + MAX_EXCEPTION_RANGE_DAYS * dayMs);
    for (let ms = start; ms <= last; ms += dayMs) {
      days.add(new Date(ms).toISOString().slice(0, 10));
    }
  }
  _exceptionDayCache.set(exceptions, days);
  return days;
}

// ---------------------------------------------------------------------------
// Draw: background layer
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Text measurement cache (#1539)
// ---------------------------------------------------------------------------

/**
 * `ctx.measureText` width keyed by (font, text). A width is a pure function of
 * those two, but measuring is a layout call and the label / chip / initials
 * passes repeated it for the same frame-invariant strings on every repaint.
 * Entries are dropped wholesale when the web font finishes loading (widths
 * change) and past a size cap; callers must have set `ctx.font` first.
 */
const _textWidthCache = new Map<string, number>();
const TEXT_WIDTH_CACHE_MAX = 5_000;

export function resetTextMeasureCache(): void {
  _textWidthCache.clear();
}

if (typeof document !== 'undefined' && document.fonts?.addEventListener) {
  document.fonts.addEventListener('loadingdone', resetTextMeasureCache);
}

function measureTextWidth(ctx: CanvasRenderingContext2D, text: string): number {
  const key = `${ctx.font}\u0000${text}`;
  let w = _textWidthCache.get(key);
  if (w === undefined) {
    if (_textWidthCache.size >= TEXT_WIDTH_CACHE_MAX) _textWidthCache.clear();
    w = ctx.measureText(text).width;
    _textWidthCache.set(key, w);
  }
  return w;
}

// ---------------------------------------------------------------------------
// Label placement: measured text runs vs keep-out geometry (#2434)
// ---------------------------------------------------------------------------

/** Axis-aligned box in CONTENT space (y includes the scrollTop offset). */
interface LabelRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Half the vertical extent of a name run — the 11px label font's line box. */
const LABEL_RUN_HALF_HEIGHT = 6;

/**
 * Geometry an on-bar task name must not overdraw, collected by
 * {@link paintDependencyLayout} for the frame whose labels paint next:
 * arrowheads and vertical arrow segments that pass THROUGH a label's row band.
 * A segment that merely starts or ends in the row (the exit stub and trunk
 * origin of the task's own arrow, which unavoidably leaves at row-center) is
 * not a keep-out — the halo knocks those out of the glyphs (#2096).
 */
let _labelKeepouts: LabelRect[] = [];
/** Labels already drawn this frame, by row — a later label yields to another row's. */
let _drawnLabels = new Map<number, LabelRect>();

/** Clear label keep-outs and drawn-label history (start of a label frame). */
export function resetLabelPlacement(): void {
  _labelKeepouts = [];
  _drawnLabels = new Map();
}

function rectsOverlap(a: LabelRect, b: LabelRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * Whether a label occupying `rect` may be painted. Priority (highest first):
 * arrows → labels drawn earlier (row order) → this label. Suppression, never
 * truncation or repositioning: the outline already carries every name, so an
 * absent label is cheaper than a half-struck one (ADR-1413).
 */
function labelFits(rect: LabelRect, rowIndex: number): boolean {
  for (const k of _labelKeepouts) if (rectsOverlap(rect, k)) return false;
  // A repaint of the same row replaces its own entry rather than colliding with it.
  for (const [row, d] of _drawnLabels) if (row !== rowIndex && rectsOverlap(rect, d)) return false;
  return true;
}

/** Record a frame's arrow geometry as label keep-outs. `scrollTop` re-adds the viewport offset. */
function collectLabelKeepouts(paths: PendingPath[], scrollTop: number): void {
  const out: LabelRect[] = [];
  for (const p of paths) {
    const ah = p.arrowhead;
    if (ah) {
      const sz = 9;
      const xs = [
        ah.tipX,
        ah.tipX - sz * Math.cos(ah.angle - 0.4),
        ah.tipX - sz * Math.cos(ah.angle + 0.4),
      ];
      const ys = [
        ah.tipY,
        ah.tipY - sz * Math.sin(ah.angle - 0.4),
        ah.tipY - sz * Math.sin(ah.angle + 0.4),
      ];
      out.push({
        left: Math.min(...xs),
        right: Math.max(...xs),
        top: Math.min(...ys) + scrollTop,
        bottom: Math.max(...ys) + scrollTop,
      });
    }
    if (p.bezier) continue;
    for (let i = 1; i < p.pts.length; i++) {
      const a = p.pts[i - 1];
      const b = p.pts[i];
      if (Math.abs(a.x - b.x) >= 0.5) continue; // not vertical
      // Both endpoints sit at row-center; shrink by half a row each end so only
      // the rows the segment passes THROUGH count. The endpoint rows hold the
      // task's own stub/trunk origin, which the halo already handles.
      const top = Math.min(a.y, b.y) + scrollTop + ROW_HEIGHT / 2;
      const bottom = Math.max(a.y, b.y) + scrollTop - ROW_HEIGHT / 2;
      if (bottom <= top) continue;
      out.push({ left: a.x - 1, right: a.x + 1, top, bottom });
    }
  }
  _labelKeepouts = out;
  _drawnLabels = new Map();
}

/**
 * Draw alternating row bands for the given visible row range.
 * Called on canvas-bg; only odd rows get the alt shade.
 * All y-coordinates are viewport-relative: subtract scrollTop from content y.
 */
export function drawRowBands(
  ctx: CanvasRenderingContext2D,
  firstRow: number,
  lastRow: number,
  _scrollLeft: number,
  scrollTop: number,
  canvasWidth: number,
): void {
  // Hoisted: ROW_HEIGHT is a live binding (#2997) and this runs per visible row
  // on every frame — read it once rather than through the module namespace on
  // each iteration.
  const rowH = ROW_HEIGHT;
  for (let i = firstRow; i <= lastRow; i++) {
    if (i % 2 !== 0) {
      ctx.fillStyle = _palette.rowBandAlt;
      // canvasWidth is already viewport-space; adding scrollLeft overdrew the band.
      ctx.fillRect(0, i * rowH + CHART_HEADER_HEIGHT - scrollTop, canvasWidth, rowH);
    }
  }
}

/**
 * Draw the full-width hover-row wash for the hovered row (#2096).
 *
 * Painted on the bars layer at the start of the pass (behind the bars) so the
 * hovered row reads as one unit across the task table and the canvas — the table
 * side highlights the same row via `hoveredTaskId`. Clipped to below the header;
 * a no-op when the row is scrolled out of view or above the fold.
 */
export function drawHoverRowBand(
  ctx: CanvasRenderingContext2D,
  rowIndex: number,
  scrollTop: number,
  viewportWidth: number,
  viewportHeight: number,
): void {
  const y = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT - scrollTop;
  if (y + ROW_HEIGHT <= CHART_HEADER_HEIGHT || y >= viewportHeight) return;
  const top = Math.max(y, CHART_HEADER_HEIGHT);
  const height = Math.min(y + ROW_HEIGHT, viewportHeight) - top;
  if (height <= 0) return;
  ctx.fillStyle = _palette.rowHover;
  ctx.fillRect(0, top, viewportWidth, height);
}

/** Radius of the drag-to-link handle (logical px). */
const LINK_HANDLE_RADIUS = 3.5;

/**
 * Draw the drag-to-link handle at a bar's right edge on the hovered row (#2702).
 *
 * Drag-to-link worked, but at rest its only cue was a `crosshair` cursor over an
 * invisible 8px strip — an evaluator had no way to learn the gesture exists without
 * already knowing it. The legend has always *called* it "the handle at a bar's right
 * edge"; this draws the thing that sentence describes.
 *
 * Hover-scoped rather than always-on: a dot on every bar at rest would add N marks to
 * a dense chart and compete with the milestone diamond and the progress pill. Hover
 * already scopes the row band, so the handle rides an established signal.
 *
 * `cx` MUST come from LINK_DOT_CENTER_OFFSET against the hit index's own `barRight`.
 * A handle drawn off its hotspot is worse than none: the user aims at what they see,
 * misses, and starts a *move* drag instead — silently rescheduling the task.
 *
 * Hollow, matching the legend's unfilled RadioDotIcon, so it reads as a grab point
 * rather than a status dot. In forced-colors mode the palette resolves to Highlight,
 * which keeps it visible where the decorative hover wash is suppressed.
 */
export function drawLinkHandle(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, LINK_HANDLE_RADIUS, 0, Math.PI * 2);
  // Fill with the chart surface first so a dependency arrow passing beneath does not
  // read through the hollow center and turn the handle into a smudge.
  ctx.fillStyle = _palette.surface;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = _palette.linkPreview;
  ctx.stroke();
  ctx.restore();
}

/**
 * Draw vertical grid lines aligned to scale minor ticks, plus horizontal row
 * separators for the visible range.
 *
 * Called on canvas-bg.
 */
export function drawGridLines(
  ctx: CanvasRenderingContext2D,
  scales: GanttScaleData,
  scrollLeft: number,
  scrollTop: number,
  canvasHeight: number,
  firstRow: number,
  lastRow: number,
  workingTime: WorkingTimeConfig = MON_FRI_WORKING_TIME,
): void {
  ctx.strokeStyle = _palette.gridLine;
  ctx.lineWidth = 1;

  // Vertical lines: walk 1-day steps across the VISIBLE window only (issue 1570).
  // A multi-year project at day/week zoom has thousands of day-steps between
  // scales.start and scales.end; since _onScroll marks a full repaint on
  // every pan/scroll frame (rule 60's dirty-rect design doesn't cover
  // background-layer content), walking the whole project range here was the
  // largest per-frame CPU cost in the scroll path. Clip to [scrollLeft,
  // scrollLeft + viewportWidth] by seeding `ms` at the first visible day and
  // breaking once we pass the right edge — days outside that span were never
  // drawn anyway (the old in-loop `if (x in view)` check just skipped them
  // after paying the iteration cost).
  const startMs = scales.start.getTime();
  const endMs = scales.end.getTime();
  const dayMs = 86_400_000;
  const viewportWidth = ctx.canvas.width / (window.devicePixelRatio || 1);
  const pxPerDayPx = dayMs * scales.pxPerMs;

  ctx.beginPath();
  let ms = startMs;
  if (pxPerDayPx > 0) {
    const firstVisibleSteps = Math.max(0, Math.floor((scrollLeft - 1) / pxPerDayPx));
    ms = Math.min(endMs, startMs + firstVisibleSteps * dayMs);
  }
  while (ms <= endMs) {
    const x = (ms - startMs) * scales.pxPerMs - scrollLeft;
    if (x > viewportWidth + 1) break;
    if (x >= -1) {
      const date = new Date(ms);
      // Weekend shading (rule 74) — draw on bg canvas, below the header
      if (isNonWorkingDay(date, workingTime)) {
        const dayWidth = dayMs * scales.pxPerMs;
        ctx.fillStyle = _palette.weekend;
        ctx.fillRect(
          x,
          CHART_HEADER_HEIGHT,
          dayWidth,
          canvasHeight + scrollTop - CHART_HEADER_HEIGHT,
        );
      }
      ctx.moveTo(x + 0.5, CHART_HEADER_HEIGHT);
      ctx.lineTo(x + 0.5, canvasHeight + scrollTop);
    }
    ms += dayMs;
  }
  ctx.stroke();

  // Horizontal row separators
  ctx.beginPath();
  ctx.strokeStyle = _palette.gridLine;
  const rowH = ROW_HEIGHT; // hoisted live binding — see drawRowBands (#2997)
  for (let i = firstRow; i <= lastRow + 1; i++) {
    const y = i * rowH + CHART_HEADER_HEIGHT - scrollTop + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(ctx.canvas.width / (window.devicePixelRatio || 1), y);
  }
  ctx.stroke();
}

/**
 * Draw the "today" vertical line on canvas-bg.
 * Uses the sage path color (todayLine: sage-600 light / sage-400 dark) at full height.
 */
export function drawTodayLine(
  ctx: CanvasRenderingContext2D,
  scales: GanttScaleData,
  scrollLeft: number,
  canvasHeight: number,
): void {
  const today = todayISO();
  const x = dateToLeft(today, scales) - scrollLeft;

  if (x < -2 || x > ctx.canvas.width / (window.devicePixelRatio || 1) + 2) return;

  ctx.save();
  ctx.strokeStyle = _palette.todayLine;
  ctx.lineWidth = 2;
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.moveTo(x + 0.5, CHART_HEADER_HEIGHT);
  ctx.lineTo(x + 0.5, canvasHeight);
  ctx.stroke();
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Draw: sprint-window bands (#2738, ADR-0803)
// ---------------------------------------------------------------------------

/**
 * Horizontal step between band hatch lines, in logical px.
 *
 * Wider than `drawDeliveryModeMark`'s 6px scrum pitch on purpose. That hatch
 * fills an 18px bar, where 6px reads as a texture; the same pitch stretched over
 * a region hundreds of pixels tall reads as a solid screen and buries the bars
 * the band is drawn behind. Same 45° direction, lower density — the texture
 * family is the vocabulary, the pitch is a function of the area.
 */
const SPRINT_BAND_HATCH_PITCH = 10;

/**
 * Dash pattern for the band's two window rules.
 *
 * Not decoration — it is the band's shape channel. Under `forced-colors` the
 * band edge and the today line both resolve to `Highlight`, and a solid 2px
 * vertical rule would be pixel-identical to "now": three indistinguishable lines
 * where one of them is ADR-0103's load-bearing mark. The dash also carries the
 * window at zoom levels where the band is too narrow for its name pill, which is
 * the case that would otherwise leave hue as the sole carrier (WCAG 1.4.1).
 */
const SPRINT_BAND_EDGE_DASH = [5, 3];

/**
 * Duration of the band fade-in, in ms.
 *
 * Short enough to read as the band *arriving* rather than as an animation the
 * user has to wait through — the chart is otherwise instantaneous, and a slow
 * reveal on a presentation toggle would feel like a load.
 */
export const SPRINT_BAND_FADE_MS = 180;

/**
 * Eased alpha for a band fade-in that started `elapsedMs` ago.
 *
 * Ease-out quadratic: most of the opacity lands early, so the band is legible
 * almost immediately and only the last few percent are spent settling. Pure and
 * exported so the ramp is unit-testable without a canvas or a rAF loop — the
 * engine owns the clock, this owns the curve.
 *
 * NOTE: reduced motion is NOT handled here. The engine skips the ramp entirely
 * under `prefers-reduced-motion` (rule 70) and paints at alpha 1 on the first
 * frame; clamping the curve instead would still schedule the repaint loop.
 */
export function sprintBandFadeAlpha(elapsedMs: number): number {
  if (elapsedMs >= SPRINT_BAND_FADE_MS) return 1;
  if (elapsedMs <= 0) return 0;
  const t = elapsedMs / SPRINT_BAND_FADE_MS;
  return 1 - (1 - t) * (1 - t);
}

/** Viewport-relative rect for a band, or null when it is entirely off-screen. */
interface BandRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** Band top before header/viewport clamping — where the name pill is anchored. */
  anchorTop: number;
}

/**
 * Project one band into viewport coordinates, culling anything off-screen.
 *
 * Until #3012 this was shared with a `drawSprintBandLabels` pass on the bars
 * layer, which had to agree with the wash pixel-for-pixel or the name pill
 * detached from the region it named. The cadence rail replaced that pill — a
 * band's name now lives on the time axis, not on the band — so this projection
 * has one consumer again and that agreement problem is gone with it.
 */
function bandRect(
  band: SprintBand,
  scales: GanttScaleData,
  scrollLeft: number,
  scrollTop: number,
  viewportWidth: number,
  viewportHeight: number,
): BandRect | null {
  const left = dateToLeft(band.startDate, scales) - scrollLeft;
  // Inclusive finish, closed at the end of the finish day — the same convention
  // every bar uses, so a task finishing on the sprint's last day ends flush with
  // the band edge instead of a day short of it.
  const right = dateToRight(band.finishDate, scales) - scrollLeft;
  const anchorTop = band.firstRow * ROW_HEIGHT + CHART_HEADER_HEIGHT - scrollTop;
  const bottom = (band.lastRow + 1) * ROW_HEIGHT + CHART_HEADER_HEIGHT - scrollTop;
  if (right <= left) return null;
  if (right <= 0 || left >= viewportWidth) return null;
  if (bottom <= CHART_HEADER_HEIGHT || anchorTop >= viewportHeight) return null;
  return {
    left,
    right,
    // Clamp to below the header band and inside the viewport so a band scrolled
    // past the fold cannot bleed over the retained date header.
    top: Math.max(anchorTop, CHART_HEADER_HEIGHT),
    bottom: Math.min(bottom, viewportHeight),
    anchorTop,
  };
}

/**
 * Draw the sprint-window bands on canvas-bg (#2738, ADR-0803).
 *
 * A band is a wash + hatch + edge rules over the rows of a sprint-driven subtree,
 * spanning the sprint's own window on the shared date axis. It is drawn on the
 * BACKGROUND layer, between the grid and the today line, which is what makes the
 * hybrid claim legible rather than merely present: every waterfall bar, every
 * dependency arrow and the critical-path frame paint on the layer above and stay
 * fully readable through it. Nothing forks — an arrow crosses into and out of a
 * band exactly as it crosses anything else, because the band is paint, not a
 * container.
 *
 * Zoom- and pan-safe by construction: the horizontal extent is derived from the
 * live `scales` on every paint (Month and Quarter tiers included) and the
 * vertical extent from row indices, so there is no cached pixel geometry to go
 * stale. The engine already forces a full bg repaint on scroll and zoom.
 *
 * `alpha` multiplies the whole band so the engine can fade it in; pass 1 for a
 * static paint. Bands are skipped entirely at alpha 0.
 */
/**
 * The wash + 45° hatch inside one band's on-screen rect, clipped to it.
 *
 * Under forced-colors the wash is NOT painted at all. The palette entry
 * collapses to the opaque system `Canvas`, and this fill runs AFTER
 * drawGridLines — so painting it would erase every day tick and row
 * separator inside the band, which is the one cue a high-contrast user needs
 * most on a wide chart. The hatch and the edge rules carry the window there
 * instead (rule 295).
 */
function drawSprintBandWash(
  ctx: CanvasRenderingContext2D,
  clipLeft: number,
  top: number,
  bottom: number,
  width: number,
  height: number,
  alpha: number,
): void {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.rect(clipLeft, top, width, height);
  ctx.clip();

  if (!_forcedColors) {
    ctx.fillStyle = _palette.sprintBandFill;
    ctx.fillRect(clipLeft, top, width, height);
  }

  // Same 45° bottom-left → top-right direction as the scrum bar hatch, so the
  // band and the bars inside it read as one texture family (WCAG 1.4.1: the
  // window survives a color-vision deficiency and a monochrome print).
  ctx.strokeStyle = _palette.sprintBandTexture;
  ctx.lineWidth = 1;
  for (let hx = clipLeft - height; hx < clipLeft + width; hx += SPRINT_BAND_HATCH_PITCH) {
    ctx.beginPath();
    ctx.moveTo(hx, bottom);
    ctx.lineTo(hx + height, top);
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * The band's bracket: two vertical edge rules plus top/bottom hairlines,
 * drawn OUTSIDE the wash's clip — a 2px stroke centered on the boundary
 * would lose half its width to a clip that ends exactly there. Only drawn
 * where the real edge is on screen; a clamped edge is the viewport, not the
 * subtree boundary, and ruling it would lie.
 */
function drawSprintBandEdges(
  ctx: CanvasRenderingContext2D,
  rect: BandRect,
  clipLeft: number,
  clipRight: number,
  viewportWidth: number,
  viewportHeight: number,
  alpha: number,
): void {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = _palette.sprintBandEdge;
  ctx.lineWidth = 2;
  ctx.setLineDash(SPRINT_BAND_EDGE_DASH);
  ctx.beginPath();
  if (rect.left >= 0 && rect.left <= viewportWidth) {
    ctx.moveTo(rect.left, rect.top);
    ctx.lineTo(rect.left, rect.bottom);
  }
  if (rect.right >= 0 && rect.right <= viewportWidth) {
    ctx.moveTo(rect.right, rect.top);
    ctx.lineTo(rect.right, rect.bottom);
  }
  ctx.stroke();

  // Top and bottom hairlines close the bracket, so the band reads as a region
  // bounded on all four sides rather than as two unrelated vertical rules.
  ctx.lineWidth = 1;
  ctx.setLineDash([]);
  ctx.beginPath();
  if (rect.anchorTop >= CHART_HEADER_HEIGHT) {
    ctx.moveTo(clipLeft, rect.anchorTop + 0.5);
    ctx.lineTo(clipRight, rect.anchorTop + 0.5);
  }
  if (rect.bottom < viewportHeight) {
    ctx.moveTo(clipLeft, rect.bottom - 0.5);
    ctx.lineTo(clipRight, rect.bottom - 0.5);
  }
  ctx.stroke();
  ctx.restore();
}

export function drawSprintBands(
  ctx: CanvasRenderingContext2D,
  bands: readonly SprintBand[],
  scales: GanttScaleData,
  scrollLeft: number,
  scrollTop: number,
  viewportWidth: number,
  viewportHeight: number,
  alpha = 1,
): void {
  if (!bands.length || alpha <= 0) return;

  for (const band of bands) {
    const rect = bandRect(band, scales, scrollLeft, scrollTop, viewportWidth, viewportHeight);
    if (!rect) continue;

    // Clip to the on-screen intersection before hatching, so the line loop is
    // bounded by the viewport and not by the band's full (possibly multi-year,
    // multi-thousand-row) extent.
    const clipLeft = Math.max(rect.left, 0);
    const clipRight = Math.min(rect.right, viewportWidth);
    const width = clipRight - clipLeft;
    const height = rect.bottom - rect.top;
    if (width <= 0 || height <= 0) continue;

    drawSprintBandWash(ctx, clipLeft, rect.top, rect.bottom, width, height, alpha);
    drawSprintBandEdges(ctx, rect, clipLeft, clipRight, viewportWidth, viewportHeight, alpha);
  }
}

// ---------------------------------------------------------------------------
// Draw: timeline date header
// ---------------------------------------------------------------------------

/**
 * Return a stable string key for the major or minor unit that contains `date`.
 * Used to detect unit-boundary transitions when walking the date range.
 *
 * In fiscal mode the quarter and year keys follow the workspace fiscal-year
 * start, so cells break on fiscal — not calendar — boundaries (#755).
 */
function getUnitKey(
  date: Date,
  unit: 'day' | 'week' | 'month' | 'quarter' | 'year',
  fiscal: FiscalConfig,
): string {
  switch (unit) {
    case 'day':
      return date.toISOString().slice(0, 10);
    case 'week': {
      const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
      d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
      const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
      const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
      return `${d.getUTCFullYear()}-W${weekNo}`;
    }
    case 'month':
      return `${date.getUTCFullYear()}-${date.getUTCMonth()}`;
    case 'quarter':
      return fiscal.mode === 'fiscal'
        ? fiscalQuarterKey(date, fiscal.startMonth)
        : `${date.getUTCFullYear()}-Q${Math.floor(date.getUTCMonth() / 3)}`;
    case 'year':
      return fiscal.mode === 'fiscal'
        ? fiscalYearKey(date, fiscal.startMonth)
        : `${date.getUTCFullYear()}`;
  }
}

/** Draw a single header cell (label + left border) clipped to its bounds. */
function drawHeaderCell(
  ctx: CanvasRenderingContext2D,
  label: string,
  cellX: number,
  cellY: number,
  cellWidth: number,
  cellHeight: number,
): void {
  if (cellWidth < 4) return;

  // Left separator
  ctx.strokeStyle = _palette.gridLine;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(Math.floor(cellX) + 0.5, cellY);
  ctx.lineTo(Math.floor(cellX) + 0.5, cellY + cellHeight);
  ctx.stroke();

  // Label text, clipped to the cell.
  // Pin the text x to Math.max(cellX + 6, 4) so the label remains visible when
  // the cell's left boundary has scrolled off-screen (e.g. viewing mid-April
  // when the April header cell started at canvas-origin position to the left of
  // the current viewport). This is the standard "sticky label" Gantt pattern.
  ctx.save();
  ctx.beginPath();
  ctx.rect(cellX + 4, cellY, Math.max(0, cellWidth - 4), cellHeight);
  ctx.clip();
  ctx.fillStyle = _palette.textSecondary;
  ctx.font = headerFont();
  ctx.textBaseline = 'middle';
  ctx.fillText(label, Math.max(cellX + 6, 4), cellY + cellHeight / 2);
  ctx.restore();
}

/** Safety cap on the backward walk in `findCellStart` — the largest possible
 *  header cell is one year (365/366 days, calendar or fiscal), so this bounds
 *  the search to a small constant regardless of total project length. */
const MAX_UNIT_CELL_DAYS = 400;

/**
 * Find the start (ms, Date, unit key) of the header cell that contains
 * `fromMs`, walking backward in single-day steps and stopping at the first
 * day whose `getUnitKey` differs.
 *
 * Used to seed the major/minor row walk in `drawTimelineHeader` at the first
 * VISIBLE day instead of at `scales.start` (issue 1570) — reusing `getUnitKey`
 * (rather than computing a unit-start date independently per unit) guarantees
 * the seeded boundary matches the forward walk exactly, including the fiscal
 * quarter/year offsets `getUnitKey` applies in fiscal mode. The walk is
 * bounded by `MAX_UNIT_CELL_DAYS`, so it costs at most one cell's worth of
 * iterations — not O(days since project start).
 */
function findCellStart(
  fromMs: number,
  unit: HeaderUnit,
  fiscal: FiscalConfig,
): { ms: number; date: Date; key: string } {
  const dayMs = 86_400_000;
  let ms = fromMs;
  let date = new Date(ms);
  const key = getUnitKey(date, unit, fiscal);
  for (let i = 0; i < MAX_UNIT_CELL_DAYS; i++) {
    const prevMs = ms - dayMs;
    const prevDate = new Date(prevMs);
    if (getUnitKey(prevDate, unit, fiscal) !== key) break;
    ms = prevMs;
    date = prevDate;
  }
  return { ms, date, key };
}

/**
 * Draw the two-row timeline date ruler at y = 0..HEADER_HEIGHT on canvas-bg.
 * Top row: major unit (day, week, month, quarter, or year).
 * Bottom row: minor unit (day, week, month, quarter, or year).
 *
 * Auto-tier (#351, rule 127): the emphasized (major) and de-emphasized (minor)
 * units are chosen from the CONTINUOUS `pxPerDay` of the scale, not the discrete
 * `zoomLevel` enum — so the header swaps emphasis smoothly across the whole
 * Day↔Year continuum as the user pinch / Ctrl-wheel zooms.
 *
 * Called on every full repaint of canvas-bg, after row bands and grid lines
 * so it paints over any content that overflowed into the header area.
 */
export function drawTimelineHeader(
  ctx: CanvasRenderingContext2D,
  scales: GanttScaleData,
  scrollLeft: number,
  canvasWidth: number,
  fiscal: FiscalConfig = CALENDAR_QUARTERS,
): void {
  const pxPerDay = scales.pxPerMs * 86_400_000;
  const { major: majorUnit, minor: minorUnit } = headerUnitsForPxPerDay(pxPerDay);
  const dayMs = 86_400_000;
  const startMs = scales.start.getTime();
  const endMs = scales.end.getTime();

  // First visible day (issue 1570) — both rows seed their walk here instead of at
  // scales.start. A multi-year project at day/week zoom has thousands of
  // day-steps between scales.start and scales.end, and the header walks that
  // twice (major + minor); since _onScroll marks a full repaint on every
  // pan/scroll frame, this was the largest per-frame cost in the scroll path.
  const pxPerDayPx = dayMs * scales.pxPerMs;
  const firstVisibleMs =
    pxPerDayPx > 0
      ? Math.min(
          endMs,
          Math.max(startMs, startMs + Math.floor((scrollLeft - 1) / pxPerDayPx) * dayMs),
        )
      : startMs;

  // Opaque background covers any row bands that reached the header area
  ctx.fillStyle = _palette.surface;
  ctx.fillRect(0, 0, canvasWidth, HEADER_HEIGHT);

  // Bottom border separating header from task area
  ctx.strokeStyle = _palette.gridLine;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, HEADER_HEIGHT - 0.5);
  ctx.lineTo(canvasWidth, HEADER_HEIGHT - 0.5);
  ctx.stroke();

  // --- Major row (top half) ---
  {
    // Seed from the unit boundary at/just-left-of the first visible day —
    // not `''`/`startMs` — so a cell that's already scrolled halfway off the
    // left edge still opens correctly and renders its sticky label (#96),
    // instead of being (re)treated as starting at the viewport edge.
    const seed = findCellStart(firstVisibleMs, majorUnit, fiscal);
    let prevKey = seed.key;
    let cellStartCanvasX = (seed.ms - startMs) * scales.pxPerMs;
    let cellStartDate: Date = seed.date;

    let ms = seed.ms + dayMs;
    while (ms <= endMs + dayMs) {
      const date = new Date(ms);
      const key = getUnitKey(date, majorUnit, fiscal);

      if (key !== prevKey) {
        const canvasX = (ms - startMs) * scales.pxPerMs;
        const cellX = cellStartCanvasX - scrollLeft;
        const cellWidth = canvasX - scrollLeft - cellX;
        const label = timescaleLabel(
          majorUnit,
          cellStartDate,
          cellWidth,
          fiscal,
          headerFontPx() / HEADER_FONT_BASE_PX,
        );
        drawHeaderCell(ctx, label, cellX, 0, cellWidth, HEADER_MAJOR_HEIGHT);

        cellStartCanvasX = canvasX;
        cellStartDate = date;
        prevKey = key;

        // Every cell through this one is drawn; once the newly-opened cell
        // itself starts past the right edge, every later cell is fully
        // off-screen too (issue 1570). The after-loop flush below still draws
        // this cell — drawHeaderCell's cellWidth < 4 guard no-ops it
        // harmlessly if it turns out to be entirely off-screen.
        if (cellStartCanvasX - scrollLeft > canvasWidth + 1) break;
      }
      ms += dayMs;
    }
    // Flush last cell
    {
      const cellX = cellStartCanvasX - scrollLeft;
      const cellWidth = canvasWidth - cellX;
      const label = timescaleLabel(
        majorUnit,
        cellStartDate,
        cellWidth,
        fiscal,
        headerFontPx() / HEADER_FONT_BASE_PX,
      );
      drawHeaderCell(ctx, label, cellX, 0, cellWidth, HEADER_MAJOR_HEIGHT);
    }
  }

  // --- Minor row (bottom half) ---
  {
    const seed = findCellStart(firstVisibleMs, minorUnit, fiscal);
    let prevKey = seed.key;
    let cellStartCanvasX = (seed.ms - startMs) * scales.pxPerMs;
    let cellStartDate: Date = seed.date;

    let ms = seed.ms + dayMs;
    while (ms <= endMs + dayMs) {
      const date = new Date(ms);
      const key = getUnitKey(date, minorUnit, fiscal);

      if (key !== prevKey) {
        const canvasX = (ms - startMs) * scales.pxPerMs;
        const cellX = cellStartCanvasX - scrollLeft;
        const cellWidth = canvasX - scrollLeft - cellX;
        const label = timescaleLabel(
          minorUnit,
          cellStartDate,
          cellWidth,
          fiscal,
          headerFontPx() / HEADER_FONT_BASE_PX,
        );
        drawHeaderCell(ctx, label, cellX, HEADER_MAJOR_HEIGHT, cellWidth, HEADER_MINOR_HEIGHT);

        cellStartCanvasX = canvasX;
        cellStartDate = date;
        prevKey = key;

        // See the major-row loop above (issue 1570) — stop once the newly-opened
        // cell itself starts past the right edge.
        if (cellStartCanvasX - scrollLeft > canvasWidth + 1) break;
      }
      ms += dayMs;
    }
    // Flush last cell
    {
      const cellX = cellStartCanvasX - scrollLeft;
      const cellWidth = canvasWidth - cellX;
      const label = timescaleLabel(
        minorUnit,
        cellStartDate,
        cellWidth,
        fiscal,
        headerFontPx() / HEADER_FONT_BASE_PX,
      );
      drawHeaderCell(ctx, label, cellX, HEADER_MAJOR_HEIGHT, cellWidth, HEADER_MINOR_HEIGHT);
    }
  }
}

/** Horizontal breathing room between a rail cell's edge and its label. */
const CADENCE_LABEL_PAD_X = 4;

/**
 * Narrowest cell that gets a label at all, in logical px.
 *
 * Below this the only thing `truncateToWidth` can return is a bare `…`, which
 * names nothing and reads as a rendering fault rather than as a narrow window.
 * The cell's own left rule still marks the boundary, so nothing is lost but the
 * text — and at day zoom on a year-long plan the rail is a cadence *pattern*,
 * not a list of names.
 */
const CADENCE_LABEL_MIN_WIDTH = 24;

/**
 * Draw the sprint cadence rail directly under the date ruler (#3012, ADR-0803).
 *
 * ## What it is
 *
 * A single 16px row of named sprint windows across *time*, occupying
 * `HEADER_HEIGHT .. CHART_HEADER_HEIGHT`. It is a **label rail**: it names the
 * window, it does not redraw it. `drawSprintBands` still owns the wash, the
 * hatch and the row extent — the rail replaces only the name pill that used to
 * be anchored to a band's first row and vanished the moment you scrolled past
 * it.
 *
 * ## Why one row, never stacked
 *
 * Overlapping windows are split into segments by `computeCadenceSegments` rather
 * than drawn on top of each other, because the rail's height feeds
 * `CHART_HEADER_HEIGHT`, which five subsystems read to the pixel. A rail that
 * grew a second row when two sprints overlapped would move every row's origin
 * mid-scroll, and the disagreement between the outline's rows and the canvas's
 * has no visible symptom — taps just open the neighbouring task (web rule 315).
 * A fixed height is the property that makes this safe.
 *
 * ## Why no right rule
 *
 * Each cell draws a 1px rule at its LEFT edge only. The next cell's left rule is
 * the boundary; drawing both would double every internal edge into a 2px seam
 * that reads as a gap between adjacent sprints where there is none.
 *
 * The canvas is `aria-hidden`, so this adds no accessible content of its own —
 * the windows reach a screen reader through `ScheduleAriaOverlay`'s per-row band
 * description, which already carries each sprint's name and dates. Deliberately
 * NOT a focusable stop: the ruler above it has none, and one here would land
 * before every row in the tab order.
 */
export function drawCadenceRail(
  ctx: CanvasRenderingContext2D,
  segments: readonly CadenceSegment[],
  scales: GanttScaleData,
  scrollLeft: number,
  canvasWidth: number,
): void {
  if (!segments.length) return;

  const top = HEADER_HEIGHT;
  const bottom = HEADER_HEIGHT + CADENCE_RAIL_HEIGHT;

  ctx.save();

  // Opaque backing across the full width, for the same reason the date ruler
  // paints one: this band is retained while the chart scrolls under it.
  ctx.fillStyle = _palette.surface;
  ctx.fillRect(0, top, canvasWidth, CADENCE_RAIL_HEIGHT);

  ctx.font = cadenceRailFont();
  ctx.textBaseline = 'middle';

  for (const segment of segments) {
    const left = dateToLeft(segment.startDate, scales) - scrollLeft;
    // Inclusive finish closed at the end of the finish day — the same convention
    // every bar and every band uses, so a sprint's last day is inside its cell.
    const right = dateToRight(segment.finishDate, scales) - scrollLeft;
    if (right <= left) continue;
    if (right <= 0 || left >= canvasWidth) continue;

    const width = right - left;
    const clipLeft = Math.max(left, 0);
    const clipRight = Math.min(right, canvasWidth);

    drawCadenceSegmentCell(ctx, segment, clipLeft, clipRight, left, top, bottom, canvasWidth);

    if (width < CADENCE_LABEL_MIN_WIDTH) continue;
    drawCadenceSegmentLabel(ctx, segment, left, right, width, top, canvasWidth);
  }

  ctx.restore();
}

/** One cadence-rail cell's fill (active segment only) and its bottom/left rules. */
function drawCadenceSegmentCell(
  ctx: CanvasRenderingContext2D,
  segment: CadenceSegment,
  clipLeft: number,
  clipRight: number,
  left: number,
  top: number,
  bottom: number,
  canvasWidth: number,
): void {
  if (segment.active) {
    // The live sprint is the one thing on this rail a planner looks for
    // first, so it is the only cell that is filled rather than outlined.
    ctx.fillStyle = _palette.sprintBandEdge;
    ctx.fillRect(clipLeft, top, clipRight - clipLeft, CADENCE_RAIL_HEIGHT);
  }

  // Bottom rule: 2px for the active window, a hairline for the rest. Drawn
  // per-cell rather than as one rule across the rail, so a stretch of axis
  // that no sprint covers stays visibly uncovered.
  ctx.strokeStyle = _palette.sprintBandEdge;
  ctx.lineWidth = segment.active ? 2 : 1;
  ctx.beginPath();
  const ruleY = segment.active ? bottom - 1 : bottom - 0.5;
  ctx.moveTo(clipLeft, ruleY);
  ctx.lineTo(clipRight, ruleY);
  ctx.stroke();

  // Left rule — the window's start date. Only when the real edge is on
  // screen: a clamped edge is the viewport, not a boundary, and ruling it
  // would invent a sprint start wherever the user happens to have scrolled.
  if (left >= 0 && left <= canvasWidth) {
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left + 0.5, top);
    ctx.lineTo(left + 0.5, bottom);
    ctx.stroke();
  }
}

/**
 * One cadence-rail cell's centered, edge-clamped label.
 *
 * Centered in the window, then slid back inside the viewport if the window
 * runs off either edge — the truncation is measured against the window's
 * FULL width, so panning through a long sprint moves the name without
 * rewriting it. Without this a sprint wider than the viewport would be
 * anonymous for most of its own extent, which is one of the three failures
 * that made the row-anchored pill insufficient.
 */
function drawCadenceSegmentLabel(
  ctx: CanvasRenderingContext2D,
  segment: CadenceSegment,
  left: number,
  right: number,
  width: number,
  top: number,
  canvasWidth: number,
): void {
  const label = truncateToWidth(ctx, segment.label, width - CADENCE_LABEL_PAD_X * 2);
  const textWidth = measureTextWidth(ctx, label);
  let x = left + (width - textWidth) / 2;
  const lo = Math.max(left + CADENCE_LABEL_PAD_X, CADENCE_LABEL_PAD_X);
  const hi = Math.min(
    right - CADENCE_LABEL_PAD_X - textWidth,
    canvasWidth - CADENCE_LABEL_PAD_X - textWidth,
  );
  if (hi >= lo) x = Math.min(Math.max(x, lo), hi);

  // Paired with whatever the cell actually painted: `chipTextOnHighlight` is
  // the guaranteed partner of the filled active cell (`Highlight` under
  // forced-colors, whose partner is `HighlightText` and NOT `Canvas`), and
  // `textSecondary` is the ink for an outlined cell sitting on the surface.
  ctx.fillStyle = segment.active ? _palette.chipTextOnHighlight : _palette.textSecondary;
  ctx.fillText(label, x, top + CADENCE_RAIL_HEIGHT / 2);
}

/**
 * Draw the opaque backing of the timescale marker lane (#4068) — the 18px strip
 * under the ruler and cadence rail that the Today / P80 / Target chips sit in.
 * The chips themselves are an HTML overlay (`TimescaleMarkerLane`), so this only
 * paints the band they sit on and its bottom rule. A no-op while the lane is off,
 * which keeps the header byte-identical for surfaces that do not install it.
 */
export function drawMarkerLane(ctx: CanvasRenderingContext2D, canvasWidth: number): void {
  if (!getMarkerLane()) return;
  const top = markerLaneTop();
  ctx.save();
  ctx.fillStyle = _palette.surface;
  ctx.fillRect(0, top, canvasWidth, MARKER_LANE_HEIGHT);
  ctx.strokeStyle = _palette.gridLine;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, top + MARKER_LANE_HEIGHT - 0.5);
  ctx.lineTo(canvasWidth, top + MARKER_LANE_HEIGHT - 0.5);
  ctx.stroke();
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Draw: task bars layer
// ---------------------------------------------------------------------------

/** Choose bar fill color based on task state. */
function barFillColor(task: Task): string {
  // The fill carries task STATE; the critical path is carried by a red border
  // frame in drawTaskBar, not by the fill (#1699, ADR-0280). Colouring the fill
  // red for critical lost a completed critical task's criticality to a
  // completion-wins-precedence race (isComplete is checked first, so a done
  // critical bar rendered solid green and the critical path vanished on a
  // mostly-complete schedule). Keeping state in the fill and risk on the border
  // means a completed critical task reads as a green bar in a red frame.
  //
  // Program schedule view (ADR-0182): redacted external tasks reuse the muted
  // secondary text color so they read as "not yours"; their criticality is shown
  // by a red outline in drawTaskBar, never a red fill.
  if (task.isExternal) return _palette.textSecondary;
  if (task.isSummary) return _palette.barSummary;
  if (task.isComplete || task.progress >= 100) return _palette.barComplete;
  return _palette.barNormal;
}

/**
 * Single-letter delivery-mode prefix for the bar chip (#2727 pt.7). Waterfall
 * (the default/baseline mode) gets no letter — same "omission is the
 * baseline signal" convention as the gutter/texture in
 * {@link drawDeliveryModeMark}.
 */
function deliveryModeChipLetter(mode: DeliveryMode | undefined): string {
  if (mode === 'scrum') return 'S';
  if (mode === 'kanban') return 'K';
  if (mode === 'milestone') return 'M';
  return '';
}

/**
 * Draw a % completion chip inside a task bar (canvas-bars layer).
 *
 * Chip is left-anchored, clipped to bar bounds, and omitted when the bar is
 * narrower than 32px or when the task has 0% progress and is NOT_STARTED
 * (no useful signal to show) — unless a non-waterfall delivery mode still has
 * a letter to show (#2727 pt.7), in which case a mode-only chip appears so a
 * not-yet-started sprint/kanban task doesn't lose its only wide-bar signal.
 * The chip uses a translucent overlay so the bar fill color reads through
 * slightly.
 */
function drawTaskBarChip(
  ctx: CanvasRenderingContext2D,
  task: Task,
  barLeft: number,
  barTop: number,
  barWidth: number,
): void {
  const modeLetter = deliveryModeChipLetter(task.deliveryMode);
  const showPercent = !(task.progress === 0 && task.status === 'NOT_STARTED');
  const label = modeLetter
    ? showPercent
      ? `${modeLetter} ${Math.round(task.progress)}%`
      : modeLetter
    : `${Math.round(task.progress)}%`;
  const chipPadX = 4;
  const chipH = CHIP_H;

  ctx.save();
  ctx.font = barChipFont();
  const textW = measureTextWidth(ctx, label);
  const chipW = Math.max(28, textW + chipPadX * 2);
  const chipX = barLeft + 4;
  const chipY = barTop + (BAR_HEIGHT - chipH) / 2;

  // Clip chip rendering to bar bounds so it never overflows
  ctx.beginPath();
  ctx.rect(barLeft, barTop, barWidth, BAR_HEIGHT);
  ctx.clip();

  // Translucent pill behind the % text. Mode-aware via the palette so it flips
  // with the chip text (dark pill/light surface, light pill/dark surface) and
  // never renders a fixed black wash behind ink text in dark mode (issue 1638).
  //
  // Every bar drawn through this path now carries a STATE fill — blue in-progress
  // or green complete, never the old red critical fill (#1699, ADR-0280) — so the
  // surface treatment (dark pill + white text) is the correct pairing for all of
  // them. The critical path is a red border, which the chip never overlaps.
  ctx.fillStyle = _palette.chipPillOnSurface;
  ctx.beginPath();
  ctx.roundRect(chipX, chipY, chipW, chipH, 3);
  ctx.fill();

  ctx.fillStyle = _palette.chipTextOnSurface;
  ctx.textBaseline = 'middle';
  ctx.fillText(label, chipX + chipPadX, chipY + chipH / 2);

  ctx.restore();
}

/**
 * Draw a normal (non-summary, non-milestone) task bar on canvas-bars.
 *
 * Renders the bar fill, selection ring, progress overlay, % chip, and
 * assignee initials — everything that lives INSIDE the bar. The task name
 * is drawn separately by {@link drawTaskBarLabel} so the engine can layer
 * bars → arrows → labels. With the label baked in here, dependency arrows
 * (drawn afterward in `_paintAllBars`) crossed through the label text and
 * looked like a strikethrough — the arrow's horizontal exit segment runs
 * at row-center y, exactly where the label sits.
 *
 * Pass `skipLabel: false` when calling this in isolation (single-row
 * repaint, where no arrows are drawn anyway). The full-canvas paint pass
 * passes `skipLabel: true`, draws all arrows, then loops again to draw
 * labels on top via {@link drawTaskBarLabel}.
 *
 * @param viewportWidth - Logical-px viewport width, used to detect flush-right
 *   bars and fall back to rendering the name to the left of the bar start.
 * @param skipLabel - When true, the task name is NOT drawn. The caller is
 *   responsible for invoking {@link drawTaskBarLabel} after dependency
 *   arrows so labels render on top of crossing arrow lines.
 */
// External-link worst-status dot (issue 767, ADR-0155). Sits in the label gutter just
// right of the bar, Day/Week zoom only; the label start shifts right by the gutter
// when present so the two never collide.
const LINK_DOT_GAP = 3;
const LINK_DOT_DIAMETER = 8;
const LINK_DOT_RADIUS = LINK_DOT_DIAMETER / 2;
// Horizontal offset for the label start when a dot is drawn: gap + dot + gap.
const LINK_DOT_LABEL_OFFSET = LINK_DOT_GAP + LINK_DOT_DIAMETER + LINK_DOT_GAP;

/** True when this bar should carry an external-link status dot (Day/Week, has live links). */
function hasLinkStatusDot(task: Task, scales: GanttScaleData): boolean {
  return (
    (scales.zoomLevel === 'day' || scales.zoomLevel === 'week') &&
    !task.isSummary &&
    !task.isMilestone &&
    !!task.externalLinkSummary &&
    task.externalLinkSummary.count > 0
  );
}

const LINK_DOT_FILL: Record<ExternalLinkStatus, keyof ColorPalette> = {
  // Looked up off the active palette at draw time so light/dark stays correct.
  // closed/merged/unknown share the bar stops (same hue as the DOM badge tokens
  // semantic-critical / brand-primary / neutral-text-secondary); only draft and
  // open need their own at-risk-orange / on-track-green, absent from the bar palette.
  closed: 'barCritical',
  draft: 'linkDraft',
  open: 'linkOpen',
  merged: 'barComplete',
  unknown: 'textSecondary',
};

/**
 * Draw the worst-link-status dot at the bar's right edge (issue 767). `unknown` (or a
 * missing status with a positive count) renders as a hollow neutral ring so it
 * reads differently from "no links" (no dot at all). aria-hidden by nature
 * (canvas); the accessible text lives on the task-list row.
 */
function drawLinkStatusDot(
  ctx: CanvasRenderingContext2D,
  task: Task,
  barRight: number,
  barTop: number,
): void {
  const summary = task.externalLinkSummary;
  if (!summary || summary.count <= 0) return;
  const status: ExternalLinkStatus = summary.worstStatus ?? 'unknown';
  const cx = barRight + LINK_DOT_GAP + LINK_DOT_RADIUS;
  const cy = barTop + BAR_HEIGHT / 2;
  const color = _palette[LINK_DOT_FILL[status]];
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, LINK_DOT_RADIUS, 0, Math.PI * 2);
  if (status === 'unknown') {
    // Hollow ring — distinguishes "links present, no status" from "no links".
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = color;
    ctx.stroke();
  } else {
    ctx.fillStyle = color;
    ctx.fill();
  }
  ctx.restore();
}

function shouldDrawTaskBarChip(task: Task, barWidth: number): boolean {
  // % chip inside bar — omit when the Chart menu hides progress pills (#2097),
  // for very narrow bars, and for 0% NOT_STARTED tasks (no useful signal) —
  // unless a non-waterfall delivery mode (#2727 pt.7) still has a letter to
  // show, since gutter/texture degrade below 32px but the chip doesn't exist
  // at all below it, so a not-yet-started sprint/kanban task would otherwise
  // lose every wide-bar signal at once.
  if (!_chartOptions.showProgressPills || barWidth < 32) return false;
  const hasChipModeLetter = deliveryModeChipLetter(task.deliveryMode) !== '';
  const isUnstartedZero = task.progress === 0 && task.status === 'NOT_STARTED';
  return !isUnstartedZero || hasChipModeLetter;
}

export function drawTaskBar(
  ctx: CanvasRenderingContext2D,
  task: Task,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  isSelected: boolean,
  viewportWidth: number,
  skipLabel = false,
): void {
  // Defense-in-depth: _paintTaskAt already guards, but protect against direct callers too
  if (!task.start || !task.finish) return;
  // Issue #332: do not render a bar when the PM has not committed dates.
  // CPM auto-fills early_start/early_finish for every dated task (so task.start
  // is non-null even for backlog ideas), and these tasks belong in the
  // Unscheduled gutter instead of on the timeline. Sprint membership counts
  // as a commitment.
  if (!task.plannedStart && !task.sprintId) return;
  const barLeft = dateToLeft(task.start, scales) - scrollLeft;
  // finish is inclusive — paint through the end of the finish day (#950).
  const barRight = dateToRight(task.finish, scales) - scrollLeft;
  const barWidth = Math.max(2, barRight - barLeft);
  const barTop = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET;

  const fill = barFillColor(task);

  // Bar fill + selection ring + progress overlay + chip + initials — all clipped work
  ctx.save();
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(barLeft, barTop, barWidth, BAR_HEIGHT, 3);
  ctx.fill();

  // Delivery-mode gutter + texture (#2727 pt.7). Skipped for external-redacted
  // bars — that diagonal hatch is already reserved to mean "not yours"; a
  // second, differently-meaning pattern on top would be confusing. Summary
  // tasks are dispatched to drawSummaryBar() instead of this function in the
  // real paint path (GanttEngineImpl); the guard here is defensive for
  // direct callers, matching the existing `criticalFrame` guard below.
  if (!task.isExternal && !task.isSummary) {
    drawDeliveryModeMark(ctx, resolveBarMode(task), barLeft, barTop, barWidth);
  }

  // Redacted external task (ADR-0120 D5 / ADR-0182): a task in a member project
  // the viewer can't access. Diagonal hatch over the muted fill so it reads as
  // "not yours"; criticality shows as a red OUTLINE (never red fill) so the
  // program-true critical path stays visible without implying the detail is
  // readable. The chip/initials below are naturally skipped (progress 0,
  // NOT_STARTED, no assignees).
  if (task.isExternal) {
    drawExternalRedaction(ctx, barLeft, barTop, barWidth, task.isCritical);
  }

  drawProgressOverlay(ctx, task.progress, barLeft, barTop, barWidth);

  const criticalFrame = !task.isExternal && !task.isSummary && task.isCritical;

  if (isSelected) {
    drawSelectionRing(ctx, barLeft, barTop, barWidth, criticalFrame);
  }

  // Critical path — a red risk FRAME on the border, not a red fill (#1699,
  // ADR-0280). The fill keeps task state (blue in-progress / green complete), so a
  // COMPLETED critical task stays visibly critical — a green bar in a red frame —
  // instead of losing its criticality to the completion-wins-precedence race in
  // barFillColor. External bars carry their own red outline above; summary bars
  // keep their neutral treatment. Drawn LAST so the higher-priority risk signal is
  // never occluded by the selection ring on bars too narrow to nest it. The 2px
  // frame clears WCAG 1.4.11 (>=3:1) against the surface. The frame is DASHED
  // (CRITICAL_FRAME_DASH) so it differs from the solid selection ring by pattern,
  // not only by hue (WCAG 1.4.1, #4397): frame presence already separates a
  // critical bar from an unframed one, but a selected non-critical bar also wears
  // a frame. The task-list red dot is a second COLOR cue in another pane and does
  // not satisfy 1.4.1 for the bar itself.
  const atRest = _chartOptions.criticalAtRest;
  // The drawer's predicate, so a framed bar and the drawer's "Why critical?"
  // agree on every row: float 0 or less is critical, never near-critical, and no frame
  // is drawn until the project's threshold has loaded.
  const nearCriticalFrame =
    atRest != null &&
    !criticalFrame &&
    !task.isExternal &&
    !task.isSummary &&
    isNearCriticalByFloat(task, atRest.nearCriticalDays);
  if (nearCriticalFrame) {
    ctx.strokeStyle = _palette.barNearCritical;
    ctx.lineWidth = 2;
    ctx.setLineDash(CRITICAL_FRAME_DASH);
    ctx.beginPath();
    ctx.roundRect(barLeft + 1, barTop + 1, barWidth - 2, BAR_HEIGHT - 2, 2);
    ctx.stroke();
    ctx.setLineDash([]);
    // The legend's ◆ for near-critical: a second, non-hue cue on the bar itself so
    // the state does not ride on the dash pattern alone (WCAG 1.4.1, #5106). Drawn
    // only where the bar is wide enough to hold it without covering the fill.
    if (barWidth >= NEAR_CRITICAL_GLYPH_MIN_BAR) {
      ctx.font = barInitialsFont();
      ctx.fillStyle = _palette.barNearCritical;
      ctx.textBaseline = 'middle';
      ctx.fillText('\u25C6', barLeft + 5, barTop + BAR_HEIGHT / 2);
      ctx.font = canvasFont(); // restore engine default (rule 71)
    }
  }
  if (criticalFrame) {
    strokeCriticalFrame(ctx, barLeft, barTop, barWidth);
  }

  if (shouldDrawTaskBarChip(task, barWidth)) {
    drawTaskBarChip(ctx, task, barLeft, barTop, barWidth);
  }

  // Assignee mark — right-aligned inside bar, only when bar is wide enough (>= 48px)
  if (barWidth >= 48 && task.assignees.length > 0) {
    const { name, kind } = task.assignees[0];
    if (kind && kind !== 'person') drawNonHumanMark(ctx, kind, barLeft + barWidth, barTop);
    else drawAssigneeInitials(ctx, name, barLeft, barTop, barWidth);
  }

  ctx.restore();

  // External-link worst-status dot in the label gutter (issue 767, ADR-0155). Drawn
  // after the bar (outside its body, so it never overlays the critical-path fill)
  // and before the label (which shifts right to make room — see drawTaskBarLabel).
  if (hasLinkStatusDot(task, scales)) {
    drawLinkStatusDot(ctx, task, barRight, barTop);
  }

  if (!skipLabel) {
    drawTaskBarLabel(ctx, task, rowIndex, scales, scrollLeft, viewportWidth);
  }
}

/**
 * Delivery-mode gutter + texture (#2727 pt.7, WCAG 1.4.1): a redundant,
 * non-color cue for which methodology governs a task, so a mixed-methodology
 * schedule reads correctly for colorblind users and under forced-colors —
 * see the `deliveryScrum`/`deliveryKanban`/`deliveryTexture` palette comment.
 * Waterfall (or no mode) draws nothing; 'milestone' delivery mode landing on
 * an actual bar (rather than a diamond, isMilestone shape) is a rare edge
 * case and gets a cross-hatch, reusing the milestone hue for the gutter.
 *
 * Drawn as part of the base-fill step in `drawTaskBar` — before the progress
 * overlay / selection ring / critical frame — so none of their existing
 * z-order priority changes, and it inherits the same globalAlpha dimming
 * scope for free (focus mode / label-filter dim). Uses the same
 * clip-then-stroke-lines technique as `drawExternalRedaction` rather than
 * `CanvasPattern`/`OffscreenCanvas`: this is not a hot path (the renderer
 * only repaints on scroll/data/selection change, not every frame), so no new
 * caching layer is needed.
 */
/**
 * Canvas hue per contributing mode. `waterfall` is absent on purpose — see
 * {@link drawModeGutter}.
 */
const PART_GUTTER_COLOR: Record<Exclude<SingleModeKind, 'waterfall'>, keyof ColorPalette> = {
  scrum: 'deliveryScrum',
  kanban: 'deliveryKanban',
};

/**
 * The left-edge gutter, split into one band per contributing mode — the canvas
 * counterpart of the outline's `gutterBackground()` (#2737), so a `scrum +
 * kanban` phase and a `waterfall + scrum` phase read as different branches on both
 * surfaces instead of both saying "mixed, somehow".
 *
 * Bands are separated by a 1px gap, and that gap is the part that carries the
 * signal rather than decorating it: under forced-colors every delivery hue
 * collapses to `CanvasText` (see COLOR_FORCED), so N bands in N colors is N
 * bands in ONE color and the split would convey nothing. Separated bands stay
 * countable in any palette, which is what keeps `mixed` off the color channel.
 */
function drawModeGutter(
  ctx: CanvasRenderingContext2D,
  parts: readonly SingleModeKind[],
  barLeft: number,
  barTop: number,
  barHeight: number,
): void {
  const gap = parts.length > 1 ? 1 : 0;
  const band = (barHeight - gap * (parts.length - 1)) / parts.length;
  parts.forEach((part, i) => {
    // `waterfall` occupies its slot and paints nothing — the bar fill shows through.
    // That is the same "the baseline is silent" convention the chip and the
    // gutter already use, and it beats every candidate color: the band has to
    // read on a summary bar, a normal bar and a complete bar, and the one hue
    // that matches the outline's neutral IS `barSummary`, so a waterfall band on a
    // phase would have been the bar's own fill painted onto itself. A gap needs
    // no contrast to work, and it survives forced-colors, where every delivery
    // hue collapses to CanvasText.
    if (part === 'waterfall') return;
    ctx.fillStyle = _palette[PART_GUTTER_COLOR[part]];
    ctx.fillRect(barLeft, barTop + i * (band + gap), 3, band);
  });
}

function drawDeliveryModeMark(
  ctx: CanvasRenderingContext2D,
  mode: RowMode | 'milestone',
  barLeft: number,
  barTop: number,
  barWidth: number,
  barHeight: number = BAR_HEIGHT,
  gutterOnly = false,
): void {
  if (mode !== 'milestone' && mode.kind === 'waterfall') return;

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(barLeft, barTop, barWidth, barHeight, 3);
  ctx.clip();

  // Gutter: left-edge accent, 3px wide — visible even on a bar clamped to the
  // 2px minimum width.
  if (mode === 'milestone') {
    ctx.fillStyle = _palette.milestone;
    ctx.fillRect(barLeft, barTop, 3, barHeight);
    if (!gutterOnly) {
      // 'milestone' delivery mode landing on an actual bar rather than a
      // diamond — cross-hatch, the most visually distinct pattern, reserved
      // for this rare edge case.
      drawMilestoneModeHatch(ctx, barLeft, barTop, barWidth, barHeight);
    }
    ctx.restore();
    return;
  }
  drawModeGutter(ctx, mode.parts, barLeft, barTop, barHeight);

  // A summary bar is 6px tall and carries no chip and no label — a body texture
  // at that height is a smear, not a pattern. The gutter is the whole mark
  // there, which is why it had to become countable rather than merely colored.
  if (gutterOnly) {
    ctx.restore();
    return;
  }

  // `mixed` draws NO body texture, deliberately (`waterfall` never reaches here —
  // it returned at the top). The three textures name three single modes;
  // overlaying two of them produces a fourth pattern that means neither, and
  // picking one of them would state something false about half the subtree. The
  // split gutter says "more than one", the outline chip says which, and
  // `rowModeSpeech` says both to a screen reader.
  if (mode.kind !== 'scrum' && mode.kind !== 'kanban') {
    ctx.restore();
    return;
  }
  // Texture: low-alpha pattern across the bar body, independent of the
  // gutter hue — a wider 6px pitch than drawExternalRedaction's 5px hatch so
  // the two patterns read as visually distinct from each other.
  drawModeBodyTexture(ctx, mode.kind, barLeft, barTop, barWidth, barHeight);
  ctx.restore();
}

/** The cross-hatch marking 'milestone' delivery mode landing on an actual bar. */
function drawMilestoneModeHatch(
  ctx: CanvasRenderingContext2D,
  barLeft: number,
  barTop: number,
  barWidth: number,
  barHeight: number,
): void {
  ctx.strokeStyle = _palette.deliveryTexture;
  ctx.lineWidth = 1;
  for (let hx = barLeft - barHeight; hx < barLeft + barWidth; hx += 6) {
    ctx.beginPath();
    ctx.moveTo(hx, barTop + barHeight);
    ctx.lineTo(hx + barHeight, barTop);
    ctx.stroke();
  }
  for (let hx = barLeft; hx < barLeft + barWidth + barHeight; hx += 6) {
    ctx.beginPath();
    ctx.moveTo(hx, barTop);
    ctx.lineTo(hx - barHeight, barTop + barHeight);
    ctx.stroke();
  }
}

/** The bar-body texture for a single-mode (scrum/kanban) bar's delivery mark. */
function drawModeBodyTexture(
  ctx: CanvasRenderingContext2D,
  textureMode: 'scrum' | 'kanban',
  barLeft: number,
  barTop: number,
  barWidth: number,
  barHeight: number,
): void {
  ctx.strokeStyle = _palette.deliveryTexture;
  ctx.lineWidth = 1;
  if (textureMode === 'scrum') {
    for (let hx = barLeft - barHeight; hx < barLeft + barWidth; hx += 6) {
      ctx.beginPath();
      ctx.moveTo(hx, barTop + barHeight);
      ctx.lineTo(hx + barHeight, barTop);
      ctx.stroke();
    }
    return;
  }
  ctx.fillStyle = _palette.deliveryTexture;
  for (let dx = barLeft + 3; dx < barLeft + barWidth; dx += 6) {
    for (let dy = barTop + 3; dy < barTop + barHeight; dy += 6) {
      ctx.beginPath();
      ctx.arc(dx, dy, 1, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

/** Dash pattern of the critical-path frame (bar frame and external outline alike);
 *  the selection ring stays solid so the two differ by pattern, not only hue. */
const CRITICAL_FRAME_DASH: number[] = [6, 3];

/** Diagonal hatch marking a redacted external task (ADR-0120 D5 / ADR-0182) — a
 *  task in a member project the viewer can't access, so it reads as "not yours".
 *  Criticality shows as a red OUTLINE (never a red fill), keeping the
 *  program-true critical path visible without implying the detail is readable. */
function drawExternalRedaction(
  ctx: CanvasRenderingContext2D,
  barLeft: number,
  barTop: number,
  barWidth: number,
  isCritical: boolean,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(barLeft, barTop, barWidth, BAR_HEIGHT, 3);
  ctx.clip();
  // A fixed translucent ink reads on the muted gray bar in both light and dark.
  ctx.strokeStyle = 'rgba(0,0,0,0.28)';
  ctx.lineWidth = 1;
  for (let hx = barLeft - BAR_HEIGHT; hx < barLeft + barWidth; hx += 5) {
    ctx.beginPath();
    ctx.moveTo(hx, barTop + BAR_HEIGHT);
    ctx.lineTo(hx + BAR_HEIGHT, barTop);
    ctx.stroke();
  }
  ctx.restore();
  if (isCritical) {
    ctx.strokeStyle = _palette.barCritical;
    ctx.lineWidth = 1.5;
    // Dashed like the in-bar critical frame; reset so it cannot leak into the
    // solid selection ring drawn next.
    ctx.setLineDash(CRITICAL_FRAME_DASH);
    ctx.beginPath();
    ctx.roundRect(barLeft + 0.75, barTop + 0.75, barWidth - 1.5, BAR_HEIGHT - 1.5, 3);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

/** Darker tint at 30% opacity over the unprogressed right portion. Drawn BEFORE
 *  the borders so the risk frame and selection ring paint crisply on top of the
 *  tint instead of being dimmed by it. */
function drawProgressOverlay(
  ctx: CanvasRenderingContext2D,
  progress: number,
  barLeft: number,
  barTop: number,
  barWidth: number,
): void {
  if (progress <= 0 || progress >= 100) return;
  const progressWidth = barWidth * (progress / 100);
  ctx.globalAlpha = 0.3;
  ctx.fillStyle = '#000000';
  ctx.beginPath();
  ctx.roundRect(
    barLeft + progressWidth,
    barTop,
    barWidth - progressWidth,
    BAR_HEIGHT,
    [0, 3, 3, 0],
  );
  ctx.fill();
  ctx.globalAlpha = 1;
}

/** Navy inset selection ring. When a red critical frame will also be drawn the
 *  ring NESTS one step further in (thinner) so both channels stay legible — the
 *  ADR-0103 D4 distinguishability set reads complete=sage fill, critical=red
 *  frame, selected=navy ring, today=sage line, each on its own visual axis.
 *
 *  Nesting needs room: below MIN_NEST_WIDTH the two concentric rings would
 *  collide, so the ring falls back to the standard inset and the critical frame
 *  (drawn after it) paints on top — risk outranks selection, so a narrow selected
 *  critical bar keeps its red frame rather than losing it to the ring. */
function drawSelectionRing(
  ctx: CanvasRenderingContext2D,
  barLeft: number,
  barTop: number,
  barWidth: number,
  criticalFrame: boolean,
): void {
  const nest = criticalFrame && barWidth >= MIN_NEST_WIDTH;
  const inset = nest ? 3 : 1;
  ctx.strokeStyle = _palette.selectionRing;
  ctx.lineWidth = nest ? 1.5 : 2;
  // Shell v2 at rest makes the critical frame SOLID (#4796), so the ring takes
  // a dotted pattern of its own: selected-vs-critical must still differ by a
  // non-hue property (WCAG 1.4.1, the #4397 invariant).
  const atRest = _chartOptions.criticalAtRest != null;
  if (atRest) ctx.setLineDash(SELECTION_RING_AT_REST_DASH);
  ctx.beginPath();
  ctx.roundRect(
    barLeft + inset,
    barTop + inset,
    barWidth - inset * 2,
    BAR_HEIGHT - inset * 2,
    nest ? 1.5 : 2,
  );
  ctx.stroke();
  if (atRest) ctx.setLineDash([]);
}

const SELECTION_RING_AT_REST_DASH: number[] = [2, 2];

/** Narrowest bar that carries the near-critical ◆ glyph (#5106). */
const NEAR_CRITICAL_GLYPH_MIN_BAR = 24;

/** Side of the square non-human mark drawn inside a bar. */
const NON_HUMAN_MARK_PX = 12;

/**
 * A square outline holding a glyph for the kind, where a person's initials would sit
 * (rule 471). The same shape language as `NonHumanTile`, reduced to what reads at 12px.
 */
function drawNonHumanMark(
  ctx: CanvasRenderingContext2D,
  kind: Exclude<ResourceKind, 'person'>,
  barRight: number,
  barTop: number,
): void {
  const x = barRight - 4 - NON_HUMAN_MARK_PX;
  const y = barTop + (BAR_HEIGHT - NON_HUMAN_MARK_PX) / 2;
  const mid = x + NON_HUMAN_MARK_PX / 2;
  ctx.strokeStyle = _palette.chipTextOnSurface;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.rect(x + 0.5, y + 0.5, NON_HUMAN_MARK_PX - 1, NON_HUMAN_MARK_PX - 1);
  if (kind === 'ai_agent') {
    // Two eyes.
    ctx.moveTo(x + 4, y + 4);
    ctx.lineTo(x + 4, y + 8);
    ctx.moveTo(x + 8, y + 4);
    ctx.lineTo(x + 8, y + 8);
  } else if (kind === 'machine') {
    // The die inside the chip.
    ctx.rect(x + 3.5, y + 3.5, 5, 5);
  } else {
    // A hard hat: brim and dome.
    ctx.moveTo(x + 2.5, y + 8.5);
    ctx.lineTo(x + 9.5, y + 8.5);
    ctx.moveTo(x + 9, y + 8);
    ctx.arc(mid, y + 8, 3, 0, Math.PI, true);
  }
  ctx.stroke();
}

/** Assignee initials, right-aligned inside the bar. */
function drawAssigneeInitials(
  ctx: CanvasRenderingContext2D,
  name: string,
  barLeft: number,
  barTop: number,
  barWidth: number,
): void {
  ctx.beginPath();
  ctx.rect(barLeft, barTop, barWidth, BAR_HEIGHT);
  ctx.clip();
  const initials = getInitials(name);
  // Capped to the bar interior so text-only zoom never clips it (#2288); rule 71 reset below.
  ctx.font = barInitialsFont();
  ctx.fillStyle = _palette.chipTextOnSurface;
  ctx.textBaseline = 'middle';
  const textWidth = measureTextWidth(ctx, initials);
  ctx.fillText(initials, barLeft + barWidth - 4 - textWidth, barTop + BAR_HEIGHT / 2);
  ctx.font = canvasFont(); // Reset to engine default (rule 71)
}

function strokeCriticalFrame(
  ctx: CanvasRenderingContext2D,
  barLeft: number,
  barTop: number,
  barWidth: number,
): void {
  ctx.strokeStyle = _palette.barCritical;
  ctx.lineWidth = 2;
  // v2 at rest: solid, because dashed now means near-critical (#4796).
  ctx.setLineDash(_chartOptions.criticalAtRest != null ? [] : CRITICAL_FRAME_DASH);
  ctx.beginPath();
  ctx.roundRect(barLeft + 1, barTop + 1, barWidth - 2, BAR_HEIGHT - 2, 2);
  ctx.stroke();
  ctx.setLineDash([]);
}

/**
 * Re-stroke a filter-dimmed bar's critical frame at the ambient opacity. A filter
 * de-emphasizes a task; it must not fade the critical path out of the plan.
 */
export function drawCriticalFrame(
  ctx: CanvasRenderingContext2D,
  task: Task,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
): void {
  if (!task.isCritical || task.isSummary || task.isMilestone || task.isExternal) return;
  if (!task.plannedStart && !task.sprintId) return;
  const barLeft = dateToLeft(task.start, scales) - scrollLeft;
  const barWidth = Math.max(2, dateToRight(task.finish, scales) - scrollLeft - barLeft);
  const barTop = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET;
  strokeCriticalFrame(ctx, barLeft, barTop, barWidth);
}

/**
 * Draw the leading accent marking a row the label filter matched (#2384).
 *
 * Painted at the row's left edge in the *viewport*, not at the bar's left edge:
 * a matching bar can be scrolled far off-screen horizontally, and a match
 * indicator that scrolls away is useless for scanning which rows matched. It is
 * a second, non-color-dependent cue alongside the surrounding rows' dimming
 * (rule 6 / WCAG 1.4.1) — dimming alone would encode the state in contrast only.
 */
export function drawFilterMatchMarker(ctx: CanvasRenderingContext2D, rowIndex: number): void {
  const top = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET;
  ctx.save();
  // Full opacity regardless of any ambient alpha: the marker is the signal that
  // survives when everything around it is de-emphasized.
  ctx.globalAlpha = 1;
  ctx.fillStyle = _palette.filterMarker;
  ctx.fillRect(0, top, FILTER_MARKER_WIDTH, BAR_HEIGHT);
  ctx.restore();
}

/**
 * Draw the task name OUTSIDE the bar (rule 72 / #212), capped to the room it
 * has (#2960).
 *
 * Primary: 4px right of bar end. When a bar runs long enough that the label
 * would overflow, it **flips** to 4px left of the bar start, right-aligned. Both
 * placements **cap** with an ellipsis rather than clipping, because the Timeline
 * bar track no longer owns the full window width — it starts to the right of the
 * outline — so a hard clip cuts glyphs mid-stroke on exactly the crowded charts
 * the label was written for. A capped label says which task it names; half a
 * letter says nothing.
 *
 * Extracted from {@link drawTaskBar} so the engine can layer
 * bars → arrows → labels. The horizontal exit segment of dependency arrows
 * runs at row-center y, which is exactly where the label sits — drawing
 * arrows on top of labels produced a strikethrough artifact. Always invoke
 * this AFTER `drawDependencyArrows` for the same row.
 */
export function drawTaskBarLabel(
  ctx: CanvasRenderingContext2D,
  task: Task,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  viewportWidth: number,
  /** Width already taken at the end of the bar by the slip label. */
  lead = 0,
): void {
  if (!task.start || !task.finish) return;
  if (!task.plannedStart && !task.sprintId) return;
  // The Chart menu (#2097) can hide on-bar names entirely — the default on both
  // surfaces since #2960, where the outline carries every name. Only the `next`
  // placement paints here.
  if (_chartOptions.taskNamePlacement !== 'next') return;
  const barLeft = dateToLeft(task.start, scales) - scrollLeft;
  // finish is inclusive — the label hugs the true (exclusive) bar edge (#950).
  const barRight = dateToRight(task.finish, scales) - scrollLeft;
  const barTop = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET;

  ctx.save();
  ctx.font = canvasFont();
  ctx.fillStyle = _palette.textSecondary;
  ctx.textBaseline = 'middle';
  const nameY = barTop + BAR_HEIGHT / 2;
  const nameWidth = measureTextWidth(ctx, task.name);
  // Shift the label right past the external-link dot when one is drawn (issue 767).
  const rightOfBar = barRight + (hasLinkStatusDot(task, scales) ? LINK_DOT_LABEL_OFFSET : 4) + lead;
  const nameRight = rightOfBar + nameWidth;

  // Paint a measured run unless it would overdraw higher-priority geometry (#2434).
  const paintRun = (text: string, x: number): void => {
    const rect: LabelRect = {
      left: x,
      right: x + measureTextWidth(ctx, text),
      top: nameY - LABEL_RUN_HALF_HEIGHT,
      bottom: nameY + LABEL_RUN_HALF_HEIGHT,
    };
    if (!labelFits(rect, rowIndex)) return;
    _drawnLabels.set(rowIndex, rect);
    strokeLabelHalo(ctx, text, x, nameY);
    ctx.fillText(text, x, nameY);
  };

  if (nameRight <= viewportWidth - 8) {
    // Fits to the right of the bar end — the common case, drawn in full.
    paintRun(task.name, rightOfBar);
  } else {
    // The bar runs long. Prefer flipping to its left, where a label reads
    // against the empty field ahead of the bar rather than off the edge.
    //
    // "Has room" is not `> 0`: `truncateToWidth` degrades to a lone `…` when not
    // one character fits, and three pixels of field satisfy `> 0`. A bare
    // ellipsis names no task and reads as a rendering fault, so the floor is the
    // ellipsis plus a glyph — below it the label is omitted, which is what the
    // absent-vs-broken distinction asks for.
    const floor = measureTextWidth(ctx, '…W');
    const leftRoom = barLeft - 4;
    const rightRoom = viewportWidth - 8 - rightOfBar;
    if (leftRoom >= rightRoom && leftRoom >= floor) {
      const capped = truncateToWidth(ctx, task.name, leftRoom);
      paintRun(capped, barLeft - 4 - measureTextWidth(ctx, capped));
    } else if (rightRoom >= floor) {
      // A bar flush against the left edge has nowhere to flip to; cap into
      // whatever the right-hand field still offers instead of drawing nothing.
      const capped = truncateToWidth(ctx, task.name, rightRoom);
      paintRun(capped, rightOfBar);
    }
    // Neither side has room for a legible cap (extreme zoom-out): omitted.
  }

  ctx.restore();
}

/**
 * Paint a paper-color halo behind an on-canvas label so crossing dependency
 * lines pass *under* the glyphs instead of striking through them (#2096).
 *
 * A rounded, widened stroke of the active surface token laid down immediately
 * before the fill reads as a soft knockout around the text — cheaper and
 * crisper than a background rect, and it hugs the glyph outlines so it never
 * masks an adjacent bar. Callers must have set font/baseline and be inside the
 * same save()/clip() scope as the subsequent fillText. The fill color is left
 * untouched (caller owns it).
 */
function strokeLabelHalo(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  const prevStroke = ctx.strokeStyle;
  const prevWidth = ctx.lineWidth;
  const prevJoin = ctx.lineJoin;
  ctx.strokeStyle = _palette.surface;
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.strokeText(text, x, y);
  ctx.strokeStyle = prevStroke;
  ctx.lineWidth = prevWidth;
  ctx.lineJoin = prevJoin;
}

/** Truncate `text` to fit `maxWidth` px, appending an ellipsis. `ctx.font` must be set. */
function truncateToWidth(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (measureTextWidth(ctx, text) <= maxWidth) return text;
  const ellipsis = '…';
  let lo = 0;
  let hi = text.length;
  // Binary-search the longest prefix that fits with the ellipsis appended.
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measureTextWidth(ctx, text.slice(0, mid) + ellipsis) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + ellipsis : ellipsis;
}

/** Ghost bleeds this many px above and below the live bar (see baselineGhostRect). */
export const BASELINE_GHOST_BLEED = 2;

/** One task's baseline dates, ISO `YYYY-MM-DD`, as captured in the snapshot. */
export interface BaselineDates {
  start: string;
  finish: string;
}

/**
 * Geometry of a baseline ghost bar, pre-scroll (add `-scrollLeft` to `left`).
 *
 * The ghost is a hollow outline that bleeds BASELINE_GHOST_BLEED px above and
 * below the live bar and is painted BEHIND it. At the 28px fine-pointer row
 * height there are only ~4px under the bar, and the actual-date overlay already
 * owns that strip, so "a second bar underneath" (P6) has no room; a halo behind
 * the bar reads the same way — where the bar has slipped away from the plan, the
 * outline is left showing — and never competes with the actual-date bar.
 * Uses the memoized date to x maps (#1539), so no date is parsed per frame.
 */
export function baselineGhostRect(
  baseline: BaselineDates,
  rowIndex: number,
  scales: GanttScaleData,
): { left: number; width: number; top: number; height: number } {
  const left = dateToLeft(baseline.start, scales);
  // Finish is inclusive — span through the end of that day (#950).
  const right = dateToRight(baseline.finish, scales);
  const barTop = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET;
  return {
    left,
    width: Math.max(2, right - left),
    top: barTop - BASELINE_GHOST_BLEED,
    height: BAR_HEIGHT + 2 * BASELINE_GHOST_BLEED,
  };
}

/**
 * Draw the drawn baseline's ghost bar for a task. Call BEFORE the live bar so
 * the bar sits on top. Uses the same ghostFill/ghostBorder tokens as the drag
 * shadow (contrast-fixed in #2207, mapped to Canvas/GrayText in forced colors).
 * Callers must translate(0, -scrollTop) before invoking.
 */
export function drawBaselineGhostBar(
  ctx: CanvasRenderingContext2D,
  baseline: BaselineDates,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
): void {
  const r = baselineGhostRect(baseline, rowIndex, scales);
  ctx.save();
  ctx.fillStyle = _palette.ghostFill;
  ctx.strokeStyle = _palette.ghostBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  // +0.5 keeps the 1px stroke on the pixel grid.
  ctx.roundRect(r.left - scrollLeft + 0.5, r.top + 0.5, r.width - 1, r.height - 1, 3);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * Baseline marks for summary rows and milestones draw only where the row moved at
 * least this many calendar days (ADR-1485 "halo where changed", #5065), on a host that
 * supplies no {@link BaselineMoves}. 1 matches the variance read's default `min_days=1`.
 */
export const BASELINE_MARK_MIN_DAYS = 1;

/**
 * Slip of a summary row against its baseline: finish Δ in calendar days (positive
 * = later than planned), or null when it did not move by `minDays` or has no
 * baseline. A milestone's slip is its (start) Δ the same way.
 */
export function baselineSlipDays(
  task: Pick<Task, 'start' | 'finish' | 'isSummary' | 'isMilestone'>,
  baseline: BaselineDates | undefined,
  minDays: number = BASELINE_MARK_MIN_DAYS,
): number | null {
  if (!baseline) return null;
  let delta: number;
  if (task.isMilestone) {
    if (!task.start) return null;
    delta = isoDayDelta(baseline.start, task.start);
  } else if (task.isSummary) {
    if (!task.finish) return null;
    delta = isoDayDelta(baseline.finish, task.finish);
  } else {
    return null;
  }
  return Math.abs(delta) >= minDays ? delta : null;
}

/**
 * The one predicate for "this row draws a baseline slip mark", shared by the draw
 * path and the legend gate so the legend can never name a mark the canvas skips.
 * A milestone is additionally gated like drawMilestone: an uncommitted one draws
 * nothing to anchor to.
 */
export function baselineMarkDrawable(
  task: Pick<Task, 'start' | 'finish' | 'isSummary' | 'isMilestone' | 'plannedStart' | 'sprintId'>,
  baseline: BaselineDates | undefined,
  minDays: number = BASELINE_MARK_MIN_DAYS,
): boolean {
  if (task.isMilestone && !task.plannedStart && !task.sprintId) return false;
  return baselineSlipDays(task, baseline, minDays) !== null;
}

/**
 * How far tasks moved from the drawn baseline, as the server measured it: signed working
 * days, positive later, listing only the tasks that moved far enough to mark.
 */
export interface BaselineMoves {
  byTask: ReadonlyMap<string, { start: number | null; finish: number | null }>;
  /** Outline the tasks that did not move as well. */
  all: boolean;
}

/**
 * The days this row's slip mark prints, or null for no mark. `moves` decides where a host
 * supplies it, for every kind of row; without it only summaries and milestones are marked,
 * in calendar days read off the two dates. An uncommitted milestone draws no diamond, so
 * it has nothing to mark.
 */
export function baselineMarkDays(
  task: Pick<
    Task,
    'id' | 'start' | 'finish' | 'isSummary' | 'isMilestone' | 'plannedStart' | 'sprintId'
  >,
  baseline: BaselineDates | undefined,
  moves: BaselineMoves | null,
): number | null {
  if (!moves) return baselineMarkDrawable(task, baseline) ? baselineSlipDays(task, baseline) : null;
  if (!baseline || !task.start || !task.finish) return null;
  if (task.isMilestone && !task.plannedStart && !task.sprintId) return null;
  const days = moves.byTask.get(task.id)?.finish ?? 0;
  return days === 0 ? null : days;
}

/** "+5d" / "−3d" (a true minus sign, so the sign survives a monospace face). */
export function formatSlipLabel(days: number): string {
  return `${days > 0 ? '+' : '\u2212'}${Math.abs(days)}d`;
}

/**
 * Summary row slip mark (#5065, ADR-1485): a whisker along the row centerline from
 * the baseline finish edge to the live finish edge, an end tick at the baseline
 * end, and a signed day label. Deliberately NOT a hollow outline of the summary
 * bar: outlining every phase doubles the ink on on-plan phases. Call AFTER the
 * summary bar: the bar's fill covers the row centerline, so drawn first it would
 * swallow the whisker and leave only the end ticks and label. Callers must translate(0, -scrollTop) first. The label uses the
 * secondary text token (>= 4.5:1), the line the ghost-border token (non-text
 * 3:1); the sign and the length carry the meaning, never hue alone (WCAG 1.4.1).
 */
export function drawBaselineSummarySlip(
  ctx: CanvasRenderingContext2D,
  task: Task,
  baseline: BaselineDates,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  days: number | null = baselineSlipDays(task, baseline),
  /** Width already taken at the end of the bar by link stubs. */
  lead = 0,
): void {
  if (days === null || !task.finish) return;
  const baseX = dateToRight(baseline.finish, scales) - scrollLeft;
  const liveX = dateToRight(task.finish, scales) - scrollLeft;
  const y = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + ROW_HEIGHT / 2;
  const tick = MILESTONE_SIZE / 2;
  ctx.save();
  ctx.strokeStyle = _palette.ghostBorder;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(liveX, y);
  ctx.lineTo(baseX, y);
  ctx.moveTo(baseX, y - tick);
  ctx.lineTo(baseX, y + tick);
  ctx.stroke();

  ctx.font = canvasFont();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const label = formatSlipLabel(days);
  const x = Math.max(
    Math.max(baseX, liveX) + MILESTONE_SIZE / 2 + 4,
    liveX + lead + SLIP_LABEL_GAP,
  );
  strokeLabelHalo(ctx, label, x, y);
  ctx.fillStyle = _palette.textSecondary;
  ctx.fillText(label, x, y);
  ctx.restore();
}

/**
 * Milestone baseline mark (#5065): a HOLLOW diamond at the baseline date and a
 * whisker to the live diamond's x. Call BEFORE drawMilestone so the filled
 * current diamond sits on top; callers must translate(0, -scrollTop) first.
 * Hollow vs filled carries the distinction, not hue (WCAG 1.4.1).
 */
export function drawBaselineMilestoneGhost(
  ctx: CanvasRenderingContext2D,
  task: Task,
  baseline: BaselineDates,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  days: number | null = baselineMarkDays(task, baseline, null),
): void {
  if (!task.start || days === null) return;
  // BaselineDates carries no baseline-side flag, so the baseline diamond reuses the
  // live milestone's milestoneAtDayEnd.
  const baseX = milestoneX(baseline.start, task.milestoneAtDayEnd, scales) - scrollLeft;
  const liveX = milestoneX(task.start, task.milestoneAtDayEnd, scales) - scrollLeft;
  const y = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + ROW_HEIGHT / 2;
  const half = MILESTONE_SIZE / 2;
  ctx.save();
  ctx.strokeStyle = _palette.ghostBorder;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(baseX, y);
  ctx.lineTo(liveX, y);
  ctx.stroke();
  ctx.translate(baseX, y);
  ctx.rotate(Math.PI / 4);
  ctx.beginPath();
  ctx.rect(-half + 0.5, -half + 0.5, MILESTONE_SIZE - 1, MILESTONE_SIZE - 1);
  ctx.stroke();
  ctx.restore();
}

/** Gap between a bar's end, its slip label and whatever follows. */
const SLIP_LABEL_GAP = 4;

/**
 * Slip whisker of a task finishing later than its baseline: a line along the top edge of
 * the baseline outline, from the baseline finish to the live finish, ticked at the
 * baseline end. The top edge, because the actual-date bar owns the strip under the bar.
 * An early finish gets no whisker; its label says it. Call AFTER the live bar.
 * Callers must translate(0, -scrollTop) first.
 */
export function drawBaselineTaskWhisker(
  ctx: CanvasRenderingContext2D,
  task: Task,
  baseline: BaselineDates,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  days: number,
): void {
  if (days <= 0 || !task.finish) return;
  const baseX = dateToRight(baseline.finish, scales) - scrollLeft;
  const liveX = dateToRight(task.finish, scales) - scrollLeft;
  if (liveX <= baseX) return;
  const y = baselineGhostRect(baseline, rowIndex, scales).top + 0.5;
  ctx.save();
  ctx.strokeStyle = _palette.ghostBorder;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(baseX, y);
  ctx.lineTo(liveX, y);
  ctx.moveTo(baseX, y - 2);
  ctx.lineTo(baseX, y + 5);
  ctx.stroke();
  ctx.restore();
}

/**
 * A task's signed slip label at the end of its bar: "+4d", or "−2d early". Plain ink both
 * ways: the sign and the word carry the direction, never a color (WCAG 1.4.1), and an
 * early finish is not a status.
 *
 * Returns the width the label took, so the task name can start after it; 0 when it was
 * left out because an arrow or another label holds the spot (rule 459).
 */
export function drawBaselineTaskSlipLabel(
  ctx: CanvasRenderingContext2D,
  task: Task,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  days: number,
  /** Width already taken at the end of the bar by link stubs. */
  lead = 0,
): number {
  if (!task.finish) return 0;
  const x =
    dateToRight(task.finish, scales) -
    scrollLeft +
    lead +
    (hasLinkStatusDot(task, scales) ? LINK_DOT_LABEL_OFFSET : SLIP_LABEL_GAP);
  const y = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET + BAR_HEIGHT / 2;
  const label = days < 0 ? `${formatSlipLabel(days)} early` : formatSlipLabel(days);
  ctx.save();
  ctx.font = canvasFont();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const width = measureTextWidth(ctx, label);
  const fits = labelFits(
    {
      left: x,
      right: x + width,
      top: y - LABEL_RUN_HALF_HEIGHT,
      bottom: y + LABEL_RUN_HALF_HEIGHT,
    },
    rowIndex,
  );
  if (fits) {
    strokeLabelHalo(ctx, label, x, y);
    ctx.fillStyle = _palette.textSecondary;
    ctx.fillText(label, x, y);
  }
  ctx.restore();
  return fits ? width + SLIP_LABEL_GAP : 0;
}

/**
 * Whether any listed row has a slip mark to draw. The legend's "Baseline slip" row is
 * gated on this (rule 460: name a mark only while drawn).
 */
export function hasBaselineSlipMarks(
  tasks: readonly Pick<
    Task,
    'id' | 'start' | 'finish' | 'isSummary' | 'isMilestone' | 'plannedStart' | 'sprintId'
  >[],
  dates: ReadonlyMap<string, BaselineDates> | null,
  moves: BaselineMoves | null = null,
): boolean {
  if (!dates) return false;
  return tasks.some((t) => baselineMarkDays(t, dates.get(t.id), moves) !== null);
}

/**
 * Draw the actual-date overlay for a task that has been at least partially
 * executed (actualStart or actualFinish is set).
 *
 * Renders a 6px dashed bar at the bottom of the row (GHOST_BAR_HEIGHT, rule 14)
 * positioned below the planned bar.  Color:
 *   - Finished late (scheduleVarianceDays > 0) → semantic-critical (#B91C1C)
 *   - Finished early (scheduleVarianceDays < 0) → semantic-on-track (#166534)
 *   - In progress or no variance info        → ghostBorder (slate-500 @85%,
 *     slate-400 @85% on dark — WCAG 1.4.11 non-text contrast, #2207)
 *
 * Drawn on canvas-bars (rule 59) after the main bar so it appears on top.
 * Callers must translate(0, -scrollTop) before invoking.
 */
export function drawActualDateBar(
  ctx: CanvasRenderingContext2D,
  task: Task,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
): void {
  // Only render when execution has actually started (explicit actual dates required).
  if (!task.actualStart && !task.actualFinish) return;
  const drawStart = task.actualStart ?? task.start;
  const drawEnd = task.actualFinish ?? task.finish;

  const left = dateToLeft(drawStart, scales) - scrollLeft;
  // actual/early finish are inclusive — span through the end of that day (#950).
  const right = dateToRight(drawEnd, scales) - scrollLeft;
  const width = Math.max(2, right - left);

  // Position: bottom of the planned bar (barTop + BAR_HEIGHT + 1px gap)
  const barTop = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET;
  const actualTop = barTop + BAR_HEIGHT + 1;

  const variance = task.scheduleVarianceDays ?? null;
  let color: string;
  if (variance !== null && variance > 0) {
    color = _palette.barCritical; // late — semantic-critical
  } else if (variance !== null && variance < 0) {
    color = _palette.barComplete; // early — semantic-on-track
  } else {
    color = _palette.ghostBorder; // in-progress or no variance info
  }

  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = GHOST_BAR_HEIGHT;
  ctx.lineCap = 'butt';
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(left, actualTop + GHOST_BAR_HEIGHT / 2);
  ctx.lineTo(left + width, actualTop + GHOST_BAR_HEIGHT / 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

/**
 * Draw a schedule-variance badge to the right of the task bar when the task
 * has a non-zero scheduleVarianceDays value.
 *
 * Format: "+3d" (late) or "-2d" (early).  Positive = late (critical color),
 * negative = early (on-track color).  Badge only renders when the bar right
 * edge is within viewport (no off-screen labels).
 *
 * Drawn on canvas-bars after drawActualDateBar so the badge sits above the
 * overlay.  Callers must translate(0, -scrollTop) before invoking.
 */
export function drawScheduleVarianceBadge(
  ctx: CanvasRenderingContext2D,
  task: Task,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  viewportWidth: number,
): void {
  const variance = task.scheduleVarianceDays;
  if (variance === null || variance === undefined || variance === 0) return;

  // finish is inclusive — anchor the badge at the true (exclusive) edge (#950).
  const barRight = dateToRight(task.finish, scales) - scrollLeft;
  if (barRight < 0 || barRight > viewportWidth) return;

  const barTop = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET;
  const badgeY = barTop + BAR_HEIGHT / 2;
  const label = variance > 0 ? `+${variance}d` : `${variance}d`;
  const color = variance > 0 ? _palette.barCritical : _palette.barComplete;

  ctx.save();
  ctx.font = `${scaledFontPx(10)}px Inter, system-ui, sans-serif`;
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(label, barRight + 4, badgeY);
  ctx.font = canvasFont(); // restore engine default (rule 71)
  ctx.restore();
}

/**
 * Draw a summary (parent) task bar — thinner, centered vertically, no label.
 * End-caps are filled diamonds matching the milestone diamond geometry
 * (rule 14: milestone = 12px), signalling the start/finish of a rollup span.
 */
export function drawSummaryBar(
  ctx: CanvasRenderingContext2D,
  task: Task,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  isSelected: boolean,
): void {
  if (!task.start || !task.finish) return;
  // The original #332 fix gated summaries on `plannedStart || sprintId`, the
  // same heuristic used for leaf tasks. That was incorrect for summaries: a
  // PM never sets `planned_start` on a phase row — its dates are CPM rollups
  // from children, and dropping the bar whenever the *phase itself* is
  // uncommitted hid every phase rollup whose children were committed.
  // Summaries should render whenever CPM has produced rollup dates; the
  // `!task.start || !task.finish` guard above already covers the "no
  // children scheduled yet, rollup empty" case.
  const barLeft = dateToLeft(task.start, scales) - scrollLeft;
  // Rollup finish is inclusive — span through the end of the finish day (#950).
  const barRight = dateToRight(task.finish, scales) - scrollLeft;
  const barWidth = Math.max(2, barRight - barLeft);
  const rowCenterY = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + ROW_HEIGHT / 2;
  const barTop = rowCenterY - SUMMARY_BAR_HEIGHT / 2;

  ctx.save();
  ctx.fillStyle = _palette.barSummary;
  ctx.beginPath();
  ctx.roundRect(barLeft, barTop, barWidth, SUMMARY_BAR_HEIGHT, 2);
  ctx.fill();

  if (isSelected) {
    ctx.strokeStyle = _palette.selectionRing;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(barLeft + 1, barTop + 1, barWidth - 2, SUMMARY_BAR_HEIGHT - 2, 1);
    ctx.stroke();
  }

  // Diamond end-caps — same 45°-rotated square as drawMilestone, centered on
  // the bar midline at each end so the summary endpoints visually match
  // milestones on adjacent rows.
  const capHalf = MILESTONE_SIZE / 2;
  ctx.fillStyle = _palette.barSummary;
  for (const centerX of [barLeft, barRight]) {
    ctx.save();
    ctx.translate(centerX, rowCenterY);
    ctx.rotate(Math.PI / 4);
    ctx.beginPath();
    ctx.rect(-capHalf, -capHalf, MILESTONE_SIZE, MILESTONE_SIZE);
    ctx.fill();
    ctx.restore();
  }

  // Delivery-mode gutter (#3040). A phase is the ONLY row that can read MIXED —
  // `computeRowModes` rolls descendants up, so a leaf always resolves to a single
  // mode — and until this call existed the phase bar was the one place the mark
  // was never drawn at all. The outline said MIXED and the bar three inches away
  // said nothing, which is the divergence #3040 reports.
  //
  // Drawn AFTER the end-caps, and that ordering is the whole mark: the left cap
  // is a 12px square rotated 45°, so it reaches 8.49px right of `barLeft` at the
  // row centerline — it covers the entire 3px gutter, in the bar's own fill
  // color. Painted before the caps this mark is invisible on every phase, which
  // is exactly the row class it exists for.
  //
  // Gutter only: see drawDeliveryModeMark's `gutterOnly` comment.
  drawDeliveryModeMark(
    ctx,
    resolveBarMode(task),
    barLeft,
    barTop,
    barWidth,
    SUMMARY_BAR_HEIGHT,
    true,
  );

  ctx.restore();
}

/**
 * Draw a milestone diamond on canvas-bars.
 * A diamond is a 45°-rotated square of size MILESTONE_SIZE.
 */
export function drawMilestone(
  ctx: CanvasRenderingContext2D,
  task: Task,
  rowIndex: number,
  scales: GanttScaleData,
  scrollLeft: number,
  isSelected: boolean,
): void {
  if (!task.start) return;
  // Issue #332: skip uncommitted milestones — same gate as drawTaskBar.
  if (!task.plannedStart && !task.sprintId) return;
  // #4079: at the instant it sits on — the end of its day when it follows work.
  const centerX = milestoneX(task.start, task.milestoneAtDayEnd, scales) - scrollLeft;
  const centerY = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + ROW_HEIGHT / 2;
  const half = MILESTONE_SIZE / 2;

  ctx.save();
  ctx.translate(centerX, centerY);
  ctx.rotate(Math.PI / 4);

  ctx.fillStyle = _palette.milestone;
  ctx.beginPath();
  ctx.rect(-half, -half, MILESTONE_SIZE, MILESTONE_SIZE);
  ctx.fill();

  if (isSelected) {
    ctx.strokeStyle = _palette.selectionRing;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.rect(-half + 1, -half + 1, MILESTONE_SIZE - 2, MILESTONE_SIZE - 2);
    ctx.stroke();
  }

  ctx.restore();
}

// ---------------------------------------------------------------------------
// Manhattan routing engine — Right-Sweep collision avoidance (issue #466)
// ---------------------------------------------------------------------------
//
// Baseline algorithm: M → H exit stub → (H sweep right) → V drop → (H back) → H final.
// The line is a single OPEN polyline; the caller calls `ctx.stroke()` only on
// this path (never `ctx.fill()` and never `ctx.closePath()`), and the arrowhead
// is a separate closed triangle drawn afterward.

/** Axis-aligned bounding box for dependency-line collision detection. */
export interface RoutingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Visual buffer (px) around every obstacle in collision checks. */
export const ROUTING_PADDING = 8;

/** Mandatory horizontal exit-stub length off the source's right edge (px). */
export const EXIT_STUB = 5;

/** Mandatory horizontal approach-stub length into the target's left edge (px). */
export const APPROACH_STUB = 8;

/** Outer halo radius of a merge junction dot (px). */
export const MERGE_HALO_RADIUS = 6;

/** Inner filled radius of a merge junction dot (px). */
export const MERGE_DOT_RADIUS = 5;

/** Width of the gap in the "over" segment for a Rule 15 Type A bridge hop (px). */
export const HOP_GAP_WIDTH = 10;

/** Apex height of the bridge hop arc above the "over" segment (px). */
export const HOP_ARC_HEIGHT = 6;

/** Skip a hop if its center is closer than this to either segment endpoint (px) —
 *  prevents hops landing on top of arrowheads or junction dots (Rule 15.6). */
export const HOP_ENDPOINT_CLEARANCE = 12;

/**
 * Compute the dependency-line path per ADR-0063 (Gantt dependency arrow
 * routing rules). The path is a Manhattan polyline of 3 to 7 segments.
 *
 * Decision tree:
 *   1. Same row → 3 segments: exit stub → H → run-in. (collapsed R6)
 *   2. Stacked sequential (R12: target.y > source.y AND target overlaps source
 *      horizontally) → 5-segment gutter dogleg: exit stub → V to mid-row
 *      gutter → H along gutter → V to target row → run-in.
 *   3. V at exit column blocked by a non-source/non-target bar → 5-segment
 *      left-detour: exit stub → V to gutter → H west to past blocker's left
 *      edge → V south past blocker → run-in.
 *   4. Otherwise → 3 segments collapsed canonical: exit stub → V at exit
 *      column → run-in.
 *
 * The caller draws pts[0]…pts[length−2] as a polyline, then a manual
 * approach lineTo to (tipX − arrowSize, targetY) which is the arrowhead base,
 * then the arrowhead triangle. Last waypoint is the sentinel at the target's
 * entry edge.
 */
export function calculateDependencyPath(
  sourceBox: RoutingBox,
  targetBox: RoutingBox,
  obstacles: RoutingBox[],
  _viewportHeight: number, // retained for API compat; unused
  targetEntryX?: number,
  isMergePredecessor: boolean = false,
): Array<{ x: number; y: number }> {
  const startX = sourceBox.x + sourceBox.width;
  const startY = sourceBox.y + sourceBox.height / 2;
  const targetX = targetEntryX ?? targetBox.x;
  const targetY = targetBox.y + targetBox.height / 2;
  const exitX = startX + EXIT_STUB;
  const sameRow = Math.abs(targetY - startY) < 1;

  const waypoints: Array<{ x: number; y: number }> = [];
  waypoints.push({ x: startX, y: startY });
  waypoints.push({ x: exitX, y: startY });

  if (sameRow) {
    waypoints.push({ x: targetX, y: targetY });
    return waypoints;
  }

  const blockerAtExit = findBlockingBar(exitX, startY, targetY, obstacles, sourceBox, targetBox);

  // SIMPLE L: route V down at a column between source.right and target's entry
  // edge, then H east to the arrowhead base.
  if (!blockerAtExit && targetBox.x > startX) {
    const safeColumn = findSimpleLColumn(
      startX,
      startY,
      targetX,
      targetY,
      obstacles,
      sourceBox,
      targetBox,
    );
    if (safeColumn !== null) {
      waypoints[waypoints.length - 1] = { x: safeColumn, y: startY };
      waypoints.push({ x: safeColumn, y: targetY });
      waypoints.push({ x: targetX, y: targetY });
      return waypoints;
    }
  }

  const direction = targetY > startY ? 1 : -1;
  // Gutter Y sits in the row gap immediately above target (= target.Y -
  // ROW_HEIGHT/2 for descending). The approach V then only spans the
  // target's own row, which is filtered from the obstacle list — so the
  // V never has to detour around an intermediate-row wall.
  //
  // For long-span arrows (4+ rows between source and target), lift the
  // gutter higher per UX recommendation, capped so it stays inside a
  // CLEAR row gap (not on a row's bar Y range).
  const spanRows = Math.abs(targetY - startY) / ROW_HEIGHT;
  const gutterOffset = spanRows >= 4 ? ROW_HEIGHT * 1.5 : ROW_HEIGHT * 0.5;
  const gutterY = targetY - direction * gutterOffset;

  const vColumn = blockerAtExit ? blockerAtExit.x + blockerAtExit.width + EXIT_STUB : exitX;

  // 5-segment canonical path:
  //   1. exit stub: (source.right, source.Y) → (vColumn, source.Y)
  //   2. V drop:    (vColumn, source.Y) → (vColumn, gutterY)
  //   3. H sweep:   (vColumn, gutterY)   → (approachX, gutterY)
  //   4. V into tgt row: (approachX, gutterY) → (approachX, target.Y)
  //   5. run-in:    (approachX, target.Y) → (target.x, target.Y) [arrowhead]
  //
  // For merge predecessors, target.x is the junction.x — approachX == target.x
  // so the run-in collapses (line terminates at the junction; the trunk arrow
  // east of the junction carries the run-in). For single arrows, targetX is the
  // arrowhead BASE (tipX − arrowSize) and the V drop must land APPROACH_STUB
  // west of it so there is a visible straight shaft into the arrowhead.
  let approachX = isMergePredecessor ? targetX : targetX - APPROACH_STUB;

  // Wall-avoidance for the approach V drop: if V at approachX from gutterY to
  // target.Y would cross a non-source/non-target bar, push approachX LEFT past
  // the blocker's left edge so the V drops through clear space.
  const approachBlocker = findBlockingBar(
    approachX,
    gutterY,
    targetY,
    obstacles,
    sourceBox,
    targetBox,
  );
  if (approachBlocker) {
    approachX = approachBlocker.x - EXIT_STUB;
  }

  // If V column was shifted right past a blocker at source row level, jog
  // east first so the V doesn't kink at the exit stub.
  if (vColumn !== exitX) {
    waypoints.push({ x: vColumn, y: startY });
  }
  waypoints.push({ x: vColumn, y: gutterY });
  waypoints.push({ x: approachX, y: gutterY });
  waypoints.push({ x: approachX, y: targetY });
  if (approachX !== targetX) {
    waypoints.push({ x: targetX, y: targetY });
  }
  return waypoints;
}

/**
 * Pick the V-drop column for a SIMPLE L route, or null if none fits.
 *
 * The column sits at the MIDPOINT of the available horizontal gap so the exit
 * stub and the run-in shaft share the space; for tight sequential cases the
 * midpoint clamps to leave at least 1 px on each side.
 *
 * The caller's `blockerAtExit` probe only clears the V at `exitX`, but the
 * committed drop column is the midpoint — which can land on an obstacle that
 * `exitX` missed, most visibly a milestone diamond in an intervening row (#1184).
 * So the actual drop column is re-probed here and, if blocked, right-swept past
 * the obstacle's edge + ROUTING_PADDING so the V skirts the diamond instead of
 * piercing it.
 *
 * Returns null when no clear column fits inside the L gap; the caller then falls
 * through to the 5-segment gutter path, which routes the V through the row gutter.
 */
function findSimpleLColumn(
  startX: number,
  startY: number,
  targetX: number,
  targetY: number,
  obstacles: RoutingBox[],
  sourceBox: RoutingBox,
  targetBox: RoutingBox,
): number | null {
  const minV = startX + 1;
  const maxV = targetX - 1;
  if (minV > maxV) return null;

  const midpoint = Math.round((startX + targetX) / 2);
  const vColumn = Math.max(minV, Math.min(midpoint, maxV));
  const dropBlocker = findBlockingBar(vColumn, startY, targetY, obstacles, sourceBox, targetBox);
  if (!dropBlocker) return vColumn;

  const swept = dropBlocker.x + dropBlocker.width + ROUTING_PADDING;
  if (swept <= maxV && !findBlockingBar(swept, startY, targetY, obstacles, sourceBox, targetBox)) {
    return swept;
  }
  return null;
}

/**
 * Return the first obstacle whose body the V drop from `y1` to `y2` at column
 * `x` would cross, excluding the arrow's own source and target boxes.
 */
function findBlockingBar(
  x: number,
  y1: number,
  y2: number,
  obstacles: RoutingBox[],
  srcBox: RoutingBox,
  tgtBox: RoutingBox,
): RoutingBox | null {
  const top = Math.min(y1, y2);
  const bottom = Math.max(y1, y2);
  for (const obs of obstacles) {
    if (obs.x === srcBox.x && obs.y === srcBox.y && obs.width === srcBox.width) continue;
    if (obs.x === tgtBox.x && obs.y === tgtBox.y && obs.width === tgtBox.width) continue;
    const xHit = x >= obs.x && x <= obs.x + obs.width;
    const yHit = top < obs.y + obs.height && obs.y < bottom;
    if (xHit && yHit) return obs;
  }
  return null;
}

/**
 * Draw dependency arrows for all four link types (FS, SS, FF, SF).
 *
 * FS routing (rule 75 — issue #466): Manhattan polyline with collision-avoiding
 * column selection. See `calculateDependencyPath` above for the algorithm.
 *
 * Milestone vertex flanks: incoming FS arrows enter at the LEFT vertex (cx - 9),
 * outgoing FS arrows exit at the RIGHT vertex (cx + 9). Entry and exit vertices
 * on the same milestone are guaranteed different because FS sources use the
 * right edge and FS targets use the left edge.
 *
 * Merge junctions: when 2+ FS arrows terminate at the same milestone, each
 * predecessor terminates 2px short of a junction point 14px left of the target
 * flank (no arrowhead). A single trunk arrow with arrowhead runs from the
 * junction to the milestone. Junction halo + dot are drawn LAST so they sit on
 * top of the predecessor line endcaps. Critical-wins for the trunk color.
 *
 * Selection emphasis: when source OR target is in selectedTaskIds, the arrow
 * uses brand-primary (selectionRing token) stroke at 2.5px instead of the
 * normal 2px arrowNormal/arrowCritical.
 *
 * SS / FF / SF still use cubic Bézier with 40px control-point offsets:
 *   SS  Start  → Start  : exits left  from src start,  enters left  at tgt start
 *   FF  Finish → Finish : exits right from src finish, enters right at tgt finish
 *   SF  Start  → Finish : exits left  from src start,  enters right at tgt finish
 *
 * Critical-path arrows (both tasks isCritical) use arrowCritical stroke.
 */

/** A queued draw operation: a polyline (or 2-point Bézier) with optional arrowhead.
 *  Collected before any stroke calls so the renderer can run Rule 15 Type A
 *  (bridge hop) detection across every pair of paths in a single pass. */
interface PendingPath {
  pts: Array<{ x: number; y: number }>;
  stroke: string;
  lineWidth: number;
  /** Hover-chain (#475) — non-chain arrows fade to 20% alpha. Defaults to 1. */
  alpha?: number;
  /** Dash pattern for the connector line (ADR-0182) — set for cross-project
   *  edges so they read distinctly. The arrowhead stays solid (it is filled,
   *  not stroked). Undefined/empty → a solid line. */
  lineDash?: number[];
  arrowhead?: { tipX: number; tipY: number; angle: number };
  bezier?: { cx1: number; cx2: number };
  /** Inclusive task-row span the path crosses, for the halo spatial index (#1000).
   *  A path's segments only overlap bar bodies in these rows, so the halo pass
   *  queries `barByRow` over this range instead of scanning every bar. */
  rows?: { min: number; max: number };
}

interface PendingJunction {
  x: number;
  y: number;
  stroke: string;
  /** Lines bundled into this junction, printed as "×9"; 0 when each is drawn. */
  bundled: number;
}

/** How shell v2 thins links beyond the density rules; null on v1. */
interface LinkThinning {
  /** Shown as stubs at both ends instead. */
  stubbed: ReadonlySet<string>;
  /** Selected tasks, whose bundles are drawn line by line. */
  split: ReadonlySet<string>;
}

function segHorizontal(a: { x: number; y: number }, b: { x: number; y: number }): boolean {
  return Math.abs(a.y - b.y) < 0.5;
}

/** Returns the intersection point of two orthogonal segments — one horizontal,
 *  one vertical — when they cross in the strict interior of BOTH. Returns null
 *  for parallel segments, or when the intersection sits on a segment endpoint
 *  (which would mean it's a corner on the same path, not a true crossing). */
function orthCrossing(
  a1: { x: number; y: number },
  a2: { x: number; y: number },
  b1: { x: number; y: number },
  b2: { x: number; y: number },
): { x: number; y: number } | null {
  const aH = segHorizontal(a1, a2);
  const bH = segHorizontal(b1, b2);
  if (aH === bH) return null;
  const h1 = aH ? a1 : b1;
  const h2 = aH ? a2 : b2;
  const v1 = aH ? b1 : a1;
  const v2 = aH ? b2 : a2;
  const ix = v1.x;
  const iy = h1.y;
  const hMinX = Math.min(h1.x, h2.x);
  const hMaxX = Math.max(h1.x, h2.x);
  const vMinY = Math.min(v1.y, v2.y);
  const vMaxY = Math.max(v1.y, v2.y);
  const eps = 0.5;
  if (ix <= hMinX + eps || ix >= hMaxX - eps) return null;
  if (iy <= vMinY + eps || iy >= vMaxY - eps) return null;
  return { x: ix, y: iy };
}

/** Detect every orthogonal crossing in the set of pending Manhattan paths
 *  (Rule 15 Type A). Returns a map keyed by path index → segment index → sorted
 *  list of x-positions where the horizontal segment must lift over a crossing
 *  vertical segment. Bézier paths are skipped — they don't participate in
 *  Manhattan crossings. */
function detectHops(paths: PendingPath[]): Map<number, Map<number, number[]>> {
  const hops = new Map<number, Map<number, number[]>>();
  for (let i = 0; i < paths.length; i++) {
    if (paths[i].bezier) continue;
    for (let j = i + 1; j < paths.length; j++) {
      if (paths[j].bezier) continue;
      recordPairCrossings(hops, paths[i].pts, paths[j].pts, i, j);
    }
  }
  for (const m of hops.values()) {
    for (const arr of m.values()) arr.sort((p, q) => p - q);
  }
  return hops;
}

/** Append one hop x-position under `path index → segment index`, creating the
 *  nested map/array levels on first touch. */
function recordHop(
  hops: Map<number, Map<number, number[]>>,
  pi: number,
  si: number,
  x: number,
): void {
  let m = hops.get(pi);
  if (!m) {
    m = new Map();
    hops.set(pi, m);
  }
  let arr = m.get(si);
  if (!arr) {
    arr = [];
    m.set(si, arr);
  }
  arr.push(x);
}

/** Record every orthogonal crossing between one ordered pair of Manhattan paths. */
function recordPairCrossings(
  hops: Map<number, Map<number, number[]>>,
  a: ReadonlyArray<{ x: number; y: number }>,
  b: ReadonlyArray<{ x: number; y: number }>,
  i: number,
  j: number,
): void {
  for (let si = 0; si < a.length - 1; si++) {
    for (let sj = 0; sj < b.length - 1; sj++) {
      const ip = orthCrossing(a[si], a[si + 1], b[sj], b[sj + 1]);
      if (!ip) continue;
      // Horizontal segment goes OVER the vertical (Rule 15.4).
      if (segHorizontal(a[si], a[si + 1])) recordHop(hops, i, si, ip.x);
      else recordHop(hops, j, sj, ip.x);
    }
  }
}

/** Draw a white "channel" halo on every Manhattan segment region that overlaps
 *  a task bar's body. Bars are drawn before arrows in the engine paint order,
 *  so without a halo the charcoal stroke disappears into the bar's fill where
 *  the arrow descends through a target ancestor (Override 4) or any other bar.
 *  The halo is drawn before the arrow stroke so the arrow renders on top with
 *  a clean ~1.5-px white margin on each side. */
function drawSegmentHalos(
  ctx: CanvasRenderingContext2D,
  path: PendingPath,
  allBars: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
): void {
  if (path.bezier || allBars.length === 0) return;
  ctx.save();
  ctx.strokeStyle = _palette.surface;
  ctx.lineWidth = path.lineWidth + 3;
  ctx.lineCap = 'butt';
  for (let i = 0; i < path.pts.length - 1; i++) {
    const a = path.pts[i];
    const b = path.pts[i + 1];
    if (segHorizontal(a, b)) strokeHorizontalHalo(ctx, a, b, allBars);
    else strokeVerticalHalo(ctx, a, b, allBars);
  }
  ctx.restore();
}

/** Halo the stretch of a horizontal segment that runs through each bar's body.
 *  The segment must sit strictly inside the bar's vertical band — a segment
 *  grazing the top or bottom edge needs no channel. */
function strokeHorizontalHalo(
  ctx: CanvasRenderingContext2D,
  a: { x: number; y: number },
  b: { x: number; y: number },
  allBars: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
): void {
  const segMinX = Math.min(a.x, b.x);
  const segMaxX = Math.max(a.x, b.x);
  for (const bar of allBars) {
    if (a.y <= bar.y || a.y >= bar.y + bar.height) continue;
    const start = Math.max(segMinX, bar.x);
    const end = Math.min(segMaxX, bar.x + bar.width);
    if (end - start < 0.5) continue;
    ctx.beginPath();
    ctx.moveTo(start, a.y);
    ctx.lineTo(end, a.y);
    ctx.stroke();
  }
}

/** Vertical counterpart of {@link strokeHorizontalHalo}. */
function strokeVerticalHalo(
  ctx: CanvasRenderingContext2D,
  a: { x: number; y: number },
  b: { x: number; y: number },
  allBars: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
): void {
  const segMinY = Math.min(a.y, b.y);
  const segMaxY = Math.max(a.y, b.y);
  for (const bar of allBars) {
    if (a.x <= bar.x || a.x >= bar.x + bar.width) continue;
    const start = Math.max(segMinY, bar.y);
    const end = Math.min(segMaxY, bar.y + bar.height);
    if (end - start < 0.5) continue;
    ctx.beginPath();
    ctx.moveTo(a.x, start);
    ctx.lineTo(a.x, end);
    ctx.stroke();
  }
}

/** Stroke a single PendingPath, lifting horizontal segments over any crossings
 *  recorded for them. Crossings within HOP_ENDPOINT_CLEARANCE of either segment
 *  endpoint are skipped per Rule 15.6 (avoid landing on arrowheads / dots). */
/**
 * Trace one Manhattan segment, arcing over each bridge hop on it (Rule 15).
 *
 * Hops are ordered along the direction of travel so the arcs are laid down in the
 * order the pen moves; a hop within {@link HOP_ENDPOINT_CLEARANCE} of either
 * endpoint is skipped, because an arc there would deform the corner rather than
 * read as a bridge.
 */
function traceSegmentWithHops(
  ctx: CanvasRenderingContext2D,
  a: { x: number; y: number },
  b: { x: number; y: number },
  hopsOnSeg: number[],
): void {
  const goingRight = b.x > a.x;
  const ordered = goingRight ? hopsOnSeg : [...hopsOnSeg].reverse();
  const half = HOP_GAP_WIDTH / 2;
  for (const hx of ordered) {
    if (Math.abs(hx - a.x) < HOP_ENDPOINT_CLEARANCE) continue;
    if (Math.abs(hx - b.x) < HOP_ENDPOINT_CLEARANCE) continue;
    const gapStart = goingRight ? hx - half : hx + half;
    const gapEnd = goingRight ? hx + half : hx - half;
    ctx.lineTo(gapStart, a.y);
    ctx.quadraticCurveTo(hx, a.y - HOP_ARC_HEIGHT, gapEnd, a.y);
  }
  ctx.lineTo(b.x, b.y);
}

/** Stroke the path body: one cubic Bézier, or a polyline with bridge hops. */
function strokePathBody(
  ctx: CanvasRenderingContext2D,
  path: PendingPath,
  segHops: Map<number, number[]> | undefined,
): void {
  if (path.bezier) {
    const { cx1, cx2 } = path.bezier;
    const [a, b] = path.pts;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.bezierCurveTo(cx1, a.y, cx2, b.y, b.x, b.y);
    ctx.stroke();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(path.pts[0].x, path.pts[0].y);
  for (let si = 0; si < path.pts.length - 1; si++) {
    const a = path.pts[si];
    const b = path.pts[si + 1];
    const hopsOnSeg = segHops?.get(si);
    if (hopsOnSeg && hopsOnSeg.length > 0 && segHorizontal(a, b)) {
      traceSegmentWithHops(ctx, a, b, hopsOnSeg);
    } else {
      ctx.lineTo(b.x, b.y);
    }
  }
  ctx.stroke();
}

/** The filled triangle at a path's target end. */
function fillArrowhead(
  ctx: CanvasRenderingContext2D,
  { tipX, tipY, angle }: { tipX: number; tipY: number; angle: number },
): void {
  const sz = 9;
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - sz * Math.cos(angle - 0.4), tipY - sz * Math.sin(angle - 0.4));
  ctx.lineTo(tipX - sz * Math.cos(angle + 0.4), tipY - sz * Math.sin(angle + 0.4));
  ctx.closePath();
  ctx.fill();
}

function drawPathWithHops(
  ctx: CanvasRenderingContext2D,
  path: PendingPath,
  segHops: Map<number, number[]> | undefined,
): void {
  ctx.save();
  ctx.strokeStyle = path.stroke;
  ctx.fillStyle = path.stroke;
  ctx.lineWidth = path.lineWidth;
  if (path.alpha !== undefined && path.alpha < 1) ctx.globalAlpha = path.alpha;
  // Dashed connector for cross-project edges (ADR-0182). Applied only to the
  // line strokes below; the arrowhead is a filled triangle, so it stays solid.
  if (path.lineDash && path.lineDash.length > 0) ctx.setLineDash(path.lineDash);

  strokePathBody(ctx, path, segHops);
  if (path.arrowhead) fillArrowhead(ctx, path.arrowhead);

  ctx.restore();
}

/**
 * Hover-chain coloring (#475). When a chain is supplied, each FS arrow
 * receives one of three pens:
 *   - blue (#60A5FA) when both endpoints are in `predecessors ∪ {hoveredId}` —
 *     edge belongs to the hovered task's incoming chain
 *   - green (#34D399) when both endpoints are in `successors ∪ {hoveredId}` —
 *     outgoing chain
 *   - charcoal at 20% alpha when neither role applies — non-chain arrows fade
 *
 * Selection still wins for explicit selectedTaskIds; chain coloring kicks in
 * only when an arrow is not part of the explicit selection.
 */
export interface DepArrowHoverChain {
  hoveredId: string;
  predecessors: ReadonlySet<string>;
  successors: ReadonlySet<string>;
}

/**
 * Scroll-independent geometry + link grouping for the dependency-arrow layer,
 * computed once per (tasks, links, scales) change and re-projected by the
 * current scroll on every paint (#1000). All coordinates are CANVAS-ORIGIN;
 * `paintDependencyLayout` subtracts scrollLeft/scrollTop. Caching this on the
 * engine and rebuilding it only on data/zoom changes (not per scroll frame) is
 * what keeps panning a dependency-dense schedule at frame rate.
 */
export interface DependencyLayout {
  /** taskId → anchor geometry (canvas-origin) + hierarchy, for arrow endpoints. */
  nodes: Map<string, DepNode>;
  /** Obstacle box per task ROW INDEX (canvas-origin); undefined for unscheduled
   *  rows. Indexed by row so an arrow's obstacle/halo lookups touch only the
   *  bars in its row span instead of scanning all N. */
  barByRow: Array<(RoutingBox & { id: string }) | undefined>;
  /** FS links grouped by target (merge-junction detection); redundant edges dropped. */
  fsByTarget: Map<string, TaskLink[]>;
  /** SS / FF / SF links (cubic Bézier; no Manhattan routing). */
  nonFSLinks: TaskLink[];
  /** True when at least one link is driving (#2095). When false the schedule has
   *  no driving info (e.g. never recomputed), so the driving/non-driving weight
   *  tier is suppressed and every link renders at full weight — matching the
   *  pre-#2095 look rather than making the whole graph recede. */
  anyDriving: boolean;
  /** Nothing to paint (no links). */
  empty: boolean;
}

interface DepNode {
  rowIndex: number;
  /** canvas-origin (no scroll) anchor X of the bar's left/right arrow vertex. */
  barLeft: number;
  barRight: number;
  isCritical: boolean;
  isMilestone: boolean;
  parentId: string | null;
}

/** Walk the parent chain (within `nodes`) to test ancestry — used for
 *  redundant-edge suppression and target-transparent obstacle filtering. */
function depIsAncestor(
  nodes: Map<string, DepNode>,
  candidateId: string,
  descendantId: string,
): boolean {
  const desc = nodes.get(descendantId);
  if (!desc) return false;
  let parentId = desc.parentId;
  while (parentId) {
    if (parentId === candidateId) return true;
    const parent = nodes.get(parentId);
    if (!parent) return false;
    parentId = parent.parentId;
  }
  return false;
}

/**
 * Walk `id`'s parent chain ONCE, returning every ancestor id.
 *
 * `obstaclesFor`'s target-transparent obstacle filter (below) used to call
 * {@link depIsAncestor} — a fresh parent-chain walk — inside the per-row `skip`
 * closure, re-walking the same target's chain once for every row in the arrow's
 * span (#3769). The ancestor set of one target is loop-invariant across that
 * span, so callers now compute it once per link/group via `ancestorsOf` and
 * probe it with `Set.has` per row instead.
 */
function ancestorIdsOf(nodes: Map<string, DepNode>, id: string): ReadonlySet<string> {
  const ancestors = new Set<string>();
  let parentId = nodes.get(id)?.parentId ?? null;
  while (parentId) {
    ancestors.add(parentId);
    const parent = nodes.get(parentId);
    if (!parent) break;
    parentId = parent.parentId;
  }
  return ancestors;
}

const isFsLink = (l: TaskLink): boolean => l.type !== 'SS' && l.type !== 'FF' && l.type !== 'SF';

/** Whether a row draws a bar an arrow can attach to. */
export function canAnchorLink(
  t: Pick<Task, 'start' | 'finish' | 'isSummary' | 'plannedStart' | 'sprintId'>,
): boolean {
  if (!t.start || !t.finish) return false;
  return t.isSummary || Boolean(t.plannedStart) || Boolean(t.sprintId);
}

/**
 * Arrow-endpoint anchors, canvas-origin.
 *
 * Leaves, milestones, and summaries can ALL be endpoints. Unscheduled tasks (empty
 * start/finish) are skipped — NaN coordinates cause degenerate paths (#92). Summary
 * rollups have diamond endcaps extending ±`milestoneHalfDiag` past the rect, so their
 * arrows anchor on the OUTER vertex of those endcaps, same as milestones.
 */
function buildAnchorNodes(
  tasks: Task[],
  scales: GanttScaleData,
  milestoneHalfDiag: number,
): Map<string, DepNode> {
  const nodes = new Map<string, DepNode>();
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (!canAnchorLink(t)) continue;
    const cx = dateToLeft(t.start, scales);
    // finish is inclusive — arrows attach at the true (exclusive) bar edge (#950).
    const rectRight = dateToRight(t.finish, scales);

    let anchorLeft: number, anchorRight: number;
    if (t.isMilestone) {
      // #4079: the diamond's own center, not the start of its day — an FS arrow
      // into a work-driven milestone must land AFTER its predecessor's bar.
      const mx = milestoneX(t.start, t.milestoneAtDayEnd, scales);
      anchorLeft = mx - milestoneHalfDiag;
      anchorRight = mx + milestoneHalfDiag;
    } else if (t.isSummary) {
      anchorLeft = cx - milestoneHalfDiag;
      anchorRight = rectRight + milestoneHalfDiag;
    } else {
      anchorLeft = cx;
      anchorRight = rectRight;
    }
    nodes.set(t.id, {
      rowIndex: i,
      barLeft: anchorLeft,
      barRight: anchorRight,
      isCritical: t.isCritical,
      isMilestone: !!t.isMilestone,
      parentId: t.parentId ?? null,
    });
  }
  return nodes;
}

/**
 * Obstacle box per row, canvas-origin — every rendered bar including summary rollups.
 *
 * Per-arrow filtering (in paint) removes the arrow's own endpoints and ancestor
 * summaries, so a child arrow doesn't see its own phase as a wall.
 */
function buildObstacleRows(
  tasks: Task[],
  scales: GanttScaleData,
  milestoneHalfDiag: number,
): Array<(RoutingBox & { id: string }) | undefined> {
  const barByRow = new Array<(RoutingBox & { id: string }) | undefined>(tasks.length);
  const rowH = ROW_HEIGHT; // hoisted live binding — see drawRowBands (#2997)
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (!t.start || !t.finish) continue;
    // #4079: a milestone's box is centered on its diamond (see `milestoneX`).
    const cx = t.isMilestone
      ? milestoneX(t.start, t.milestoneAtDayEnd, scales)
      : dateToLeft(t.start, scales);
    const rectLeft = t.isMilestone ? cx - milestoneHalfDiag : cx;
    // Non-milestone finish is inclusive — obstacle box ends at the true edge (#950).
    const rectRight = t.isMilestone ? cx + milestoneHalfDiag : dateToRight(t.finish, scales);
    const rowCenterY = i * rowH + CHART_HEADER_HEIGHT + rowH / 2;

    let boxLeft: number, boxRight: number, halfH: number;
    if (t.isMilestone) {
      boxLeft = rectLeft;
      boxRight = rectRight;
      halfH = milestoneHalfDiag;
    } else if (t.isSummary) {
      boxLeft = rectLeft - milestoneHalfDiag;
      boxRight = rectRight + milestoneHalfDiag;
      halfH = milestoneHalfDiag;
    } else {
      boxLeft = rectLeft;
      boxRight = rectRight;
      halfH = BAR_HEIGHT / 2;
    }
    barByRow[i] = {
      id: t.id,
      x: boxLeft,
      y: rowCenterY - halfH,
      width: boxRight - boxLeft,
      height: halfH * 2,
    };
  }
  return barByRow;
}

/**
 * FS edges made redundant by a sibling edge to an ancestor summary (issue #466).
 *
 * When a source has FS to a summary AND to one or more descendants of that summary,
 * the descendant edges are implied: a summary's earliest start is gated by its first
 * child's start, so "source → summary" already forces every descendant to wait.
 * Dropping them declutters the chart without changing schedule semantics.
 */
function redundantFSLinks(
  links: TaskLink[],
  tasks: Task[],
  nodes: Map<string, DepNode>,
): Set<TaskLink> {
  const taskByIdFull = new Map(tasks.map((t) => [t.id, t]));
  const dropped = new Set<TaskLink>();

  const fsBySource = new Map<string, TaskLink[]>();
  for (const l of links) {
    if (!isFsLink(l)) continue;
    const arr = fsBySource.get(l.sourceId);
    if (arr) arr.push(l);
    else fsBySource.set(l.sourceId, [l]);
  }

  for (const group of fsBySource.values()) {
    addRedundantInGroup(group, taskByIdFull, nodes, dropped);
  }
  return dropped;
}

/** Drop each leaf link in one source's FS group that a summary link already
 *  covers — the summary target is an ancestor of the leaf target, so both arrows
 *  would say the same thing. Groups with no summary target keep every link. */
function addRedundantInGroup(
  group: readonly TaskLink[],
  taskByIdFull: Map<string, Task>,
  nodes: Map<string, DepNode>,
  dropped: Set<TaskLink>,
): void {
  const summaryTargetIds = group
    .filter((l) => taskByIdFull.get(l.targetId)?.isSummary)
    .map((l) => l.targetId);
  if (summaryTargetIds.length === 0) return;

  for (const link of group) {
    const tgt = taskByIdFull.get(link.targetId);
    if (!tgt || tgt.isSummary) continue;
    if (summaryTargetIds.some((sid) => depIsAncestor(nodes, sid, link.targetId))) {
      dropped.add(link);
    }
  }
}

/** Group surviving FS links by target (merge junctions); collect non-FS for Bézier. */
function groupLinksForLayout(
  links: TaskLink[],
  dropped: Set<TaskLink>,
): { fsByTarget: Map<string, TaskLink[]>; nonFSLinks: TaskLink[] } {
  const fsByTarget = new Map<string, TaskLink[]>();
  const nonFSLinks: TaskLink[] = [];
  for (const link of links) {
    if (dropped.has(link)) continue;
    if (!isFsLink(link)) {
      nonFSLinks.push(link);
      continue;
    }
    const tList = fsByTarget.get(link.targetId);
    if (tList) tList.push(link);
    else fsByTarget.set(link.targetId, [link]);
  }
  return { fsByTarget, nonFSLinks };
}

export function prepareDependencyLayout(
  tasks: Task[],
  links: TaskLink[],
  scales: GanttScaleData,
): DependencyLayout {
  if (links.length === 0) {
    return {
      nodes: new Map(),
      barByRow: new Array<(RoutingBox & { id: string }) | undefined>(tasks.length),
      fsByTarget: new Map(),
      nonFSLinks: [],
      anyDriving: false,
      empty: true,
    };
  }

  const milestoneHalfDiag = Math.ceil((MILESTONE_SIZE / 2) * Math.SQRT2); // = 9px
  const nodes = buildAnchorNodes(tasks, scales, milestoneHalfDiag);
  const barByRow = buildObstacleRows(tasks, scales, milestoneHalfDiag);
  const { fsByTarget, nonFSLinks } = groupLinksForLayout(
    links,
    redundantFSLinks(links, tasks, nodes),
  );

  // Driving hierarchy engages only when the engine has actually flagged driving
  // links (#2095); otherwise suppress it so an un-recomputed schedule keeps the
  // uniform full-weight look instead of rendering everything as "non-driving".
  const anyDriving = links.some((l) => l.isDriving === true);
  return { nodes, barByRow, fsByTarget, nonFSLinks, anyDriving, empty: false };
}

type DepScreenNode = {
  rowIndex: number;
  barLeft: number;
  barRight: number;
  isCritical: boolean;
  isMilestone: boolean;
  parentId: string | null;
};

/**
 * Per-call resolved helpers shared by the paint phases below.
 *
 * These were closures inside {@link paintDependencyLayout}. Hoisting them into one
 * object costs a single allocation per frame in place of six, and lets each phase be
 * its own function instead of a labelled block in a 320-line body.
 */
interface DepPaintContext {
  milestoneHalfDiag: number;
  cpWidth: number;
  cpHeight: number;
  selectedTaskIds: ReadonlySet<string>;
  hoverChain: DepArrowHoverChain | null;
  /**
   * Effective driving weight for a link (#2095): when the schedule carries no
   * driving info at all, every link renders at full weight; once any link is
   * flagged, non-driving links recede.
   */
  effectiveDriving: (link: TaskLink) => boolean;
  /**
   * Shell v2 at rest (#5106): a link between two critical tasks is the critical path
   * itself, so it draws as a solid critical-red connector. Always false on v1, where
   * connector color carries no meaning (rule 73).
   */
  isCriticalLink: (link: TaskLink) => boolean;
  /**
   * Whether the density rules let this link draw at all. Critical links always do,
   * and so do the chain links the engine passed and the hovered item's chain.
   */
  linkDrawn: (link: TaskLink) => boolean;
  /**
   * Whether a crowded merge may fold this line into its count. Never a critical link, nor
   * one the reader has selected or hovered an end of.
   */
  canBundle: (link: TaskLink) => boolean;
  /**
   * Project a cached canvas-origin node into screen space. Called only for tasks
   * touched by a link, so the paint stays O(visible) rather than rebuilding an
   * N-entry map per frame. The projected node is memoized per id for this
   * frame (#4087) — a repeat lookup of the same id within one
   * `paintDependencyLayout` call returns the cached object instead of
   * reallocating it.
   */
  getScreen: (id: string) => DepScreenNode | undefined;
  rowY: (rowIndex: number) => number;
  /**
   * `id`'s ancestor id set, for the target-transparent obstacle skip below.
   * Callers compute this ONCE per link (or once per merge-junction group, since
   * every predecessor in a group shares the same target) and reuse it across
   * every row `obstaclesFor` scans — see {@link ancestorIdsOf} (#3769).
   */
  ancestorsOf: (id: string) => ReadonlySet<string>;
  /**
   * Per-arrow obstacle filter, row-banded (#1000) AND intersected with the
   * caller-supplied visible row range (#3769). Every bar in that intersection is
   * a WALL except the arrow's own source/target and any id in `tgtAncestors`
   * (transparent rollups). Restricting to the row span is exact: findBlockingBar
   * only crosses bars whose y overlaps the V-drop, which lies within these rows
   * — replacing the prior O(N) allBars.filter run once per link. Further
   * restricting to the visible range drops obstacle rows that are never
   * rendered as bars at all (so they cannot visibly block anything) for an
   * on-screen arrow whose OTHER endpoint is thousands of rows off-screen;
   * arrows fully inside the visible range are unaffected since their whole span
   * is already a subset of it.
   */
  obstaclesFor: (
    srcId: string,
    tgtId: string,
    tgtAncestors: ReadonlySet<string>,
    rA: number,
    rB: number,
  ) => RoutingBox[];
  /**
   * Screen-space bars in a row band for the halo channel cut, intersected with
   * the visible row range (#3769) — a bar outside that range is never painted
   * as a bar in the first place (see `_paintAllBars`'s `firstRow..lastRow` bar
   * loop), so it can never need a channel cut through it. Includes ALL bars in
   * range (the halo cuts across any bar a line overlaps, including the arrow's
   * own endpoints).
   */
  screenBarsInRows: (rMin: number, rMax: number) => RoutingBox[];
}

/**
 * Total {@link RoutingBox} entries built across every `boxesInRows` call
 * (routing obstacle scans + halo band scans) in the most recent
 * `paintDependencyLayout` frame. Reset at the top of that function.
 *
 * Exposed for tests only, via {@link getLastObstacleBoxCount} — it is the
 * falsification line from #3769 turned into an assertion: the count must
 * scale with the visible row range passed to `paintDependencyLayout`, not
 * with any individual arrow's row span.
 */
let _lastObstacleBoxCount = 0;

/** See {@link _lastObstacleBoxCount}. Test-only. */
export function getLastObstacleBoxCount(): number {
  return _lastObstacleBoxCount;
}

/**
 * Total entries pushed to `pendingPaths` in the most recent `paintDependencyLayout`
 * frame — every plain FS arrow, every merge feeder, every merge trunk, and every
 * non-FS (SS/FF/SF) curve. Reset at the top of that function.
 *
 * Exposed for tests only, via {@link getLastPendingPathCount} — the #4087
 * falsification line: merge trunks and junction dots were pushed unconditionally
 * regardless of visibility, and `collectFSPaths` walked every target in the
 * layout rather than only the visible ones, so this count scaled with total
 * task count instead of the visible row band. The fix must make it scale with
 * the visible range (plus the #3769 margin), not with layout size.
 */
let _lastPendingPathCount = 0;

/** See {@link _lastPendingPathCount}. Test-only. */
export function getLastPendingPathCount(): number {
  return _lastPendingPathCount;
}

/**
 * Total entries pushed to `pendingJunctions` in the most recent
 * `paintDependencyLayout` frame. Reset at the top of that function.
 *
 * Exposed for tests only, via {@link getLastPendingJunctionCount} (#4087) —
 * companion to {@link getLastPendingPathCount}: a merge junction's halo + dot
 * must not be emitted for a target that never resolves to a visible trunk.
 */
let _lastPendingJunctionCount = 0;

/** See {@link _lastPendingJunctionCount}. Test-only. */
export function getLastPendingJunctionCount(): number {
  return _lastPendingJunctionCount;
}

/**
 * Count of `fsByTarget` groups that passed `groupSpanOverlapsRange` and were
 * handed to `collectFSGroup` in the most recent `paintDependencyLayout` frame
 * — i.e. the groups the #4087 pre-filter actually let through, before any
 * per-edge offScreen test or path/junction construction runs. Reset at the
 * top of that function.
 *
 * Exposed for tests only, via {@link getLastFSGroupsEvaluated} — the
 * pending-path/junction counts above can stay small for reasons unrelated to
 * the pre-filter (e.g. every surviving group degrading to a culled single
 * arrow), so neither one actually proves the pre-filter itself is bounding
 * the work. This counter is the direct measurement of that: it must stay
 * O(visible rows), not O(total merge targets), independent of what any
 * individual group goes on to render.
 */
let _lastFSGroupsEvaluated = 0;

/** See {@link _lastFSGroupsEvaluated}. Test-only. */
export function getLastFSGroupsEvaluated(): number {
  return _lastFSGroupsEvaluated;
}

/**
 * Exported for tests only (#4087) — lets a test construct one frame's
 * {@link DepPaintContext} directly and probe `getScreen`'s per-frame cache
 * (same id within one context → same object; a fresh context → a fresh
 * object). Every production call site still goes through
 * `paintDependencyLayout`.
 */
export function makeDepPaintContext(
  ctx: CanvasRenderingContext2D,
  layout: DependencyLayout,
  scrollLeft: number,
  scrollTop: number,
  selectedTaskIds: ReadonlySet<string>,
  hoverChain: DepArrowHoverChain | null,
  visibleFirstRow: number,
  visibleLastRow: number,
  {
    onlyChainLinkIds = null,
    thinning = null,
  }: { onlyChainLinkIds?: ReadonlySet<string> | null; thinning?: LinkThinning | null } = {},
): DepPaintContext {
  const { nodes, barByRow, anyDriving } = layout;

  const isCriticalLink = (link: TaskLink): boolean =>
    _chartOptions.criticalAtRest != null &&
    nodes.get(link.sourceId)?.isCritical === true &&
    nodes.get(link.targetId)?.isCritical === true;
  const inHoverChain = (link: TaskLink): boolean =>
    hoverChain !== null && arrowRole(link.sourceId, link.targetId, hoverChain) !== 'dim';

  const boxesInRows = (lo: number, hi: number, skip?: (id: string) => boolean): RoutingBox[] => {
    const out: RoutingBox[] = [];
    const start = Math.max(0, lo, visibleFirstRow);
    const end = Math.min(barByRow.length - 1, hi, visibleLastRow);
    for (let r = start; r <= end; r++) {
      const bar = barByRow[r];
      if (!bar) continue;
      if (skip?.(bar.id)) continue;
      out.push({
        x: bar.x - scrollLeft,
        y: bar.y - scrollTop,
        width: bar.width,
        height: bar.height,
      });
    }
    _lastObstacleBoxCount += out.length;
    return out;
  };

  // #4087: the same id is frequently resolved more than once per frame — a
  // merge target is fetched once in `collectFSPaths` and again as `tgt` in
  // `collectFSGroup`'s single-FS fallback, and a task that feeds more than
  // one target is looked up once per group it participates in. `scrollLeft`
  // is fixed for the lifetime of this context (one `makeDepPaintContext`
  // call per frame), so the projected node is safe to memoize per id for
  // the frame.
  //
  // This cache is deliberately per-frame rather than reused across frames
  // (recorded in the MR as a partial fix, not a gap). `DepScreenNode`
  // depends only on `scrollLeft` — `barLeft`/`barRight` are offset by it;
  // `rowIndex`/`isCritical`/`isMilestone`/`parentId` don't move with scroll
  // at all — so a vertical-only scroll (`scrollTop` changes, `scrollLeft`
  // doesn't) would not actually stale a node cached from a prior frame.
  // Nothing here tracks whether `scrollLeft` changed between frames, so a
  // cross-frame cache would need that invalidation to be correct; a fresh
  // `Map` per call is the simple version measured for this fix.
  const screenCache = new Map<string, DepScreenNode>();

  return {
    milestoneHalfDiag: Math.ceil((MILESTONE_SIZE / 2) * Math.SQRT2), // = 9px
    cpWidth: ctx.canvas.width / (window.devicePixelRatio || 1),
    cpHeight: ctx.canvas.height / (window.devicePixelRatio || 1),
    selectedTaskIds,
    hoverChain,
    effectiveDriving: (link) => !anyDriving || link.isDriving === true,
    isCriticalLink,
    linkDrawn: (link) =>
      !thinning?.stubbed.has(link.id) &&
      (onlyChainLinkIds === null ||
        onlyChainLinkIds.has(link.id) ||
        isCriticalLink(link) ||
        inHoverChain(link)),
    canBundle: (link) =>
      thinning !== null &&
      !isCriticalLink(link) &&
      !inHoverChain(link) &&
      !thinning.split.has(link.sourceId) &&
      !thinning.split.has(link.targetId),
    getScreen: (id) => {
      const cached = screenCache.get(id);
      if (cached) return cached;
      const n = nodes.get(id);
      if (!n) return undefined;
      const node: DepScreenNode = {
        rowIndex: n.rowIndex,
        barLeft: n.barLeft - scrollLeft,
        barRight: n.barRight - scrollLeft,
        isCritical: n.isCritical,
        isMilestone: n.isMilestone,
        parentId: n.parentId,
      };
      screenCache.set(id, node);
      return node;
    },
    rowY: (rowIndex) => rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + ROW_HEIGHT / 2 - scrollTop,
    ancestorsOf: (id) => ancestorIdsOf(nodes, id),
    obstaclesFor: (srcId, tgtId, tgtAncestors, rA, rB) =>
      boxesInRows(
        Math.min(rA, rB) - 1,
        Math.max(rA, rB) + 1,
        (id) => id === srcId || id === tgtId || tgtAncestors.has(id),
      ),
    screenBarsInRows: (rMin, rMax) => boxesInRows(rMin - 1, rMax + 1),
  };
}

/** One plain FS arrow: source bar → target bar, with its own arrowhead. */
function pushSingleFS(
  pc: DepPaintContext,
  link: TaskLink,
  src: DepScreenNode,
  pendingPaths: PendingPath[],
): void {
  const srcY = pc.rowY(src.rowIndex);
  const tgt = pc.getScreen(link.targetId);
  if (!tgt) return;
  const tgtY = pc.rowY(tgt.rowIndex);
  if (offScreen(src.barRight, tgt.barLeft, srcY, tgtY, pc.cpWidth, pc.cpHeight)) return;

  const isSelected = pc.selectedTaskIds.has(link.sourceId) || pc.selectedTaskIds.has(link.targetId);
  const role = arrowRole(link.sourceId, link.targetId, pc.hoverChain);
  const { stroke, lineWidth, alpha } = arrowPen(
    isSelected,
    role,
    pc.effectiveDriving(link),
    pc.isCriticalLink(link),
  );
  const arrowSize = 9;
  const tipX = tgt.isMilestone ? tgt.barLeft : tgt.barLeft - 1;
  const srcBox = boxFor(src, srcY, pc.milestoneHalfDiag);
  const tgtBox = boxFor(tgt, tgtY, pc.milestoneHalfDiag);
  // Computed once for this link, not per row — see `ancestorsOf` (#3769).
  const tgtAncestors = pc.ancestorsOf(link.targetId);
  const obstacles = pc.obstaclesFor(
    link.sourceId,
    link.targetId,
    tgtAncestors,
    src.rowIndex,
    tgt.rowIndex,
  );
  pendingPaths.push({
    pts: calculateDependencyPath(srcBox, tgtBox, obstacles, pc.cpHeight, tipX - arrowSize),
    stroke,
    lineWidth,
    alpha,
    lineDash: linkDash(link),
    arrowhead: { tipX, tipY: tgtY, angle: 0 },
    rows: {
      min: Math.min(src.rowIndex, tgt.rowIndex),
      max: Math.max(src.rowIndex, tgt.rowIndex),
    },
  });
}

/**
 * A merge junction: 2+ predecessors converge on one target.
 *
 * The junction sits at the rightmost predecessor exit X, bounded so the trunk shaft
 * preceding the arrowhead stays ≥ APPROACH_STUB. Each predecessor's path ends AT the
 * junction with no arrowhead — the trunk carries the only one.
 */
function pushMergeJunction(
  pc: DepPaintContext,
  targetId: string,
  tgt: DepScreenNode,
  validPreds: { link: TaskLink; src: DepScreenNode }[],
  selectedGroup: boolean,
  pendingPaths: PendingPath[],
  pendingJunctions: PendingJunction[],
): void {
  const tgtY = pc.rowY(tgt.rowIndex);
  const arrowSize = 9;
  const tipX = tgt.isMilestone ? tgt.barLeft : tgt.barLeft - 1;
  const trunkLimit = tipX - arrowSize - APPROACH_STUB;
  let maxExitX = -Infinity;
  for (const { src } of validPreds) {
    const ex = src.barRight + EXIT_STUB;
    if (ex > maxExitX) maxExitX = ex;
  }
  const junctionX = Math.min(maxExitX, trunkLimit);
  const junctionY = tgtY;
  // Computed once for the whole group — every predecessor shares this target,
  // so its ancestor set is the same for each iteration below (#3769).
  const tgtAncestors = pc.ancestorsOf(targetId);
  const bundle = validPreds.filter((p) => pc.canBundle(p.link));
  const bundled = bundle.length > STUB_BUNDLE_MAX ? new Set(bundle) : null;

  for (const pred of validPreds) {
    if (bundled?.has(pred)) continue;
    const { link, src } = pred;
    const srcY = pc.rowY(src.rowIndex);
    if (offScreen(src.barRight, junctionX, srcY, junctionY, pc.cpWidth, pc.cpHeight)) continue;
    const isSelected =
      pc.selectedTaskIds.has(link.sourceId) || pc.selectedTaskIds.has(link.targetId);
    const role = arrowRole(link.sourceId, link.targetId, pc.hoverChain);
    const { stroke, lineWidth, alpha } = arrowPen(
      isSelected,
      role,
      pc.effectiveDriving(link),
      pc.isCriticalLink(link),
    );
    const srcBox = boxFor(src, srcY, pc.milestoneHalfDiag);
    const tgtBox = boxFor(tgt, tgtY, pc.milestoneHalfDiag);
    const obstaclesForLink = pc.obstaclesFor(
      link.sourceId,
      link.targetId,
      tgtAncestors,
      src.rowIndex,
      tgt.rowIndex,
    );
    pendingPaths.push({
      pts: calculateDependencyPath(srcBox, tgtBox, obstaclesForLink, pc.cpHeight, junctionX, true),
      stroke,
      lineWidth,
      alpha,
      // Each predecessor feeder carries its own cross-project dash; the shared
      // trunk to the arrowhead stays solid (it is the target's converged inflow).
      lineDash: linkDash(link),
      rows: {
        min: Math.min(src.rowIndex, tgt.rowIndex),
        max: Math.max(src.rowIndex, tgt.rowIndex),
      },
    });
  }

  // Trunk: 2-point horizontal from junction east to the arrowhead base. The trunk's
  // chain role is derived from the merge target — every predecessor edge into the
  // same target shares its role on a merge.
  //
  // #4087: every feeder above already gets this exact offScreen test, but the
  // trunk + junction dot were pushed unconditionally regardless of whether the
  // junction itself ever lands on screen — "valid predecessor" meant "in the
  // layout", not "on screen". A target whose row is visible always passes this
  // (junctionY === tgtY, which is on screen by construction), so a visible
  // target with every predecessor off-screen still gets its trunk; only a
  // target that is ALSO off-screen (the common case at 5k tasks, scrolled
  // elsewhere) skips it.
  if (offScreen(junctionX, tipX, junctionY, junctionY, pc.cpWidth, pc.cpHeight)) return;

  const trunkRole = arrowRole(targetId, targetId, pc.hoverChain);
  const {
    stroke: trunkStroke,
    lineWidth: trunkLineWidth,
    alpha: trunkAlpha,
  } = arrowPen(selectedGroup, trunkRole);
  pendingPaths.push({
    pts: [
      { x: junctionX, y: junctionY },
      { x: tipX - arrowSize, y: junctionY },
    ],
    stroke: trunkStroke,
    lineWidth: trunkLineWidth,
    alpha: trunkAlpha,
    arrowhead: { tipX, tipY: junctionY, angle: 0 },
    rows: { min: tgt.rowIndex, max: tgt.rowIndex },
  });
  pendingJunctions.push({
    x: junctionX,
    y: junctionY,
    stroke: trunkStroke,
    bundled: bundled?.size ?? 0,
  });
}

/**
 * Row-range margin for the {@link collectFSPaths} pre-filter (#4087),
 * matching the #3769 obstacle-scan's own `rA - 1` / `rB + 1` band so a span
 * that ends one row past the visible edge is not dropped before its
 * trunk/feeder is even evaluated.
 */
const TARGET_ROW_MARGIN = 1;

/**
 * True when the row SPAN of at least one predecessor→target link overlaps
 * `[lo, hi]` (#4087).
 *
 * This must be a span test, not a point test on either endpoint alone: a
 * predecessor near the visible band with a target thousands of rows away
 * (or the reverse) still draws a feeder/trunk that visibly crosses the
 * band, exactly like a plain single-FS arrow's own `offScreen` test already
 * requires — and a point-only check (does EITHER row individually land in
 * `[lo, hi]`) drops that case entirely, because neither endpoint's row is
 * anywhere near the band even though the line between them crosses it.
 * A target whose own row is inside `[lo, hi]` is automatically covered: for
 * any predecessor, `rowMax` is then always `>= lo` and `rowMin` always
 * `<= hi`, since the target's row itself sits inside both bounds — so this
 * single test subsumes what used to be a separate target-row check.
 *
 * Reads row indices straight from the layout's `nodes` map rather than
 * `pc.getScreen` — the filter must stay allocation-free for the (common)
 * off-screen groups it rejects, so it never pays for a screen-space
 * projection before deciding whether the group is even a candidate.
 */
function groupSpanOverlapsRange(
  nodes: ReadonlyMap<string, DepNode>,
  targetRow: number,
  group: readonly TaskLink[],
  lo: number,
  hi: number,
): boolean {
  for (const link of group) {
    const src = nodes.get(link.sourceId);
    if (!src) continue;
    const rowMin = Math.min(src.rowIndex, targetRow);
    const rowMax = Math.max(src.rowIndex, targetRow);
    if (rowMax >= lo && rowMin <= hi) return true;
  }
  return false;
}

/**
 * Collect every FS path, merging 2+ predecessors of one target into a junction.
 *
 * Split junctions are intentionally absent (issue #466): a split T-junction is one V
 * line passing through plus one H branching off — visually a plain Manhattan corner.
 * Merge junctions remain because 2+ lines visibly meet.
 *
 * #4087: `fsByTarget` holds every target in the layout, not just the ones on
 * screen — at the 5k-task ceiling this walked (and, for every merge target,
 * built full junction geometry for) thousands of off-screen groups every
 * frame. A target is a candidate only when at least one predecessor→target
 * link's row SPAN overlaps the visible band ± {@link TARGET_ROW_MARGIN} (see
 * {@link groupSpanOverlapsRange}), bounding the work done per frame to
 * O(visible rows), not O(total tasks).
 */
function collectFSPaths(
  pc: DepPaintContext,
  fsByTarget: DependencyLayout['fsByTarget'],
  nodes: ReadonlyMap<string, DepNode>,
  visibleFirstRow: number,
  visibleLastRow: number,
  pendingPaths: PendingPath[],
  pendingJunctions: PendingJunction[],
): void {
  const lo = visibleFirstRow - TARGET_ROW_MARGIN;
  const hi = visibleLastRow + TARGET_ROW_MARGIN;
  for (const [targetId, group] of fsByTarget) {
    const targetNode = nodes.get(targetId);
    if (!targetNode) continue;
    if (!groupSpanOverlapsRange(nodes, targetNode.rowIndex, group, lo, hi)) continue;
    _lastFSGroupsEvaluated++;
    const tgt = pc.getScreen(targetId);
    if (!tgt) continue;
    const drawn = group.filter(pc.linkDrawn);
    if (drawn.length === 0) continue;
    collectFSGroup(pc, targetId, tgt, drawn, pendingPaths, pendingJunctions);
  }
}

/**
 * Emit one target's FS predecessors.
 *
 * A merge junction is drawn only when 2+ predecessors actually resolve on screen;
 * a group whose sources are mostly scrolled out degrades to plain single arrows,
 * since a junction with one visible leg would read as a stray corner.
 */
function collectFSGroup(
  pc: DepPaintContext,
  targetId: string,
  tgt: DepScreenNode,
  group: readonly TaskLink[],
  pendingPaths: PendingPath[],
  pendingJunctions: PendingJunction[],
): void {
  let selectedGroup = pc.selectedTaskIds.has(targetId);
  const validPreds: { link: TaskLink; src: DepScreenNode }[] = [];
  if (group.length >= 2) {
    for (const link of group) {
      const src = pc.getScreen(link.sourceId);
      if (!src) continue;
      validPreds.push({ link, src });
      if (pc.selectedTaskIds.has(link.sourceId)) selectedGroup = true;
    }
  }

  if (validPreds.length < 2) {
    for (const link of group) {
      const src = pc.getScreen(link.sourceId);
      if (src) pushSingleFS(pc, link, src, pendingPaths);
    }
    return;
  }
  pushMergeJunction(pc, targetId, tgt, validPreds, selectedGroup, pendingPaths, pendingJunctions);
}

/** Endpoint X positions and Bézier control offsets for a non-FS link type. */
function nonFSGeometry(
  type: TaskLink['type'],
  src: DepScreenNode,
  tgt: DepScreenNode,
): { x1: number; x2: number; cx1: number; cx2: number } {
  switch (type) {
    case 'SS':
      return { x1: src.barLeft, x2: tgt.barLeft, cx1: src.barLeft - 40, cx2: tgt.barLeft - 40 };
    case 'FF':
      return { x1: src.barRight, x2: tgt.barRight, cx1: src.barRight + 40, cx2: tgt.barRight + 40 };
    default:
      return { x1: src.barLeft, x2: tgt.barRight, cx1: src.barLeft - 40, cx2: tgt.barRight + 40 };
  }
}

/**
 * SS / FF / SF — cubic Bézier. Skipped from hop detection (Bézier-vs-Manhattan
 * crossings are out of scope for Rule 15 v1), hence no `rows` span.
 *
 * #4087: `nonFSLinks` is a flat, unfiltered list, so a long-span SS/FF/SF
 * link whose both endpoints are far from the visible band used to call
 * `getScreen` twice before its own `offScreen` test ever ran. The row-span
 * reject below is the same allocation-free check `collectFSPaths` applies
 * (`nodes.get(...).rowIndex` against the visible band ± the #3769 margin)
 * — a link whose span doesn't overlap the band at all is skipped before any
 * screen-space projection; `offScreen`'s pixel-based test still runs after
 * for everything the row check lets through, since a span that merely
 * overlaps in row-space can still resolve off-canvas in pixel-space (e.g.
 * horizontal scroll).
 */
function collectNonFSPaths(
  pc: DepPaintContext,
  nonFSLinks: readonly TaskLink[],
  nodes: ReadonlyMap<string, DepNode>,
  visibleFirstRow: number,
  visibleLastRow: number,
  pendingPaths: PendingPath[],
): void {
  const lo = visibleFirstRow - TARGET_ROW_MARGIN;
  const hi = visibleLastRow + TARGET_ROW_MARGIN;
  for (const link of nonFSLinks) {
    // #4087: same allocation-free row-span reject as `collectFSPaths` — read
    // raw row indices off `nodes` and skip before ever calling `getScreen`
    // (which `pushSingleFS`'s pixel-based `offScreen` test below still
    // needs for the links this reject lets through).
    const srcNode = nodes.get(link.sourceId);
    const tgtNode = nodes.get(link.targetId);
    if (!srcNode || !tgtNode) continue;
    const rowMin = Math.min(srcNode.rowIndex, tgtNode.rowIndex);
    const rowMax = Math.max(srcNode.rowIndex, tgtNode.rowIndex);
    if (rowMax < lo || rowMin > hi) continue;
    if (!pc.linkDrawn(link)) continue;

    const src = pc.getScreen(link.sourceId);
    const tgt = pc.getScreen(link.targetId);
    if (!src || !tgt) continue;
    const srcY = pc.rowY(src.rowIndex);
    const tgtY = pc.rowY(tgt.rowIndex);
    const { x1, x2, cx1, cx2 } = nonFSGeometry(link.type, src, tgt);
    if (offScreen(x1, x2, srcY, tgtY, pc.cpWidth, pc.cpHeight)) continue;

    const isSelected =
      pc.selectedTaskIds.has(link.sourceId) || pc.selectedTaskIds.has(link.targetId);
    const role = arrowRole(link.sourceId, link.targetId, pc.hoverChain);
    const { stroke, lineWidth, alpha } = arrowPen(
      isSelected,
      role,
      pc.effectiveDriving(link),
      pc.isCriticalLink(link),
    );
    pendingPaths.push({
      pts: [
        { x: x1, y: srcY },
        { x: x2, y: tgtY },
      ],
      stroke,
      lineWidth,
      alpha,
      lineDash: linkDash(link),
      arrowhead: { tipX: x2, tipY: tgtY, angle: Math.atan2(0, x2 - cx2) },
      bezier: { cx1, cx2 },
    });
  }
}

/** Junction halos + dots — drawn last so they sit above every endcap and trunk start. */
function paintMergeJunctions(
  ctx: CanvasRenderingContext2D,
  pendingJunctions: PendingJunction[],
): void {
  for (const j of pendingJunctions) {
    ctx.save();
    ctx.fillStyle = _palette.surface;
    ctx.beginPath();
    ctx.arc(j.x, j.y, MERGE_HALO_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = j.stroke;
    ctx.beginPath();
    ctx.arc(j.x, j.y, MERGE_DOT_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    if (j.bundled > 0) {
      ctx.font = canvasFont();
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      const x = j.x - MERGE_HALO_RADIUS - 2;
      strokeLabelHalo(ctx, `×${j.bundled}`, x, j.y);
      ctx.fillStyle = _palette.textSecondary;
      ctx.fillText(`×${j.bundled}`, x, j.y);
    }
    ctx.restore();
  }
}

/**
 * Paint a cached {@link DependencyLayout} at the current scroll offset. This is
 * the per-scroll-frame hot path: it re-projects the cached canvas-origin
 * geometry by scroll and re-routes only the on-screen arrows. Obstacle and halo
 * lookups query `barByRow` over each arrow's row span (exact — findBlockingBar
 * and the halo cut only ever touch bars whose rows overlap the path) intersected
 * with `visibleRowRange` (#3769), so the cost no longer scales with a long-span
 * arrow's row distance, only with the visible band — leaving
 * O(visible_rows + visible_links + visible_links²) with the O(N) setup
 * amortized to `prepareDependencyLayout`.
 *
 * `visibleRowRange` defaults to the layout's full row extent (no truncation) —
 * callers that don't virtualize (tests, {@link drawDependencyArrows}) get the
 * exact pre-#3769 behavior. The real hot path ({@link GanttEngineImpl}) passes
 * its already-computed `_visibleRange()` (with the same overscan the bars layer
 * itself paints against), so a bar dropped from the obstacle/halo scan here is
 * always a bar `_paintAllBars` also does not paint this frame.
 */
export function paintDependencyLayout(
  ctx: CanvasRenderingContext2D,
  layout: DependencyLayout,
  scrollLeft: number,
  scrollTop: number,
  selectedTaskIds: ReadonlySet<string> = EMPTY_SELECTION,
  hoverChain: DepArrowHoverChain | null = null,
  visibleRowRange?: { firstRow: number; lastRow: number },
  onlyChainLinkIds: ReadonlySet<string> | null = null,
  thinning: LinkThinning | null = null,
): void {
  // #4087: reset every per-frame test-only counter before the `empty` early
  // return, not after — an empty-layout frame (e.g. every link just got
  // deleted) must not leave the PREVIOUS frame's counts sitting around for
  // a test (or a future caller) to read as if they were current.
  _lastObstacleBoxCount = 0;
  _lastPendingPathCount = 0;
  _lastPendingJunctionCount = 0;
  _lastFSGroupsEvaluated = 0;
  resetLabelPlacement();
  if (layout.empty) return;
  const visibleFirstRow = visibleRowRange?.firstRow ?? 0;
  const visibleLastRow = visibleRowRange?.lastRow ?? layout.barByRow.length - 1;
  const pc = makeDepPaintContext(
    ctx,
    layout,
    scrollLeft,
    scrollTop,
    selectedTaskIds,
    hoverChain,
    visibleFirstRow,
    visibleLastRow,
    { onlyChainLinkIds, thinning },
  );

  // PHASE 1 — collect every drawable path without stroking. The collect-then-draw
  // pattern is required for Rule 15 Type A bridge hops: every Manhattan segment must
  // be known before orthogonal crossings can be detected and lift order decided.
  const pendingPaths: PendingPath[] = [];
  const pendingJunctions: PendingJunction[] = [];
  collectFSPaths(
    pc,
    layout.fsByTarget,
    layout.nodes,
    visibleFirstRow,
    visibleLastRow,
    pendingPaths,
    pendingJunctions,
  );
  collectNonFSPaths(
    pc,
    layout.nonFSLinks,
    layout.nodes,
    visibleFirstRow,
    visibleLastRow,
    pendingPaths,
  );
  // #4087: the path-count budget — the falsification line for the fix above.
  // Captured right after collection, before hop detection/stroking add nothing
  // further to either array.
  _lastPendingPathCount = pendingPaths.length;
  // Critical links (L5) paint over the others (L4). The sort is stable, and without
  // `criticalAtRest` no path is critical, so v1's order does not change.
  if (_chartOptions.criticalAtRest) {
    const layer = (p: PendingPath): number => (p.stroke === _palette.barCritical ? 1 : 0);
    pendingPaths.sort((a, b) => layer(a) - layer(b));
  }
  _lastPendingJunctionCount = pendingJunctions.length;
  collectLabelKeepouts(pendingPaths, scrollTop);

  // PHASE 2 — Rule 15 Type A: detect every orthogonal crossing across the full set of
  // Manhattan paths. Horizontal segments go OVER vertical by convention (Rule 15.4).
  const hopsByPath = detectHops(pendingPaths);

  // PHASE 3a — cut a white "channel" halo across every bar body any path segment
  // overlaps. A separate pass before any stroke, so two arrows crossing inside the
  // same bar don't have the second halo erase the first's stroke.
  for (const p of pendingPaths) {
    // Bézier (SS/FF/SF) paths get no halo (drawSegmentHalos no-ops on them) and carry
    // no row span — skip without a bar lookup. Manhattan paths query only the bars in
    // their row band (#1000) instead of every bar on the chart.
    if (p.rows) drawSegmentHalos(ctx, p, pc.screenBarsInRows(p.rows.min, p.rows.max));
  }

  // PHASE 3b — stroke every path, lifting horizontal segments over crossings.
  for (let i = 0; i < pendingPaths.length; i++) {
    drawPathWithHops(ctx, pendingPaths[i], hopsByPath.get(i));
  }

  // PHASE 4 — junctions last, on top of every line endcap and the trunk's start.
  paintMergeJunctions(ctx, pendingJunctions);
}

/**
 * Draw dependency arrows in one shot (prepare + paint). Retained for callers and
 * tests that pass tasks/links directly; the engine's hot scroll path instead
 * caches a {@link DependencyLayout} via `prepareDependencyLayout` and calls
 * `paintDependencyLayout` per frame so the O(N) prepare runs only on data change.
 */
export function drawDependencyArrows(
  ctx: CanvasRenderingContext2D,
  tasks: Task[],
  links: TaskLink[],
  scales: GanttScaleData,
  scrollLeft: number,
  scrollTop: number,
  selectedTaskIds: ReadonlySet<string> = EMPTY_SELECTION,
  hoverChain: DepArrowHoverChain | null = null,
): void {
  paintDependencyLayout(
    ctx,
    prepareDependencyLayout(tasks, links, scales),
    scrollLeft,
    scrollTop,
    selectedTaskIds,
    hoverChain,
  );
}

const EMPTY_SELECTION: ReadonlySet<string> = new Set();

// Hover-chain arrow colors (#475). Constant across light/dark — both colors
// were measured ≥ 3.06:1 against light AND dark surfaces (WCAG 1.4.11 spec
// floor for non-text components), so a single value works in both modes.
const CHAIN_ARROW_PREDECESSOR = '#60A5FA'; // blue — flows into hovered task
const CHAIN_ARROW_SUCCESSOR = '#34D399'; // green — flows out of hovered task
const CHAIN_ARROW_DIM_ALPHA = 0.2; // non-chain arrows fade to 20% of the charcoal default
// Non-driving links (#2095) recede: thinner and ~55% contrast of the charcoal
// default, so the driving chain — the links that actually control successor dates
// — reads as the strong line through a dense graph. Weight/alpha only, never a new
// color (rule 73: arrow color carries no semantics).
const NON_DRIVING_ARROW_ALPHA = 0.55;
const NON_DRIVING_ARROW_WIDTH = 1.5;
const DRIVING_ARROW_WIDTH = 2;

type ArrowRole = 'predecessor' | 'successor' | 'dim' | 'normal';

function arrowRole(
  sourceId: string,
  targetId: string,
  chain: DepArrowHoverChain | null,
): ArrowRole {
  if (!chain) return 'normal';
  const { hoveredId, predecessors, successors } = chain;
  // Predecessor chain: both endpoints in predecessors ∪ {hoveredId}.
  const sourceInPred = sourceId === hoveredId || predecessors.has(sourceId);
  const targetInPred = targetId === hoveredId || predecessors.has(targetId);
  if (sourceInPred && targetInPred) return 'predecessor';
  // Successor chain: both endpoints in successors ∪ {hoveredId}.
  const sourceInSucc = sourceId === hoveredId || successors.has(sourceId);
  const targetInSucc = targetId === hoveredId || successors.has(targetId);
  if (sourceInSucc && targetInSucc) return 'successor';
  return 'dim';
}

/**
 * Pen settings (stroke color + line width + alpha) for an arrow.
 *
 * Critical-path arrows do NOT change color on v1 — critical state is conveyed by the
 * bar's frame (rule 73), not the connector. Issue #466 gap analysis P0-1. Under shell
 * v2 at rest (`criticalLink`), a link whose two ends are both critical draws solid
 * critical-red, so the path reads as one connected line (#5106).
 *
 * Hover-chain (#475): when a chain is supplied, in-chain arrows recolor to
 * blue (predecessors) or green (successors); out-of-chain arrows dim to 20%.
 * Explicit selection still wins so a selected arrow stays prominent.
 *
 * Driving hierarchy (#2095): applies ONLY to the resting `normal` role — a
 * non-driving link renders thinner and at reduced contrast so the driving chain
 * stands out. Selection and hover-chain roles are interrogation states and keep
 * precedence untouched. `isDriving` defaults true so callers that don't supply it
 * (the merge trunk, whose driving status is ambiguous) render at full weight.
 */
function arrowPen(
  isSelected: boolean,
  role: ArrowRole = 'normal',
  isDriving = true,
  criticalLink = false,
): { stroke: string; lineWidth: number; alpha: number } {
  if (isSelected) return { stroke: _palette.selectionRing, lineWidth: 2.5, alpha: 1 };
  if (role === 'predecessor') return { stroke: CHAIN_ARROW_PREDECESSOR, lineWidth: 2, alpha: 1 };
  if (role === 'successor') return { stroke: CHAIN_ARROW_SUCCESSOR, lineWidth: 2, alpha: 1 };
  if (role === 'dim')
    return { stroke: _palette.arrowNormal, lineWidth: 2, alpha: CHAIN_ARROW_DIM_ALPHA };
  if (criticalLink)
    return { stroke: _palette.barCritical, lineWidth: DRIVING_ARROW_WIDTH, alpha: 1 };
  if (!isDriving)
    return {
      stroke: _palette.arrowNormal,
      lineWidth: NON_DRIVING_ARROW_WIDTH,
      alpha: NON_DRIVING_ARROW_ALPHA,
    };
  return { stroke: _palette.arrowNormal, lineWidth: DRIVING_ARROW_WIDTH, alpha: 1 };
}

/**
 * Dash pattern for cross-project dependency edges (ADR-0182, issue 1118).
 *
 * A cross-project edge is drawn DASHED (charcoal, like every other connector —
 * ADR-0063 rule 73: arrow color carries no semantics; only the dash does) so a
 * cross-program handoff reads as a distinct kind of edge without colliding with
 * the red-critical bars or the blue/green hover-chain pens. Within-project edges
 * stay solid. The arrowhead is filled, so it stays solid either way.
 */
const CROSS_PROJECT_DASH = [6, 4];

/** Dots, distinct from the cross-project dash: proposed, not yet binding (ADR-0120 D2). */
const PENDING_LINK_DASH = [2, 3];

/** Dash pattern for a link, or undefined for a solid within-project edge. */
function linkDash(link: TaskLink): number[] | undefined {
  if (link.pending) return PENDING_LINK_DASH;
  return link.crossProject ? CROSS_PROJECT_DASH : undefined;
}

/** RoutingBox for a task entry in the taskMap. */
function boxFor(
  entry: { barLeft: number; barRight: number; isMilestone: boolean },
  rowCenterY: number,
  milestoneHalfDiag: number,
): RoutingBox {
  const halfH = entry.isMilestone ? milestoneHalfDiag : BAR_HEIGHT / 2;
  return {
    x: entry.barLeft,
    y: rowCenterY - halfH,
    width: entry.barRight - entry.barLeft,
    height: halfH * 2,
  };
}

/** Off-screen cull for a single arrow span. */
function offScreen(
  x1: number,
  x2: number,
  y1: number,
  y2: number,
  cpWidth: number,
  cpHeight: number,
): boolean {
  return (
    (x1 < -10 && x2 < -10) ||
    (x1 > cpWidth + 10 && x2 > cpWidth + 10) ||
    (y1 < -10 && y2 < -10) ||
    (y1 > cpHeight + 10 && y2 > cpHeight + 10)
  );
}

// ---------------------------------------------------------------------------
// Draw: interaction layer
// ---------------------------------------------------------------------------

/**
 * Draw a translucent drag shadow bar at the given canvas x position.
 * Rendered on canvas-interaction; cleared between frames (rule 59).
 */
export function drawDragShadow(
  ctx: CanvasRenderingContext2D,
  task: Task,
  canvasX: number,
  rowIndex: number,
  scales: GanttScaleData,
): void {
  const duration = parseUTCDate(task.finish).getTime() - parseUTCDate(task.start).getTime();
  const barWidth = Math.max(2, duration * scales.pxPerMs);
  const barTop = rowIndex * ROW_HEIGHT + CHART_HEADER_HEIGHT + BAR_TOP_OFFSET;

  ctx.save();
  ctx.fillStyle = _palette.ghostFill;
  ctx.strokeStyle = _palette.ghostBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(canvasX, barTop, barWidth, BAR_HEIGHT, 3);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * Draw the resize handle indicator: a 1px vertical line at barRight - 4,
 * full bar height, using textSecondary color.
 *
 * Rendered on canvas-interaction; WCAG 1.4.11 compliant (rule 85).
 */
export function drawResizeIndicator(
  ctx: CanvasRenderingContext2D,
  barRight: number,
  barTop: number,
): void {
  const x = barRight - 4;
  ctx.save();
  ctx.strokeStyle = _palette.textSecondary;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x + 0.5, barTop);
  ctx.lineTo(x + 0.5, barTop + BAR_HEIGHT);
  ctx.stroke();
  ctx.restore();
}

export interface LinkPreviewParams {
  /** Origin (viewport coords) — the source bar's finish-edge midpoint. */
  originX: number;
  originY: number;
  /** Current pointer / snapped endpoint (viewport coords). */
  endX: number;
  endY: number;
  /**
   * True when the pointer is over a valid target bar: the line snaps to the
   * target's start edge and flips DASHED → SOLID (a committed-looking edge).
   */
  snapped: boolean;
  /** Valid-target bar rect (viewport coords) to ring, or null when unsnapped. */
  targetRing: { left: number; top: number; width: number; height: number } | null;
}

/**
 * Draw the drag-to-link preview on the canvas-interaction layer (#1666, rule
 * 59). All coordinates are viewport-relative — the caller has already applied
 * scrollLeft/scrollTop. brand-primary (`linkPreview`) stroke at 1.5px: DASHED
 * `[4,3]` while hunting, SOLID once snapped to a valid target, with a small
 * filled arrowhead at the endpoint and (when snapped) a 2px ring around the
 * target bar. WCAG 1.4.11-compliant against both surfaces (sage vs. surface).
 */
export function drawLinkPreview(ctx: CanvasRenderingContext2D, params: LinkPreviewParams): void {
  const { originX, originY, endX, endY, snapped, targetRing } = params;
  const stroke = _palette.linkPreview;

  ctx.save();

  // Valid-target ring — drawn on the interaction layer so the bar paint is
  // never mutated (rule 83 keeps selection state on the bars layer; this is a
  // transient gesture cue, not selection).
  if (snapped && targetRing) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.roundRect(
      targetRing.left,
      targetRing.top,
      Math.max(2, targetRing.width),
      targetRing.height,
      3,
    );
    ctx.stroke();
  }

  // Preview line.
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.5;
  ctx.setLineDash(snapped ? [] : [4, 3]);
  ctx.beginPath();
  ctx.moveTo(originX, originY);
  ctx.lineTo(endX, endY);
  ctx.stroke();

  // Filled arrowhead at the endpoint, aligned with the line direction.
  const angle = Math.atan2(endY - originY, endX - originX);
  const headLen = 7;
  const headHalf = 3.5;
  ctx.setLineDash([]);
  ctx.fillStyle = stroke;
  ctx.beginPath();
  ctx.moveTo(endX, endY);
  ctx.lineTo(
    endX - headLen * Math.cos(angle) + headHalf * Math.sin(angle),
    endY - headLen * Math.sin(angle) - headHalf * Math.cos(angle),
  );
  ctx.lineTo(
    endX - headLen * Math.cos(angle) - headHalf * Math.sin(angle),
    endY - headLen * Math.sin(angle) + headHalf * Math.cos(angle),
  );
  ctx.closePath();
  ctx.fill();

  ctx.restore();
}
