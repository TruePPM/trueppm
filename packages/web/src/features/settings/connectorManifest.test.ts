import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { CONNECTORS, type Connector } from './connectorManifest';

const ROADMAP = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../../../website/src/content/docs/overview/roadmap.md',
  ),
  'utf8',
);

/** `0.X` → whether the roadmap lists it under "## Shipped". */
function roadmapVersions(markdown: string): Map<string, boolean> {
  const versions = new Map<string, boolean>();
  let shipped = false;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('## ')) shipped = line === '## Shipped';
    const version = /^### (\d+\.\d+)\b/.exec(line)?.[1];
    if (version) versions.set(version, shipped);
  }
  return versions;
}

function drifted(connectors: readonly Connector[], versions: Map<string, boolean>): string[] {
  return connectors
    .filter((c) => versions.get(c.milestone) !== (c.status === 'shipped'))
    .map((c) => c.name);
}

/** `0.X` → the lowercased text of its `### 0.X` section. */
function roadmapSections(markdown: string): Map<string, string> {
  const sections = new Map<string, string>();
  let version: string | undefined;
  // A generated issue title is not the roadmap promising a connector.
  const prose = markdown.replace(
    /<!-- roadmap-issues:begin [\s\S]*?<!-- roadmap-issues:end .*?-->/g,
    '',
  );
  for (const line of prose.split('\n')) {
    if (/^##+ /.test(line)) version = /^### (\d+\.\d+)\b/.exec(line)?.[1];
    if (version) sections.set(version, `${sections.get(version) ?? ''}${line.toLowerCase()}\n`);
  }
  return sections;
}

/** Planned connectors their milestone's section does not name. */
function unlisted(connectors: readonly Connector[], sections: Map<string, string>): string[] {
  return connectors
    .filter((c) => c.status === 'planned')
    .filter((c) => !sections.get(c.milestone)?.includes(c.roadmapTerm.toLowerCase()))
    .map((c) => c.name);
}

describe('connector manifest vs. roadmap (#1623)', () => {
  const versions = roadmapVersions(ROADMAP);

  it('agrees with the published roadmap on every connector', () => {
    expect(drifted(CONNECTORS, versions)).toEqual([]);
  });

  it('names every planned connector in its milestone section', () => {
    expect(unlisted(CONNECTORS, roadmapSections(ROADMAP))).toEqual([]);
  });

  it('flags a planned connector left on the old milestone after the roadmap moved it', () => {
    const moved = CONNECTORS.filter((c) => c.status === 'planned').map((c) => ({
      ...c,
      milestone: '0.5',
    }));
    expect(moved.length).toBeGreaterThan(0);
    expect(unlisted(moved, roadmapSections(ROADMAP))).toEqual(moved.map((c) => c.name));
  });

  it('flags a planned connector whose version shipped, and an unknown version', () => {
    const base = {
      description: '',
      issues: [] as number[],
      status: 'planned' as const,
      roadmapTerm: 'x',
    };
    expect(
      drifted(
        [
          { ...base, name: 'stale', milestone: '0.4' },
          { ...base, name: 'unknown', milestone: '9.9' },
        ],
        versions,
      ),
    ).toEqual(['stale', 'unknown']);
  });
});
