import { describe, expect, it } from 'vitest';
import type { SprintOutcome } from '@/hooks/useSprints';
import type { MilestoneForecast, SprintTargetMilestone } from '@/types';
import { buildMilestoneForecastData } from './milestoneForecastData';
import { buildSprintSummaryData } from './sprintSummaryData';

const WITHHELD = 'Team-private';

function outcome(over: Partial<SprintOutcome> = {}): SprintOutcome {
  return {
    sprint_id: 's1',
    name: 'Sprint 7',
    start_date: '2026-06-01',
    finish_date: '2026-06-12',
    goal: 'Ship it',
    goal_outcome: 'PARTIAL',
    outcome_recorded: true,
    commitment: {
      committed_points: 20,
      completed_points: 15,
      completion_ratio_points: 0.75,
    },
    velocity: { velocity_delta_points: 3 },
    didnt_ship: [
      {
        task_short_id: 'T-9',
        task_qualified_id: 'PLAT-T-9',
        task_title: 'Left over',
        story_points: 5,
        disposition: 'carried',
      },
    ],
    didnt_ship_summary: { carried_count: 1, carried_points: 5 },
    ...over,
  } as SprintOutcome;
}

const values = (d: ReturnType<typeof buildSprintSummaryData>) => d.cards.map((c) => c.value);

describe('buildSprintSummaryData', () => {
  it('prints the five cards and what did not ship', () => {
    const data = buildSprintSummaryData(outcome());
    expect(values(data)).toEqual(['Partial', '20 pts', '15 pts (75%)', '5 pts', '+3 pts']);
    expect(data.didntShip).toEqual([
      { id: 'PLAT-T-9', title: 'Left over', points: '5 pts', disposition: 'Carried over' },
    ]);
    expect(data.velocitySuppressed).toBe(false);
  });

  it('prints a withheld state, never a dash or zero, below the velocity audience', () => {
    const base = outcome();
    const data = buildSprintSummaryData(
      outcome({
        velocity: null,
        didnt_ship: [{ ...base.didnt_ship[0], story_points: null }],
        didnt_ship_summary: { ...base.didnt_ship_summary, carried_points: null },
      }),
    );
    expect(values(data).slice(3)).toEqual([WITHHELD, WITHHELD]);
    expect(data.didntShip[0].points).toBe('');
    expect(data.velocitySuppressed).toBe(true);
  });

  it('says why there is no list', () => {
    expect(buildSprintSummaryData(outcome({ didnt_ship: [] })).didntShipNote).toBe(
      'Everything committed shipped.',
    );
    expect(buildSprintSummaryData(outcome({ outcome_recorded: false })).didntShipNote).toMatch(
      /not recorded/,
    );
  });
});

const FORECAST: MilestoneForecast = {
  status: 'computed',
  reason: null,
  p50: '2026-07-01',
  p80: '2026-07-10',
  p80_delta_days: 9,
  confidence: 'medium',
  basis: 'velocity_band',
  as_of: '2026-06-12T00:00:00Z',
  as_of_sprint_name: 'Sprint 7',
  age_days: 1,
  is_stale: false,
  stale_reason: null,
  definition: 'How far to trust it.',
};
const milestone = (forecast?: MilestoneForecast): SprintTargetMilestone => ({
  id: 'm1',
  name: 'Beta',
  finish: '2026-07-01',
  forecast,
});

describe('buildMilestoneForecastData', () => {
  it('keeps the basis caveat beside a velocity estimate and never names it P80', () => {
    const data = buildMilestoneForecastData(milestone(FORECAST));
    expect(data.projection).toContain('(velocity estimate)');
    expect(data.projection).toContain('Jul 10, 2026');
    expect(data.milestoneDate).toBe('Jul 1, 2026');
    expect(data.delta).toBe(
      'The late end of the estimate is 9 calendar days after the milestone date.',
    );
    expect(`${data.projection} ${data.delta}`).not.toContain('P80');
  });

  it('names P80 for a simulated band and signs an early finish', () => {
    const data = buildMilestoneForecastData(
      milestone({ ...FORECAST, basis: 'monte_carlo', p80: '2026-06-30', p80_delta_days: -1 }),
    );
    expect(data.projection).toContain('P80');
    expect(data.delta).toContain('P80 is 1 calendar day before');
  });

  it('drops a delta that contradicts the two printed dates', () => {
    // Scheduled finish Friday, shown as the following Monday; P80 the Sunday between.
    const data = buildMilestoneForecastData({
      ...milestone({ ...FORECAST, p80: '2026-07-05', p80_delta_days: 2 }),
      finish: '2026-07-06',
    });
    expect(data.projection).toContain('Jul 5, 2026');
    expect(data.delta).toBeNull();
    const same = { ...FORECAST, p80: '2026-07-01', p80_delta_days: 2 };
    expect(buildMilestoneForecastData(milestone(same)).delta).toBeNull();
  });

  it('drops a delta with the right direction but the wrong day count', () => {
    // Printed dates are May 4 and May 6; the server counted 5 from the Friday finish.
    const data = buildMilestoneForecastData({
      ...milestone({ ...FORECAST, p80: '2026-05-06', p80_delta_days: 5 }),
      finish: '2026-05-04',
    });
    expect(data.delta).toBeNull();
  });

  it('gives the reason and no delta when there is no P80', () => {
    const data = buildMilestoneForecastData(
      milestone({ ...FORECAST, status: 'not_computed', reason: 'no_range', p50: null, p80: null }),
    );
    expect(data.projection).toMatch(/^No forecast: too little history/);
    expect(data.delta).toBeNull();
    expect(buildMilestoneForecastData(milestone()).projection).toBe('No forecast is available.');
  });
});
