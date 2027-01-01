import { describe, expect, it } from 'vitest';
import { createdProjectDestination } from './createdProjectDestination';

describe('createdProjectDestination', () => {
  it('lands on Overview when no intent is given', () => {
    expect(createdProjectDestination('p1')).toBe('/projects/p1/overview');
  });

  it('lands on Overview for an intent that asks for nothing (empty object)', () => {
    // The import way's non-CSV fallthrough. Blank no longer reaches here — it
    // carries its own flag (#3311) — so this pins the genuine default.
    expect(createdProjectDestination('p1', {})).toBe('/projects/p1/overview');
  });

  // #3311. The Blank card promised "straight into the outline" from the day the
  // Start sheet shipped; this function returned Overview from the day it was
  // introduced, one day apart. These pin the two together.
  it('lands a blank WATERFALL project on the Schedule outline (#3311)', () => {
    expect(createdProjectDestination('p1', { blank: true, methodology: 'WATERFALL' })).toBe(
      '/projects/p1/schedule',
    );
  });

  it('lands a blank HYBRID project on the Schedule outline (#3311)', () => {
    expect(createdProjectDestination('p1', { blank: true, methodology: 'HYBRID' })).toBe(
      '/projects/p1/schedule',
    );
  });

  it('lands a blank AGILE project on the product backlog, not the hidden Schedule', () => {
    // methodologyTabs.ts hides the Schedule for AGILE and an undated one is only
    // an empty state pointing elsewhere (#2619) — routing there would trade a
    // wrong landing for a dead end.
    expect(createdProjectDestination('p1', { blank: true, methodology: 'AGILE' })).toBe(
      '/projects/p1/product-backlog',
    );
  });

  it('does not mark a blank backlog as seeding', () => {
    // `?templateApplication=` tells ProductBacklogPage an empty backlog may still be
    // filling from a template apply. Nothing is being applied on a blank create, so
    // the genuine empty state is the correct and only honest one.
    expect(createdProjectDestination('p1', { blank: true, methodology: 'AGILE' })).not.toContain(
      'templateApplication',
    );
  });

  it('prefers the CSV wizard over the blank landing if both were somehow set', () => {
    expect(
      createdProjectDestination('p1', { importCsv: true, blank: true, methodology: 'WATERFALL' }),
    ).toBe('/projects/p1/schedule?import=csv');
  });

  it('opens the CSV import wizard on the Schedule when importCsv is set', () => {
    expect(createdProjectDestination('p1', { importCsv: true })).toBe(
      '/projects/p1/schedule?import=csv',
    );
  });

  it('lands an AGILE template application on the board with the application id (#3422, #5650)', () => {
    // The board, because the backlog lists only stories and a template writes tasks.
    // The id is what lets the landing read the apply's REAL terminal status. The
    // `?seeding=1` flag this replaced was fixed at navigation time and could not
    // carry a failure the server wrote later, so a failed apply went silent.
    expect(
      createdProjectDestination('p1', {
        templateApplied: true,
        methodology: 'AGILE',
        templateApplicationId: 'app-agile',
      }),
    ).toBe('/projects/p1/board?templateApplication=app-agile');
  });

  it('lands an AGILE template whose dispatch failed on the plain backlog, not a seeding one', () => {
    // No id means the 202 never came — the sheet already toasted the refusal and
    // there is nothing to poll. A skeleton here could only ever time out, so the
    // genuinely empty backlog is the honest landing (same as `blank`).
    const url = createdProjectDestination('p1', { templateApplied: true, methodology: 'AGILE' });
    expect(url).toBe('/projects/p1/product-backlog');
    expect(url).not.toContain('seeding');
  });

  it('never emits the retired ?seeding=1 flag (#3422)', () => {
    // `ProductBacklogPage` no longer reads it; a stale emitter would land a user on
    // a backlog that treats the flag as noise and shows no seeding state at all.
    const intents = [
      { templateApplied: true, methodology: 'AGILE' as const },
      { templateApplied: true, methodology: 'AGILE' as const, templateApplicationId: 'x' },
      { blank: true, methodology: 'AGILE' as const },
    ];
    for (const intent of intents) {
      expect(createdProjectDestination('p1', intent)).not.toContain('seeding');
    }
  });

  it('lands a WATERFALL template application on the seeded Schedule (#2731)', () => {
    expect(
      createdProjectDestination('p1', {
        templateApplied: true,
        methodology: 'WATERFALL',
        templateApplicationId: 'app-1',
      }),
    ).toBe('/projects/p1/schedule?templateApplication=app-1');
  });

  it('lands a HYBRID template application on the seeded Schedule (#2731)', () => {
    expect(
      createdProjectDestination('p1', {
        templateApplied: true,
        methodology: 'HYBRID',
        templateApplicationId: 'app-2',
      }),
    ).toBe('/projects/p1/schedule?templateApplication=app-2');
  });

  it('falls back to Overview when the apply dispatch failed and left no id to poll', () => {
    // `templateApplied` without `templateApplicationId` is the 202-never-resolved
    // case: landing on the seed banner would show a poll that can never complete.
    expect(
      createdProjectDestination('p1', { templateApplied: true, methodology: 'WATERFALL' }),
    ).toBe('/projects/p1/overview');
  });

  it('keeps an AGILE template off the Schedule even when an application id is present', () => {
    // The two seeded landings are gated on methodology, not on which field is set —
    // an agile template must not be routed to the schedule seed banner.
    expect(
      createdProjectDestination('p1', {
        templateApplied: true,
        methodology: 'AGILE',
        templateApplicationId: 'app-3',
      }),
    ).toBe('/projects/p1/board?templateApplication=app-3');
  });

  it('does not route to the backlog when methodology is AGILE but no template was applied', () => {
    expect(createdProjectDestination('p1', { methodology: 'AGILE' })).toBe('/projects/p1/overview');
  });

  it('prefers importCsv over a template-applied agile landing if both were somehow set', () => {
    expect(
      createdProjectDestination('p1', {
        importCsv: true,
        templateApplied: true,
        methodology: 'AGILE',
      }),
    ).toBe('/projects/p1/schedule?import=csv');
  });
});
