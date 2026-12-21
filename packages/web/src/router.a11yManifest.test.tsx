import { isValidElement } from 'react';
import specSource from '../e2e/a11y.spec.ts?raw';
import { describe, it, expect } from 'vitest';
import { Navigate, type RouteObject } from 'react-router';
import { routes, RootRedirect, ProjectIndexRedirect } from './router';
import { SectionRedirect } from '@/features/settings/SectionRedirect';
import { A11Y_ROUTE_MANIFEST, isWaiver } from '../e2e/fixtures/a11y-route-manifest';

/**
 * Route-coverage guard for the axe WCAG gate (#4396).
 *
 * `e2e/a11y.spec.ts` is hand-curated, and nothing used to compare it with the router,
 * so whole families of routes (every `/me/settings/*`, the public and auth pages, most
 * workspace settings) were never scanned and the denominator was invisible. This test
 * derives the leaf routes from the real route tree and fails when one has neither a scan
 * nor a reasoned waiver in `e2e/fixtures/a11y-route-manifest.ts` — so a new route
 * cannot ship without someone choosing "scan it" or "waive it, and say why".
 *
 * Pure redirects render no UI, so they are not listed and cannot be scanned.
 */

const REDIRECT_TYPES: unknown[] = [Navigate, SectionRedirect, RootRedirect, ProjectIndexRedirect];

function isRedirect(route: RouteObject): boolean {
  return isValidElement(route.element) && REDIRECT_TYPES.includes(route.element.type);
}

/** Full path of every non-redirect leaf route, in tree order, de-duplicated. */
function leafRoutes(tree: RouteObject[], base = ''): string[] {
  const out: string[] = [];
  for (const route of tree) {
    const own = route.path ?? '';
    const full = own.startsWith('/') ? own : `${base.replace(/\/$/, '')}/${own}`.replace(/\/$/, '');
    const here = route.index || !own ? base : full;
    if (route.children?.length) {
      out.push(...leafRoutes(route.children, here));
    } else if (!isRedirect(route)) {
      out.push(here || '/');
    }
  }
  return out;
}

const LEAVES = [...new Set(leafRoutes(routes))];
const MANIFEST_ROUTES = A11Y_ROUTE_MANIFEST.map((e) => e.route);
const SPEC_SOURCE: string = specSource;

describe('a11y route manifest (#4396)', () => {
  it('derives a plausible number of leaf routes from the router', () => {
    // Guards the walker itself: an empty or tiny list would make every check below vacuous.
    expect(LEAVES.length).toBeGreaterThan(50);
    expect(LEAVES).toContain('/me/settings/general');
    expect(LEAVES).toContain('/projects/:projectId/overview');
  });

  it('has an entry (scan or waiver) for every leaf route', () => {
    const missing = LEAVES.filter((r) => !MANIFEST_ROUTES.includes(r));
    expect(
      missing,
      `Leaf route(s) with no axe scan or waiver. Add each to e2e/fixtures/a11y-route-manifest.ts ` +
        `(scan: 'table' to scan it, or { waiver: '<reason>' }): ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('has no entry for a route that no longer exists', () => {
    const stale = MANIFEST_ROUTES.filter((r) => !LEAVES.includes(r));
    expect(stale, `Manifest entries with no matching leaf route: ${stale.join(', ')}`).toEqual([]);
  });

  it('lists each route once', () => {
    const dupes = MANIFEST_ROUTES.filter((r, i) => MANIFEST_ROUTES.indexOf(r) !== i);
    expect(dupes).toEqual([]);
  });

  it('gives every waiver a reason', () => {
    for (const entry of A11Y_ROUTE_MANIFEST.filter(isWaiver)) {
      expect(entry.waiver.trim().length, entry.route).toBeGreaterThan(10);
    }
  });

  it('points every hand-written scan at a test that visits that route', () => {
    // A title match alone is not enough: retarget the test's goto and the route stays credited
    // but unscanned. Each test body (title up to the next `test(`) must goto a URL that is the
    // route, or a path-segment ancestor/descendant of it (an index that redirects, or a sub-tab).
    const segments = SPEC_SOURCE.split(/\btest\(/).slice(1);
    const toSegments = (p: string) =>
      p
        .split('?')[0]
        .replace(/\$\{[^}]+\}/g, ':p')
        .split('/')
        .filter(Boolean)
        .map((s) => (s.startsWith(':') ? ':p' : s));
    const related = (a: string[], b: string[]) => {
      const [short, long] = a.length <= b.length ? [a, b] : [b, a];
      return short.every((seg, i) => seg === long[i]);
    };
    let checked = 0;
    for (const entry of A11Y_ROUTE_MANIFEST) {
      if (isWaiver(entry) || entry.scan === 'table') continue;
      const bodies = segments.filter((seg) => seg.slice(0, seg.indexOf('async')).includes(entry.scan));
      expect(bodies.length, `${entry.route}: no test title contains "${entry.scan}"`).toBeGreaterThan(0);
      const routeSegs = toSegments(entry.route);
      const visited = bodies.flatMap((body) =>
        [...body.matchAll(/\.goto\(\s*([`'"])(.*?)\1/g)].map((m) => m[2]),
      );
      expect(
        visited.some((u) => related(toSegments(u), routeSegs)),
        `${entry.route}: test "${entry.scan}" never goto()s that route (saw: ${visited.join(', ') || 'none'})`,
      ).toBe(true);
      checked++;
    }
    expect(checked).toBe(16);
  });

  it('reports the coverage denominator', () => {
    const waived = A11Y_ROUTE_MANIFEST.filter(isWaiver).length;
    const scanned = A11Y_ROUTE_MANIFEST.length - waived;
    console.log(`a11y manifest: ${scanned}/${LEAVES.length} leaf routes scanned, ${waived} waived`);
    expect(scanned + waived).toBe(LEAVES.length);
  });
});
