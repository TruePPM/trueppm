import { describe, expect, it } from 'vitest';
import { EMPTY_PROFILE, FIELDS_BY_KIND, fieldErrors, profileBody, tileKind } from './resourceKind';

const FULL = {
  throughput: '12',
  concurrency: '3',
  review_hours_per_day: '2',
  review_minutes_per_unit: '15',
  reviewer: 'r1',
  usage_ceiling: '5000',
  usage_ceiling_unit: 'tokens',
  agent: 'a1',
} as const;

describe('kind to fields', () => {
  it('draws no profile input for a person', () => {
    expect(FIELDS_BY_KIND.person).toEqual([]);
    expect(profileBody('person', FULL)).toEqual({});
    expect(tileKind('person')).toBeNull();
  });

  it('sends every field for an AI agent', () => {
    expect(profileBody('ai_agent', FULL)).toEqual({
      throughput: '12',
      concurrency: 3,
      review_hours_per_day: '2',
      review_minutes_per_unit: '15',
      reviewer: 'r1',
      usage_ceiling: 5000,
      usage_ceiling_unit: 'tokens',
      agent: 'a1',
    });
  });

  it('never sends an agent for a machine, nor a ceiling for a crew', () => {
    expect(profileBody('machine', FULL)).not.toHaveProperty('agent');
    expect(profileBody('machine', FULL)).toHaveProperty('usage_ceiling', 5000);
    const crew = profileBody('crew', FULL);
    expect(crew).not.toHaveProperty('agent');
    expect(crew).not.toHaveProperty('usage_ceiling');
    expect(crew).not.toHaveProperty('usage_ceiling_unit');
  });

  it('leaves empty inputs out of a create', () => {
    expect(profileBody('crew', EMPTY_PROFILE)).toEqual({ concurrency: 1 });
  });

  it('keeps zero review minutes, which states that no review is needed', () => {
    expect(profileBody('crew', { ...EMPTY_PROFILE, review_minutes_per_unit: '0' })).toHaveProperty(
      'review_minutes_per_unit',
      '0',
    );
  });

  it('on an edit sends only changes, so a value not shown to the caller is not erased', () => {
    const stored = { ...EMPTY_PROFILE, throughput: '12' };
    expect(profileBody('ai_agent', stored, stored)).toEqual({});
    expect(profileBody('ai_agent', { ...stored, throughput: '' }, stored)).toEqual({
      throughput: null,
    });
  });
});

describe('fieldErrors', () => {
  it('reads field messages and skips the machine code', () => {
    expect(fieldErrors({ concurrency: ['Required.'], code: 'concurrency_required' })).toEqual({
      concurrency: 'Required.',
    });
    expect(fieldErrors('<html>')).toEqual({});
  });
});
