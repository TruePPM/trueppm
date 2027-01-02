/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import { ME_SETTINGS_LINKS } from '@/features/me/MeSettingsSubNav';
import { ROLE_ADMIN, ROLE_MEMBER, ROLE_SCHEDULER } from '@/lib/roles';
import { buildProgramSettingsNav } from './programSettingsNav';
import { buildProjectSettingsNav } from './projectSettingsNav';
import { scanSettingsControls, scanSource, type ScannedControl } from './settingsControlScan';
import { CONTROL_EXCLUSIONS, FILE_EXCLUSIONS } from './settingsFieldExclusions';
import {
  SETTINGS_FIELDS,
  settingsFieldHref,
  settingsFieldMatches,
  settingsFieldsFor,
  type SettingsFieldScope,
} from './settingsFields';
import { buildWorkspaceNavGroups } from './workspace/workspaceNav';

const ROOT = join(process.cwd(), 'src/features/settings');
const decode = (s: string) => s.replace(/&rarr;/g, '→').replace(/&amp;/g, '&');
const source = (file: string) =>
  decode(
    readFileSync(
      file.startsWith('lib/') || file.startsWith('hooks/')
        ? join(process.cwd(), 'src', file)
        : join(ROOT, file),
      'utf8',
    ),
  );

// The retention rows are named by the server's fixed table, not by client source.
const RETENTION_LABELS = [
  ...readFileSync(
    join(process.cwd(), '../api/src/trueppm_api/apps/observability/retention.py'),
    'utf8',
  ).matchAll(/"label": "([^"]+)"/g),
].map((m) => m[1]);

/** Does `text` render this label as a field anchor (or feed the object that does)? */
function rendersAnchor(text: string, label: string): boolean {
  const literal = [`label="${label}"`, `data-settings-field="${label}"`, `title="${label}"`];
  // Dynamic anchors: `label={s.label}`, `RULE_LABEL[rule].title`, a ternary title.
  const table = [`label: '${label}'`, `title: '${label}'`, `'${label}'`];
  return [...literal, ...table].some((needle) => text.includes(needle));
}

/**
 * Anchors whose label is computed, keyed `file|{expression}`, with every registry
 * label the expression can produce. Each must be registered.
 */
const DYNAMIC_ANCHORS: Record<string, string[]> = {
  '../me/ConnectedAccountsPage.tsx|{timeSearchAnchor}': ['Show the time you log in Jira'],
  '../keys/KeySettingsRow.tsx|{label}': ['Project key', 'Program key'],
  "components/integrations/ApiTokensManager.tsx|{scope.kind === 'program' ? 'Program API tokens' : 'Inbound API tokens'}":
    ['Program API tokens', 'Inbound API tokens'],
  "components/integrations/WebhooksManager.tsx|{scope.kind === 'program' ? 'Program webhooks' : 'Outbound webhooks'}":
    ['Program webhooks', 'Outbound webhooks'],
  "project/ProjectArchivePage.tsx|{isArchived ? 'Unarchive project' : 'Archive project'}": [
    'Archive project',
  ],
  "program/ProgramArchivePage.tsx|{isClosed ? 'Reopen program' : 'Close program'}": [
    'Close program',
  ],
  'project/ProjectGuardrailsPage.tsx|{RULE_LABEL[rule].title}': [
    'Parent task in a sprint',
    'Phase in a sprint',
    'Task scheduled outside the sprint window',
    'Recurring task in a sprint',
    'Subtasks split across sprints',
  ],
  'project/ProjectVisibilityPage.tsx|{s.label}': [
    'Reports',
    'Time tracking',
    'Baselines',
    'Monte-Carlo forecast',
  ],
  'workspace/WorkspaceAreasPage.tsx|{AREA_LABEL[key]}': [
    'Agile',
    'Resources',
    'Time & cost',
    'Agents',
  ],
  'workspace/systemHealth/RetentionPurgePage.tsx|{meta.label}': [
    'Event history',
    'Task runs',
    'Webhook deliveries',
    'Import requests',
    'Sync batches',
    'Soft-deleted projects',
  ],
};

const registeredLabels = (): Set<string> => new Set(SETTINGS_FIELDS.map((f) => f.label));

/** Controls search cannot reach and that nothing explains. */
function unexplained(controls: ScannedControl[], labels = registeredLabels()): string[] {
  const covered = (c: ScannedControl) => {
    if (c.anchor === null) return false;
    const dynamic = DYNAMIC_ANCHORS[`${c.file}|${c.anchor}`];
    if (dynamic) return dynamic.every((l) => labels.has(l));
    return labels.has(decode(c.anchor));
  };
  return controls
    .filter((c) => !FILE_EXCLUSIONS[c.file] && !CONTROL_EXCLUSIONS[c.file]?.[c.name])
    .filter((c) => !covered(c))
    .map((c) => `${c.file}: ${c.name} (anchor: ${c.anchor ?? 'none'})`);
}

describe('settings field registry (#2324)', () => {
  it('every row still matches an anchor in its source file', () => {
    const rotten = SETTINGS_FIELDS.filter(
      (f) => !RETENTION_LABELS.includes(f.label) && !rendersAnchor(source(f.source), f.label),
    );
    expect(rotten.map((f) => `${f.source}: ${f.label}`)).toEqual([]);
  });

  it('registers every retention window the server serves', () => {
    expect(RETENTION_LABELS.length).toBeGreaterThan(3);
    const labels = registeredLabels();
    expect(RETENTION_LABELS.filter((l) => !labels.has(l))).toEqual([]);
  });

  it('every settings control is reachable from search or excluded with a reason', () => {
    expect(unexplained(scanSettingsControls())).toEqual([]);
  });

  it('fails when a registration is removed, so the check above is not vacuous', () => {
    const controls = scanSettingsControls();
    const without = (label: string) => new Set([...registeredLabels()].filter((l) => l !== label));
    // A literal anchor, a computed one, and an anchor on the control itself.
    for (const label of ['Run history limit', 'Webhook deliveries', 'Filter by role']) {
      expect(unexplained(controls, without(label))).not.toEqual([]);
    }
  });

  it('fails on a new control that nothing anchors', () => {
    const added = scanSource(
      'src/features/settings/project/NewPage.tsx',
      'export const A = () => <div><input aria-label="Shiny" /></div>;',
    );
    expect(unexplained(added)).toEqual(['project/NewPage.tsx: <input> Shiny (anchor: none)']);
  });

  it('sees button-based settings, not only form elements', () => {
    const added = scanSource(
      'src/features/settings/project/NewPage.tsx',
      'export const A = () => <div><button aria-pressed={x} aria-label="Shiny" /><Segmented aria-label="Mode" /><button>Go</button></div>;',
    );
    expect(unexplained(added)).toEqual([
      'project/NewPage.tsx: <button> Shiny (anchor: none)',
      'project/NewPage.tsx: <Segmented> Mode (anchor: none)',
    ]);
  });

  it('carries no exclusion for a file or control that is gone', () => {
    const controls = scanSettingsControls();
    const files = new Set(controls.map((c) => c.file));
    const names = new Set(controls.map((c) => `${c.file}|${c.name}`));
    const stale = [
      ...Object.keys(FILE_EXCLUSIONS).filter((f) => !files.has(f)),
      ...Object.entries(CONTROL_EXCLUSIONS).flatMap(([f, entries]) =>
        Object.keys(entries)
          .map((n) => `${f}|${n}`)
          .filter((key) => !names.has(key)),
      ),
    ];
    expect(stale).toEqual([]);
  });

  it('withholds a role-gated control from a lower or unknown role', () => {
    const labels = (role: number | null) =>
      settingsFieldsFor('project', 'budget', new Set(['budget']), role).map((f) => f.label);
    expect(labels(null)).toEqual([]);
    expect(labels(ROLE_SCHEDULER)).toEqual([]);
    expect(labels(ROLE_ADMIN)).toContain('Who sees cost');
  });

  it('withholds the label-create input from a caller the page does not mount it for', () => {
    const labels = (role: number | null) =>
      settingsFieldsFor('project', 'labels', new Set(['labels']), role).map((f) => f.label);
    expect(labels(null)).not.toContain('New label name');
    expect(labels(ROLE_MEMBER)).toContain('New label name');
  });

  it('finds the words the issue names', () => {
    const find = (q: string) =>
      SETTINGS_FIELDS.filter((f) => settingsFieldMatches(f, q)).map((f) => f.label);
    expect(find('max in-progress')).toContain('Column WIP limits');
    expect(find('column limit')).toContain('Column WIP limits');
    expect(find('purge schedule')).toEqual(
      expect.arrayContaining(['Purge schedule', 'Frequency', 'Time of day']),
    );
    expect(find('retention days')).toContain('Retention windows');
  });

  it('does not offer the Subdomain row, which most installs do not render', () => {
    expect(SETTINGS_FIELDS.map((f) => f.label)).not.toContain('Subdomain');
  });

  it('every row names a section its scope rail really has', () => {
    const rails: Record<SettingsFieldScope, string[]> = {
      workspace: buildWorkspaceNavGroups({ linked: false }).flatMap((g) =>
        g.items.map((i) => i.id),
      ),
      project: buildProjectSettingsNav({
        showTeamTab: true,
        iterationSingular: 'Sprint',
        canExportSchedule: true,
      }).flatMap((g) => g.items.map((i) => i.id)),
      program: buildProgramSettingsNav().flatMap((g) => g.items.map((i) => i.id)),
      personal: ME_SETTINGS_LINKS.map((l) => l.to.slice(l.to.lastIndexOf('/') + 1)),
    };
    const orphans = SETTINGS_FIELDS.filter((f) => !rails[f.scope].includes(f.section));
    expect(orphans.map((f) => `${f.scope}/${f.section}: ${f.label}`)).toEqual([]);
  });

  it('withholds a section the rail does not show, and agile-only fields without agile', () => {
    expect(settingsFieldsFor('project', 'attachments', new Set(['template-divergence']))).toEqual(
      [],
    );
    const labels = (ids: string[]) =>
      settingsFieldsFor('project', 'general', new Set(ids)).map((f) => f.label);
    expect(labels(['general'])).not.toContain('Iteration terminology');
    expect(labels(['general', 'team'])).toContain('Iteration terminology');
  });

  it('builds a field href that keeps the section hash', () => {
    expect(settingsFieldHref('/settings#retention', 'Purge schedule')).toBe(
      '/settings?field=Purge%20schedule#retention',
    );
  });
});
