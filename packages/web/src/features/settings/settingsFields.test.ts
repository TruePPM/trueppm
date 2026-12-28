/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import { buildProgramSettingsNav } from './programSettingsNav';
import { buildProjectSettingsNav } from './projectSettingsNav';
import {
  SETTINGS_FIELDS,
  settingsFieldHref,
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

/** Does `text` render this label as a field anchor (or feed the object that does)? */
function rendersAnchor(text: string, label: string): boolean {
  const literal = [`label="${label}"`, `data-settings-field="${label}"`];
  // Dynamic anchors: `label={s.label}`, `RULE_LABEL[rule].title`, `AREA_LABEL[key]`.
  const table = [`label: '${label}'`, `title: '${label}'`, `: '${label}',`];
  return [...literal, ...table].some((needle) => text.includes(needle));
}

/** Literal `FieldRow` labels that are deliberately not searchable (conditional on saved state). */
const UNLISTED = new Set([
  'Host',
  'Port',
  'Username',
  'Region',
  'SMTP username',
  'Client address check',
  'Your address, as limited',
  'Immediate peer',
  'X-Forwarded-For',
  'TRUEPPM_NUM_PROXIES',
  // Rendered only for a hosted workspace that has one, so search cannot promise it.
  'Subdomain',
  // Project Budget: rendered for Admins only, so search cannot promise them to
  // everyone. The section's own keywords still find the page.
  'Budget',
  'Actual cost',
  'Currency',
  'Who sees cost',
  'Show cost on share links',
]);

describe('settings field registry (#2324)', () => {
  it('every row still matches an anchor in its source file', () => {
    const rotten = SETTINGS_FIELDS.filter((f) => !rendersAnchor(source(f.source), f.label));
    expect(rotten.map((f) => `${f.source}: ${f.label}`)).toEqual([]);
  });

  it('every literal FieldRow label is registered or deliberately unlisted', () => {
    const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.tsx') && !f.includes('.test.') && !f.endsWith('SsoProviderPanel.tsx'),
    );
    const registered = new Set(SETTINGS_FIELDS.map((f) => f.label));
    const missing = files.flatMap((file) =>
      [...source(file).matchAll(/<FieldRow\s+(?:key=\{[^}]*\}\s+)?label="([^"]+)"/g)]
        .map((m) => m[1])
        .filter((label) => !registered.has(label) && !UNLISTED.has(label))
        .map((label) => `${file}: ${label}`),
    );
    expect(missing).toEqual([]);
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
      }).flatMap((g) => g.items.map((i) => i.id)),
      program: buildProgramSettingsNav().flatMap((g) => g.items.map((i) => i.id)),
    };
    const orphans = SETTINGS_FIELDS.filter((f) => !rails[f.scope].includes(f.section));
    expect(orphans.map((f) => `${f.scope}/${f.section}: ${f.label}`)).toEqual([]);
  });

  it('withholds a section the rail does not show, and agile-only fields without agile', () => {
    expect(settingsFieldsFor('project', 'attachments', new Set(['template-divergence']))).toEqual([]);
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
