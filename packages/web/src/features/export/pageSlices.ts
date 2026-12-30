/**
 * Page planning for a rasterized print layout: where to cut one tall bitmap.
 */

/** A block that a page break must not cross, in source-image px. */
export interface KeepBox {
  top: number;
  height: number;
}

/**
 * Cut a tall bitmap into page bands, moving each cut up to the top of whatever block it
 * would otherwise slice through. A block over half a page is a container (or cannot be
 * kept whole), so it does not move the cut. With no boxes the bands are fixed height.
 */
export function planPageSlices(
  imgH: number,
  pageH: number,
  boxes: readonly KeepBox[],
): { offset: number; height: number }[] {
  const atomic = boxes.filter((b) => b.height <= pageH / 2);
  const slices: { offset: number; height: number }[] = [];
  let offset = 0;
  while (offset < imgH) {
    let height = Math.min(pageH, imgH - offset);
    if (offset + height < imgH) {
      let cut = offset + height;
      let crossing: KeepBox | undefined;
      while ((crossing = atomic.find((b) => b.top < cut && b.top + b.height > cut))) {
        cut = crossing.top;
      }
      if (cut > offset && cut < offset + height) height = cut - offset;
    }
    slices.push({ offset, height });
    offset += height;
  }
  return slices;
}

/** The blocks of a print surface to keep whole; a heading is kept with what follows it. */
export function keepBoxes(node: HTMLElement, ratio: number): KeepBox[] {
  const rootTop = node.getBoundingClientRect().top;
  const els = Array.from(
    node.querySelectorAll<HTMLElement>('[data-print-text], [data-print-keep]'),
  );
  return els.flatMap((el, i) => {
    const r = el.getBoundingClientRect();
    if (r.height <= 0) return [];
    const next = el.dataset.printText === 'heading' ? els[i + 1]?.getBoundingClientRect() : null;
    const bottom = next ? Math.max(r.bottom, next.bottom) : r.bottom;
    return [{ top: (r.top - rootTop) * ratio, height: (bottom - r.top) * ratio }];
  });
}
