/**
 * Real-browser tap-target measurement shared by the specs that assert a `::before`
 * pad (#4966). A pseudo-element is invisible to `boundingBox()`, so the extent is
 * found by walking `elementFromPoint` outward from the control.
 */
import type { Locator } from '@playwright/test';

export interface Extent {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
  box: { x: number; y: number; w: number; h: number };
}

/** Effective hit extent of `target`, scanned from its centre line outward. */
export async function measure(target: Locator, max = 40): Promise<Extent> {
  return target.evaluate((el, maxPx) => {
    const r = el.getBoundingClientRect();
    const hits = (x: number, y: number) => {
      const h = document.elementFromPoint(x, y);
      return !!h && (h === el || el.contains(h));
    };
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const scan = (dx: number, dy: number, edgeX: number, edgeY: number) => {
      let n = 0;
      while (n < maxPx && hits(edgeX + dx * (n + 1), edgeY + dy * (n + 1))) n++;
      return n;
    };
    const left = scan(-1, 0, r.left, cy);
    const right = scan(1, 0, r.right - 1, cy);
    const top = scan(0, -1, cx, r.top);
    const bottom = scan(0, 1, cx, r.bottom - 1);
    return {
      left,
      right,
      top,
      bottom,
      width: r.width + left + right,
      height: r.height + top + bottom,
      box: { x: r.x, y: r.y, w: r.width, h: r.height },
    };
  }, max);
}
