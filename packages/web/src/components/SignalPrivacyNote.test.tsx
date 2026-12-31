import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { renderWithProviders as render } from '@/test/utils';
import { SignalPrivacyNote, signalPrivacySentence } from './SignalPrivacyNote';

describe('SignalPrivacyNote', () => {
  it('states what is withheld and why, behind a decorative padlock', () => {
    render(<SignalPrivacyNote subject="velocity" testId="note" />);
    const note = screen.getByTestId('note');
    expect(note).toHaveTextContent(
      'Velocity is team-private, hidden by this team\u2019s signal settings.',
    );
    expect(note.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('names a different subject in the same sentence', () => {
    expect(signalPrivacySentence('flow-metrics')).toBe(
      'Flow metrics are team-private, hidden by this team\u2019s signal settings.',
    );
  });

  it('has a dense chip form, with the padlock optional', () => {
    render(<SignalPrivacyNote subject="velocity" variant="chip" icon={false} testId="chip" />);
    const chip = screen.getByTestId('chip');
    expect(chip).toHaveTextContent(/^Team-private$/);
    expect(chip.querySelector('svg')).toBeNull();
  });
});

/**
 * The population gate (web rule 395(b), #3507). A surface can only state this
 * verdict after reading one of the server's suppression flags, so every file that
 * reads one must either mount the shared component or be listed below with the
 * reason it says nothing. A new reader fails here until it does one or the other.
 *
 * The health pulse has no `*_suppressed` field: its flag is `gated`, so the scan
 * matches the `.gated === true` read.
 *
 * What this cannot see: a surface that infers suppression from nulls without
 * reading a flag, a pulse reader that tests `gated` any other way (truthiness,
 * destructuring, `'gated' in`), and a second wording written beside the component in a file
 * that also mounts it. `capacity_suppressed` / `detail_suppressed` are a
 * different signal (per-person capacity) and are out of scope.
 */
const FLAG =
  /\b(velocity_suppressed|velocitySuppressed|velocityGated|flow_metrics_suppressed)\b|\.gated === true/;

/** Readers that withhold something without stating a verdict. */
const SILENT: Record<string, string> = {
  'features/board/BoardView.tsx': 'drops the WIP trend arrow',
  'features/shell/healthClusterModel.ts': 'model only; HealthCluster renders it',
  'features/sprints/export/sprintSummaryData.ts': 'model only; SprintSummaryPrintLayout renders it',
  'features/sprints/SprintForecastChips.tsx': 'drops the horizon note',
  'features/sprints/VelocitySparkline.tsx': 'renders nothing; the card states it',
};

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

/** `hooks/` declares the wire types; it renders nothing. */
const READERS = sourceFiles(SRC)
  .map((f) => f.slice(SRC.length + 1))
  .filter((f) => !f.startsWith('hooks/') && FLAG.test(readFileSync(join(SRC, f), 'utf8')));

const mounts = (f: string) => readFileSync(join(SRC, f), 'utf8').includes('<SignalPrivacyNote');

describe('every reader of a team-signal suppression flag', () => {
  it('mounts SignalPrivacyNote or is a listed silent reader', () => {
    expect(READERS.filter((f) => !(f in SILENT) && !mounts(f))).toEqual([]);
  });

  it('keeps the silent list honest', () => {
    expect(Object.keys(SILENT).filter((f) => !READERS.includes(f) || mounts(f))).toEqual([]);
  });

  it('found the known surfaces (the scan cannot pass by finding nothing)', () => {
    expect(READERS).toEqual(
      expect.arrayContaining([
        'features/board/FlowAnalyticsPanel.tsx',
        'features/board/SprintPanel.tsx',
        'features/project/SprintForecastWidget.tsx',
        'features/shell/HealthCluster.tsx',
        'features/sprints/MilestoneBridgeForecast.tsx',
        'features/sprints/MultiTeamLens.tsx',
        'features/sprints/TeamHealthPulse.tsx',
        'features/sprints/VelocityPanel.tsx',
      ]),
    );
  });
});
