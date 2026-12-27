import { describe, expect, it } from 'vitest';
import {
  deliveryModeGroups,
  governanceClassGroups,
} from './taskClassificationDefaults';

describe('governanceClassGroups', () => {
  it('WATERFALL puts gated first, flow/hybrid de-emphasized', () => {
    expect(governanceClassGroups('WATERFALL')).toEqual({
      primary: ['gated'],
      other: ['flow', 'hybrid'],
    });
  });

  it('AGILE puts flow first, gated/hybrid de-emphasized', () => {
    expect(governanceClassGroups('AGILE')).toEqual({
      primary: ['flow'],
      other: ['gated', 'hybrid'],
    });
  });

  it('HYBRID renders the flat, ungrouped list', () => {
    expect(governanceClassGroups('HYBRID')).toBeNull();
  });
});

describe('deliveryModeGroups', () => {
  it('WATERFALL puts waterfall first; scrum/kanban/milestone de-emphasized', () => {
    expect(deliveryModeGroups('WATERFALL')).toEqual({
      primary: ['waterfall'],
      other: ['scrum', 'kanban', 'milestone'],
    });
  });

  it('AGILE puts both scrum and kanban first (a board-cadence choice, not a mismatch)', () => {
    expect(deliveryModeGroups('AGILE')).toEqual({
      primary: ['scrum', 'kanban'],
      other: ['waterfall', 'milestone'],
    });
  });

  it('HYBRID renders the flat, ungrouped list', () => {
    expect(deliveryModeGroups('HYBRID')).toBeNull();
  });
});
