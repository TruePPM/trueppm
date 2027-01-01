import type { CSSProperties } from 'react';
import { Tooltip } from '@/components/Tooltip';
import type { DeliveryMode } from '@/types';
import { deliveryModeLabel, modePresentation, type RowMode } from '../deliveryModePresentation';
import { COLOR, COLOR_DARK } from '../engine/GanttRenderer';
import { LABELS_MAX_ROWS, LINKS_MAX_ROWS } from '../engine/ganttLayers';
import { SprintBandSwatch } from '../ScheduleLegend';
import { densityPhrase, type DensityDisclosure } from '../useScheduleDensity';

/**
 * The shell v2 Schedule legend (#4796): persistent, never folded, never behind a
 * toggle. v1 hid the key to the critical path behind a collapsed "Legend"
 * button, so the one encoding the page exists to show was the one a first-time
 * reader could not decode.
 *
 * Every entry is a swatch **plus** a word, and each swatch draws what the canvas
 * draws: the critical and near-critical marks are FRAMES around a bar whose fill
 * still shows its state, so their swatches are frames on an empty box, never a
 * fill. The two differ by line pattern (solid vs dashed) as well as hue, so they
 * stay distinguishable in grayscale (WCAG 1.4.1). Their colors are the
 * renderer's own constants (`COLOR.barCritical` / `barNearCritical` and the dark
 * palette's), passed as CSS custom properties so a palette change moves both.
 *
 * The Float column prints ▲ (critical) and ◆ (near-critical) beside the same
 * bands, and the canvas draws ◆ on near-critical bars, so the words below name
 * marks that are on screen in both places.
 *
 * `placement` is the ladder's relocation rung: the legend is information, not
 * a control, so the only concession it makes is moving into the timeline
 * header — the entries never shorten below swatch + word.
 */

export interface LegendEntry {
  key: 'critical' | 'near-critical' | 'baseline' | 'baseline-slip' | 'today';
  label: string;
  /** Tailwind classes for the swatch — asserted by the grayscale test. */
  swatch: string;
  /** Canvas colors the swatch reads through `--legend-light` / `--legend-dark`. */
  canvasColor?: { light: string; dark: string };
}

const FRAME_SWATCH =
  'h-2.5 w-5 rounded-sm border-2 bg-transparent border-[color:var(--legend-light)] dark:border-[color:var(--legend-dark)]';

export const LEGEND_ENTRIES: readonly LegendEntry[] = [
  {
    key: 'critical',
    label: 'Critical',
    swatch: `${FRAME_SWATCH} border-solid`,
    canvasColor: { light: COLOR.barCritical, dark: COLOR_DARK.barCritical },
  },
  {
    key: 'near-critical',
    label: 'Near-critical',
    swatch: `${FRAME_SWATCH} border-dashed`,
    canvasColor: { light: COLOR.barNearCritical, dark: COLOR_DARK.barNearCritical },
  },
  {
    key: 'baseline',
    label: 'Baseline',
    swatch:
      'h-1.5 w-5 rounded-sm border border-dotted border-neutral-text-secondary bg-neutral-border',
  },
  {
    key: 'baseline-slip',
    label: 'Baseline slip',
    swatch: 'h-0 w-5 border-t-2 border-solid border-neutral-text-secondary',
  },
  {
    key: 'today',
    label: 'Today',
    swatch: 'h-3 w-0.5 bg-brand-primary',
  },
];

function swatchStyle(e: LegendEntry): CSSProperties | undefined {
  if (!e.canvasColor) return undefined;
  return {
    '--legend-light': e.canvasColor.light,
    '--legend-dark': e.canvasColor.dark,
  } as CSSProperties;
}

export interface ScheduleLegendV2Props {
  placement: 'bar' | 'timeline-header';
  /** Drop the Baseline entry when no baseline is drawn — name only marks on screen. */
  baselineShown: boolean;
  /** Names a drawn non-active baseline (ADR-1756 U2). */
  baselineLabel?: string;
  /** Said in place of the Baseline entry while no listed task has an outline. */
  baselineNote?: string;
  /** A whisker, a signed label or a hollow diamond is on the chart. */
  baselineSlipShown?: boolean;
  /** The project's word for a sprint ("Sprint"), while its windows are painted behind the bars. */
  sprintWindowWord?: string | null;
  /** What the chart is not drawing because it is crowded or zoomed out; null when nothing. */
  density?: DensityDisclosure | null;
  /** What a blank Mode cell stands for, and the other modes this plan contains. */
  modes?: {
    defaultMode: DeliveryMode;
    present: RowMode[];
    /** False when the Mode column is hidden: there are no blank cells to explain. */
    blankShown?: boolean;
  };
}

/** Says when the rules apply, and the way out. The numbers are `ganttLayers.ts`'s. */
const DENSITY_HELP =
  `Above ${LINKS_MAX_ROWS} rows, or zoomed out from Day, only critical links and the selected ` +
  `item's links are drawn. Above ${LABELS_MAX_ROWS} rows, bar labels are off. ` +
  'To stop this thinning, turn on All links and labels in the More menu. Long and bundled ' +
  'links keep their short form.';

const MODE_ENTRY_CLASS =
  'min-h-6 [@media(pointer:coarse)]:min-h-11 shrink-0 whitespace-nowrap rounded-chip focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

/**
 * The mode entries: what a blank cell means, then only the modes on screen. Buttons, so
 * the toolbar's arrow keys reach each definition without adding a second tab stop.
 */
function ModeEntries({
  defaultMode,
  present,
  blankShown = true,
}: NonNullable<ScheduleLegendV2Props['modes']>) {
  const word = deliveryModeLabel(defaultMode);
  return (
    <>
      {blankShown && (
        <li data-legend="mode-default" className="flex shrink-0 items-center">
          <Tooltip
            content={`A row with no mode is ${word}, the mode new tasks in this project start in.`}
          >
            <button type="button" className={MODE_ENTRY_CLASS}>
              Blank = {word}
            </button>
          </Tooltip>
        </li>
      )}
      {present.map((mode) => {
        const { glyph, label, description } = modePresentation(mode);
        return (
          <li key={mode.kind} data-legend={`mode-${mode.kind}`} className="flex shrink-0">
            <Tooltip content={description}>
              <button type="button" className={MODE_ENTRY_CLASS}>
                <span aria-hidden="true">{glyph}</span> {label}
              </button>
            </Tooltip>
          </li>
        );
      })}
    </>
  );
}

export function ScheduleLegendV2({
  placement,
  baselineShown,
  baselineLabel,
  baselineNote,
  baselineSlipShown = false,
  sprintWindowWord,
  density,
  modes,
}: ScheduleLegendV2Props) {
  const entries = LEGEND_ENTRIES.filter(
    (e) =>
      (e.key !== 'baseline' || (baselineShown && !baselineNote)) &&
      (e.key !== 'baseline-slip' || (baselineShown && baselineSlipShown)),
  );
  return (
    <ul
      aria-label="Schedule legend"
      data-testid="schedule-legend-v2"
      data-placement={placement}
      className={
        placement === 'bar'
          ? 'flex shrink-0 items-center gap-3 text-xs text-neutral-text-secondary'
          : 'pointer-events-auto flex flex-wrap items-center gap-x-3 gap-y-1 rounded-control border border-neutral-border bg-neutral-surface/90 px-2 py-0.5 text-xs text-neutral-text-secondary'
      }
    >
      {entries.map((e) => (
        <li key={e.key} data-legend={e.key} className="flex shrink-0 items-center gap-1.5">
          <span
            aria-hidden="true"
            data-swatch
            className={`inline-block ${e.swatch}`}
            style={swatchStyle(e)}
          />
          {e.key === 'baseline' && baselineLabel ? (
            <span className="max-w-80 truncate" title={baselineLabel}>
              {baselineLabel}
            </span>
          ) : (
            <span>{e.label}</span>
          )}
        </li>
      ))}
      {baselineShown && baselineNote && (
        <li data-legend="baseline-none" className="shrink-0">
          {baselineNote}
        </li>
      )}
      {sprintWindowWord && (
        <li data-legend="sprint-window" className="flex shrink-0 items-center gap-1.5">
          <span aria-hidden="true" data-swatch className="inline-block w-5">
            <SprintBandSwatch />
          </span>
          <span>{sprintWindowWord} window</span>
        </li>
      )}
      {density && (
        <li data-legend="density" className="flex shrink-0 items-center">
          <Tooltip content={DENSITY_HELP}>
            <button type="button" className={MODE_ENTRY_CLASS}>
              {densityPhrase(density)}
            </button>
          </Tooltip>
        </li>
      )}
      {modes && <ModeEntries {...modes} />}
    </ul>
  );
}
