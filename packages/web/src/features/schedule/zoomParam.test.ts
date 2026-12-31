import { describe, expect, it } from 'vitest';
import { MAX_PX_PER_DAY, MIN_PX_PER_DAY } from './engine';
import { parseZoomParam } from './zoomParam';

describe('parseZoomParam', () => {
  it('accepts a value inside the zoom range and rejects everything else', () => {
    expect(parseZoomParam(String(MIN_PX_PER_DAY))).toBe(MIN_PX_PER_DAY);
    expect(parseZoomParam(String(MAX_PX_PER_DAY * 2))).toBeNull();
    for (const raw of [null, '', 'week', '-4']) expect(parseZoomParam(raw)).toBeNull();
  });
});
