/**
 * The containment line is the only drawn depth cue on the Schedule outline
 * (#3262), so its contrast is pinned: at least 3:1 (WCAG 1.4.11's non-text
 * figure) in light and dark, on every row background the marks are drawn over.
 *
 * The classes are read off the rendered marks and the values off `globals.css`,
 * so fading a class or retuning a token both fail here.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DepthGuides, PhaseBandEdge } from './RowContainmentChrome';

const here = dirname(fileURLToPath(import.meta.url));
const globals = readFileSync(resolve(here, '../../styles/globals.css'), 'utf8');

type Rgb = [number, number, number];

/** The nth declaration of a token: 0 is the light scope, 1 the dark one. */
function token(name: string, scope: 0 | 1): Rgb {
  const found = [...globals.matchAll(new RegExp(`--${name}:\\s+(\\d+) (\\d+) (\\d+);`, 'g'))];
  expect(found.length).toBeGreaterThan(scope);
  const [, r, g, b] = found[scope];
  return [Number(r), Number(g), Number(b)];
}

const mix = (fg: Rgb, alpha: number, bg: Rgb): Rgb => [
  fg[0] * alpha + bg[0] * (1 - alpha),
  fg[1] * alpha + bg[1] * (1 - alpha),
  fg[2] * alpha + bg[2] * (1 - alpha),
];

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Every wash a resting, phase, selected or hovered outline row can carry. */
function rowBackgrounds(scope: 0 | 1): [string, Rgb][] {
  const surface = token('neutral-surface', scope);
  const brand = token('brand-primary', scope);
  // `--chrome-row-hover` is 4% black in light and 5% white in dark.
  const hover = (bg: Rgb): Rgb =>
    scope === 0 ? mix([0, 0, 0], 0.04, bg) : mix([255, 255, 255], 0.05, bg);
  const phase = mix(brand, 0.045, surface);
  return [
    ['resting', surface],
    ['phase', phase],
    ['selected', mix(brand, 0.1, surface)],
    ['hovered', hover(surface)],
    ['hovered phase', hover(phase)],
  ];
}

/** Resolve a mark's `bg-<token>/<alpha>` class. */
function fill(el: Element): { name: string; alpha: number } {
  const match = /(?:^|\s)bg-([a-z-]+)\/(\d+)(?:\s|$)/.exec(el.className);
  expect(match).not.toBeNull();
  return { name: match![1], alpha: Number(match![2]) / 100 };
}

function guideFill() {
  const { container } = render(<DepthGuides level={2} />);
  return fill(container.querySelector('[data-depth]')!);
}

function edgeFill() {
  render(<PhaseBandEdge level={1} />);
  return fill(screen.getByTestId('phase-band-edge'));
}

describe.each([
  ['depth guide', guideFill],
  ['phase band edge', edgeFill],
])('%s contrast', (_label, read) => {
  it.each([
    ['light', 0],
    ['dark', 1],
  ] as const)('clears 3:1 on every row background in %s', (_theme, scope) => {
    const { name, alpha } = read();
    const ink = token(name, scope);
    for (const [background, bg] of rowBackgrounds(scope)) {
      expect(contrast(mix(ink, alpha, bg), bg), background).toBeGreaterThanOrEqual(3);
    }
  });
});
