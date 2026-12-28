/**
 * Where a WAI-ARIA grid's focus goes for a key, or null when the key is not a grid key.
 * The one key map for the load grids (`LoadHeatMap`, `HeatGrid13`): arrows move one
 * cell, Home/End the row's ends (the grid's corners with Ctrl), PageUp/PageDown the
 * column's ends. The result is clamped to the grid. `firstCol` is the leftmost column the
 * arrows reach: -1 where a row header is focusable. Home still lands on column 0.
 */
export function gridMove(
  key: string,
  ctrl: boolean,
  [r, c]: readonly [number, number],
  [rows, cols]: readonly [number, number],
  firstCol = 0,
): [number, number] | null {
  const moves: Record<string, [number, number]> = {
    ArrowRight: [r, c + 1],
    ArrowLeft: [r, c - 1],
    ArrowDown: [r + 1, c],
    ArrowUp: [r - 1, c],
    Home: ctrl ? [0, 0] : [r, 0],
    End: ctrl ? [rows - 1, cols - 1] : [r, cols - 1],
    PageDown: [rows - 1, c],
    PageUp: [0, c],
  };
  const to = moves[key];
  if (!to) return null;
  return [Math.max(0, Math.min(rows - 1, to[0])), Math.max(firstCol, Math.min(cols - 1, to[1]))];
}
