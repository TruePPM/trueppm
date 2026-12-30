import { describe, expect, it } from 'vitest';
import { mapRiskDrivers } from './monteCarloDrivers';

describe('mapRiskDrivers', () => {
  it('maps every measure', () => {
    expect(
      mapRiskDrivers({
        sensitivity: [
          { task_id: 'a', index: 0.9, criticality_index: 0.7, ssi: 1.2, cruciality: null },
        ],
        criticality: [{ task_id: 'a', criticality_index: 0.7 }],
      }),
    ).toEqual({
      sensitivity: [{ taskId: 'a', index: 0.9, criticalityIndex: 0.7, ssi: 1.2, cruciality: null }],
      criticality: [{ taskId: 'a', criticalityIndex: 0.7 }],
    });
  });

  it('keeps a run that did not measure criticality apart from one where nothing was critical', () => {
    expect(mapRiskDrivers({ sensitivity: [{ task_id: 'a', index: 0.9 }] })).toEqual({
      sensitivity: [{ taskId: 'a', index: 0.9 }],
      criticality: undefined,
    });
    expect(mapRiskDrivers({ criticality: [] })).toEqual({ sensitivity: [], criticality: [] });
  });
});
