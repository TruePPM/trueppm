import { describe, expect, it } from 'vitest';
import type { Program } from '@/api/types';
import type { Project } from '@/types';
import type { ProgramRollup } from '@/features/programs/ProgramOverviewPage';
import {
  chooseProgram,
  forecastHeroState,
  projectRows,
  projectSprints,
  slipCard,
} from './programHomeModel';

const rollup = (kpi: unknown, extra: Partial<ProgramRollup> = {}): ProgramRollup =>
  ({
    aggregation_policy: 'worst',
    policy_available: true,
    project_count: 2,
    program_health: 'on_track',
    kpis: { p80_completion: kpi },
    ...extra,
  }) as ProgramRollup;

describe('forecastHeroState', () => {
  it('error wins over a stale payload; loading while no data', () => {
    expect(
      forecastHeroState({ data: undefined, isLoading: false, error: new Error('x') }).kind,
    ).toBe('error');
    expect(forecastHeroState({ data: undefined, isLoading: true, error: null }).kind).toBe(
      'loading',
    );
  });
  it('ready carries the server date, as_of, driver and definition verbatim', () => {
    const s = forecastHeroState({
      data: rollup(
        {
          available: true,
          value: '2026-12-07',
          as_of: '2026-11-20T09:12:00Z',
          driver_project_id: 'p-1',
          projects_without_forecast: 1,
        },
        { definitions: { p80_completion: 'The server sentence.' } },
      ),
      isLoading: false,
      error: null,
    });
    expect(s).toEqual({
      kind: 'ready',
      p80: '2026-12-07',
      asOf: '2026-11-20T09:12:00Z',
      definition: 'The server sentence.',
      driverProjectId: 'p-1',
      projectsWithoutForecast: 1,
      projectsWithStaleForecast: 0,
      staleLine: null,
    });
  });
  it('carries the stale forecasts the P80 still counts, by name (#2408)', () => {
    const s = forecastHeroState({
      data: rollup(
        { available: true, value: '2026-12-07', projects_with_stale_forecast_ids: ['p-1'] },
        { projects: [{ id: 'p-1', name: 'Atlas' }] as ProgramRollup['projects'] },
      ),
      isLoading: false,
      error: null,
    });
    expect(s).toMatchObject({
      projectsWithStaleForecast: 1,
      staleLine:
        '1 forecast is out of date (Atlas); the program P80 still counts it until it is rerun.',
    });
  });
  it('reads `forecast` when the p80_completion KPI is disabled', () => {
    const s = forecastHeroState({
      data: {
        ...rollup(undefined, {
          forecast: { available: true, value: '2026-12-07', driver_project_id: 'p-2' },
        }),
        kpis: {},
      } as ProgramRollup,
      isLoading: false,
      error: null,
    });
    expect(s).toMatchObject({ kind: 'ready', p80: '2026-12-07', driverProjectId: 'p-2' });
  });
  it('a null value carries its reason; an unavailable kpi says no forecast', () => {
    const none = forecastHeroState({
      data: rollup({ available: true, value: null, reason: 'no_forecast' }),
      isLoading: false,
      error: null,
    });
    expect(none).toEqual({ kind: 'none', reason: 'No project has a forecast yet' });
    expect(
      forecastHeroState({
        data: rollup({ available: false, reason: 'no_montecarlo_store' }),
        isLoading: false,
        error: null,
      }).kind,
    ).toBe('none');
    expect(
      forecastHeroState({ data: { ...rollup(undefined), kpis: {} }, isLoading: false, error: null })
        .kind,
    ).toBe('none');
  });
});

describe('chooseProgram', () => {
  const ps = [{ id: 'a' }, { id: 'b' }] as Program[];
  it('honors a choice that still exists, else the first listed, else null', () => {
    expect(chooseProgram(ps, 'b')?.id).toBe('b');
    expect(chooseProgram(ps, 'gone')?.id).toBe('a');
    expect(chooseProgram(ps, null)?.id).toBe('a');
    expect(chooseProgram([], null)).toBeNull();
    expect(chooseProgram(undefined, null)).toBeNull();
  });
});

describe('slipCard', () => {
  it('reads the server delta; a null delta says nothing', () => {
    expect(slipCard({ p80DeltaVsCommitmentDays: 2 })).toEqual({ kind: 'past', days: 2 });
    expect(slipCard({ p80DeltaVsCommitmentDays: -3 })).toEqual({ kind: 'within', days: 3 });
    expect(slipCard({ p80DeltaVsCommitmentDays: 0 })).toEqual({ kind: 'within', days: 0 });
    expect(slipCard({ p80DeltaVsCommitmentDays: null })).toEqual({ kind: 'none' });
    expect(slipCard(undefined)).toEqual({ kind: 'none' });
  });
});

describe('projectRows', () => {
  it('joins health by id, keeps server order, and leaves a missing band null', () => {
    const projects = [
      { id: '1', name: 'Atlas', atRiskCount: 2, overdueCount: 0 },
      { id: '2', name: 'Ledger' },
    ] as Project[];
    const rows = projectRows(projects, [
      {
        id: '1',
        name: 'Atlas',
        healthBand: 'at_risk',
        healthBandSource: 'derived',
        atRiskCount: 2,
        criticalCount: 0,
      },
    ]);
    expect(rows.map((r) => [r.name, r.health, r.atRisk, r.overdue])).toEqual([
      ['Atlas', 'At risk', 2, 0],
      ['Ledger', null, null, null],
    ]);
    expect(projectRows(undefined, undefined)).toEqual([]);
  });
});

describe('projectSprints', () => {
  const on = () => false;
  const boardOff = (path: string) => path.includes('/board');
  const project = { id: 'p1', name: 'Atlas', code: 'ATL', myRole: 300 } as unknown as Project;
  const running = {
    id: 's1',
    name: 'Sprint 7',
    goal: ' Ship checkout ',
    finishDate: '2026-06-18',
    daysLeft: 3,
    endedNotClosed: false,
    addedAfterStart: 2,
    pendingAdditions: 1,
  };
  const state = (patch: Partial<typeof running> = {}, iterationLabel = 'Sprint') => ({
    iterationLabel,
    activeSprints: [{ ...running, ...patch }],
  });
  const first = (...args: Parameters<typeof projectSprints>) => {
    const got = projectSprints(...args);
    if (got?.kind !== 'running') throw new Error(`expected a running sprint, got ${got?.kind}`);
    return got.items[0];
  };

  it('states goal, time left and additions, and links to that sprint on the Board', () => {
    expect(first(project, state(), on)).toEqual({
      id: 's1',
      title: 'Sprint 7',
      timing: '3 days left',
      overdue: false,
      scope: ['2 items added after start', '1 item waiting to be accepted'],
      goal: 'Ship checkout',
      to: '/projects/ATL/board?sprint=s1',
    });
  });

  it.each([
    [{ daysLeft: 1 }, '1 day left', false],
    [{ daysLeft: 0 }, 'last day', false],
    [{ daysLeft: null, endedNotClosed: true }, 'ended Jun 18, still open', true],
  ])('words the time left for %o', (patch, timing, overdue) => {
    expect(first(project, state(patch as Partial<typeof running>), on)).toMatchObject({
      timing,
      overdue,
    });
  });

  it('says when nothing was added, and names a renamed iteration', () => {
    const item = first(
      project,
      state({ name: 'Checkout push', addedAfterStart: 0, pendingAdditions: 0 }, 'PI'),
      on,
    );
    expect(item.scope).toEqual(['nothing added after start']);
    expect(item.title).toBe('PI: Checkout push');
  });

  it('keeps every active sprint and never picks one', () => {
    const two = { iterationLabel: 'Sprint', activeSprints: [running, { ...running, id: 's2' }] };
    const got = projectSprints(project, two, on);
    expect(got?.kind === 'running' && got.items.map((i) => i.id)).toEqual(['s1', 's2']);
  });

  it('tells none running, no sprints at all, and not loaded apart', () => {
    const idle = { iterationLabel: 'Cycle', activeSprints: [] };
    expect(projectSprints(project, idle, on)).toMatchObject({
      kind: 'none',
      label: { lower: 'cycle' },
      to: '/projects/ATL/board',
    });
    expect(projectSprints(project, null, on)).toBeNull();
    expect(projectSprints(project, undefined, on)).toBeNull();
  });

  it('never links to a Board that is turned off, and drops "none running" with it', () => {
    expect(first(project, state(), boardOff).to).toBeNull();
    expect(
      projectSprints(project, { iterationLabel: 'Sprint', activeSprints: [] }, boardOff),
    ).toBeNull();
  });

  it('says a project the reader is not on keeps its sprint to members', () => {
    const closed = { ...project, myRole: null, effectiveMethodology: 'AGILE' } as Project;
    expect(projectSprints(closed, undefined, on)?.kind).toBe('not_member');
    expect(
      projectSprints({ ...closed, effectiveMethodology: 'WATERFALL' }, undefined, on),
    ).toBeNull();
  });

  it('adds nothing to a table that did not ask (the executive home)', () => {
    const health = [
      {
        id: 'p1',
        name: 'Atlas',
        healthBand: 'at_risk' as const,
        healthBandSource: 'derived' as const,
        atRiskCount: 0,
        criticalCount: 0,
        sprintState: state(),
      },
    ];
    expect(projectRows([project], health)[0].sprints).toBeNull();
    expect(projectRows([project], health, { isPathOff: on })[0].sprints?.kind).toBe('running');
    // Not read yet: silence, not "none running".
    expect(projectRows([project], undefined, { isPathOff: on })[0].sprints).toBeNull();
  });
});
