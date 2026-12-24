import type { ProjectTemplatePreview, ProjectTemplatePreviewTask } from '@/api/types';
import type { ProjectTemplate } from '@/hooks/useProjectTemplates';

/** Test data for the first-project stage, in the API's real shapes. */
export function templateRow(patch: Partial<ProjectTemplate> = {}): ProjectTemplate {
  const row: ProjectTemplate = {
    id: 'tpl-1',
    name: 'Construction schedule',
    description: 'Permits to handover.',
    source_kind: 'community',
    provenance: 'Community',
    origin: 'trueppm',
    carries: ['structure', 'dependencies'],
    methodology: 'WATERFALL',
    task_count: 3,
    version: 2,
    program: null,
    published_at: '2026-12-01T00:00:00Z',
    ...patch,
  };
  return {
    ...row,
    counts: patch.counts ?? {
      task_count: row.task_count,
      phase_count: 1,
      gate_count: 0,
      milestone_count: 1,
      dependency_count: 1,
      three_point_count: 0,
      methodology: row.methodology,
      carries: row.carries,
    },
  };
}

export function previewTask(
  patch: Partial<ProjectTemplatePreviewTask> = {},
): ProjectTemplatePreviewTask {
  return {
    id: 'row-1',
    name: 'Pour footings',
    kind: 'task',
    wbs_path: '1.1',
    depth: 1,
    duration: 5,
    optimistic_duration: null,
    most_likely_duration: null,
    pessimistic_duration: null,
    early_start: '2027-01-04',
    early_finish: '2027-01-08',
    milestone_at_day_end: false,
    total_float: 0,
    is_critical: true,
    ...patch,
  };
}

/** What a bundled starter returns: single durations, so a finish date and no percentiles. */
export function templatePreview(
  patch: Partial<ProjectTemplatePreview> = {},
): ProjectTemplatePreview {
  return {
    template: 'tpl-1',
    template_version: 2,
    start: '2027-01-04',
    status_date: '2026-12-24',
    calendar: { id: null, name: null, source: 'system_default' },
    cpm_finish: '2027-01-15',
    cpm_finish_at_day_start: false,
    p50: null,
    p80: null,
    p95: null,
    p50_at_day_start: null,
    p80_at_day_start: null,
    p95_at_day_start: null,
    delta_vs_cpm: { p50: null, p80: null, p95: null },
    n_simulations: null,
    forecast_diagnostic: {
      deterministic: true,
      reason: 'no_estimates',
      tasks_total: 2,
      tasks_with_variance: 0,
      tasks_pending_approval: 0,
      agile_tasks_without_velocity: 0,
      tasks_estimates_below_plan: 0,
    },
    tasks: [
      previewTask({
        id: 'row-0',
        name: 'Foundations',
        kind: 'phase',
        depth: 0,
        wbs_path: '1',
        duration: 10,
        early_finish: '2027-01-15',
        is_critical: false,
        total_float: null,
      }),
      previewTask(),
      previewTask({
        id: 'row-2',
        name: 'Order steel',
        early_start: '2027-01-06',
        early_finish: '2027-01-07',
        duration: 2,
        is_critical: false,
        total_float: 3,
      }),
    ],
    warnings: [],
    ...patch,
  };
}
