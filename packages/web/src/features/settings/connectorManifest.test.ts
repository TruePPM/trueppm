import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { CONNECTORS, type Connector } from './connectorManifest';

const ROADMAP = readFileSync(
  join(process.cwd(), '../website/src/content/docs/overview/roadmap.md'),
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

describe('connector manifest vs. roadmap (#1623)', () => {
  const versions = roadmapVersions(ROADMAP);

  it('agrees with the published roadmap on every connector', () => {
    expect(drifted(CONNECTORS, versions)).toEqual([]);
  });

  it('flags a planned connector whose version shipped, and an unknown version', () => {
    const base = { description: '', issues: [] as number[], status: 'planned' as const };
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
