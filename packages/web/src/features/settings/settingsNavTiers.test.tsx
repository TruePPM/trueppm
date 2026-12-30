import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildProjectSettingsMemberNav,
  buildProjectSettingsNav,
  TEAM_WORKFLOW_SECTION_ID,
} from './projectSettingsNav';
import { buildProgramSettingsNav } from './programSettingsNav';
import { SettingsSection, SettingsShell, type SettingsNavGroup } from './SettingsShell';
import { buildWorkspaceNavGroups } from './workspace/workspaceNav';

vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: vi.fn(() => 'lg') }));
import { useBreakpoint } from '@/hooks/useBreakpoint';

/** The Common / Advanced split of the settings rail (#3718, rule 509). */

const RAILS = {
  project: buildProjectSettingsNav({
    showTeamTab: true,
    iterationSingular: 'Sprint',
    canExportSchedule: true,
  }),
  program: buildProgramSettingsNav(),
  workspace: buildWorkspaceNavGroups({ linked: false }),
};
const PAGES = {
  project: 'ProjectSettingsPage.tsx',
  program: 'ProgramSettingsPage.tsx',
  workspace: 'workspace/WorkspaceSettingsPage.tsx',
};

const ids = (groups: SettingsNavGroup[]) => groups.flatMap((g) => g.items.map((i) => i.id));
const commonIds = (groups: SettingsNavGroup[]) => ids(groups.filter((g) => g.tier !== 'advanced'));

/** Section ids in the order the page source renders them (last shell in the file). */
function renderedSectionIds(page: string): string[] {
  const source = readFileSync(resolve(import.meta.dirname, page), 'utf8');
  const body = source.slice(source.lastIndexOf('<SettingsShell'));
  return [...body.matchAll(/<SettingsSection id=(?:"([\w-]+)"|\{(\w+)\})/g)].map((m) => {
    if (m[1]) return m[1];
    expect(m[2]).toBe('TEAM_WORKFLOW_SECTION_ID');
    return TEAM_WORKFLOW_SECTION_ID;
  });
}

describe('settings nav tiers', () => {
  it('keeps the Common lists short', () => {
    expect(commonIds(RAILS.project)).toEqual([
      'general',
      'access',
      TEAM_WORKFLOW_SECTION_ID,
      'team',
      'calendars',
      'labels',
    ]);
    expect(commonIds(RAILS.program)).toEqual(['general', 'projects', 'access', 'calendar']);
    expect(commonIds(RAILS.workspace)).toEqual([
      'general',
      'members',
      'methodology',
      'calendar',
      'email',
    ]);
  });

  it.each(['project', 'program', 'workspace'] as const)(
    'renders the %s page sections in rail order, with every Advanced group last',
    (scope) => {
      const groups = RAILS[scope];
      const firstAdvanced = groups.findIndex((g) => g.tier === 'advanced');
      expect(firstAdvanced).toBeGreaterThan(0);
      expect(groups.slice(firstAdvanced).every((g) => g.tier === 'advanced')).toBe(true);
      expect(renderedSectionIds(PAGES[scope])).toEqual(ids(groups));
    },
  );
});

const NAV: SettingsNavGroup[] = [
  { label: 'Common', items: [{ id: 'general', label: 'General', icon: null }] },
  {
    label: 'Configuration',
    tier: 'advanced',
    items: [
      { id: 'baselines', label: 'Baselines', icon: null, keywords: 'rebaseline' },
      { id: 'sharing', label: 'Sharing', icon: null },
    ],
  },
];

function renderShell(entry = '/projects/p1/settings', navGroups = NAV) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <SettingsShell
        scope="project"
        scopeLinks={[{ scope: 'project', label: 'Project', to: '/projects/p1/settings' }]}
        contextName="Atlas"
        navGroups={navGroups}
        exitTo="/"
        exitLabel="Home"
      >
        {ids(navGroups).map((id) => (
          <SettingsSection key={id} id={id}>
            <p>{id}</p>
          </SettingsSection>
        ))}
      </SettingsShell>
    </MemoryRouter>,
  );
}

const rail = () => screen.getByRole('navigation', { name: 'Settings sections' });
const advanced = () => within(rail()).getByRole('button', { name: /^Advanced/ });

describe('SettingsShell — Advanced disclosure', () => {
  beforeEach(() => {
    vi.mocked(useBreakpoint).mockReturnValue('lg');
    // jsdom has no scrollIntoView; deep links call it.
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('starts closed, opens on activation, and nests its groups under one heading', () => {
    renderShell();
    expect(advanced()).toHaveAttribute('aria-expanded', 'false');
    expect(within(rail()).queryByRole('button', { name: 'Baselines' })).toBeNull();

    fireEvent.click(advanced());
    expect(advanced()).toHaveAttribute('aria-expanded', 'true');
    const list = document.getElementById(advanced().getAttribute('aria-controls')!)!;
    expect(within(list).getByRole('button', { name: 'Baselines' })).toBeVisible();
    expect(within(rail()).getByRole('heading', { level: 2, name: 'Common' })).toBeVisible();
    expect(within(rail()).getByRole('heading', { level: 2, name: 'Advanced' })).toBeVisible();
    expect(within(list).getByRole('heading', { level: 3, name: 'Configuration' })).toBeVisible();
  });

  it('opens on a deep link into it and marks the row current', async () => {
    renderShell('/projects/p1/settings#sharing');
    const row = await within(rail()).findByRole('button', { name: 'Sharing' });
    expect(row).toHaveAttribute('aria-current', 'true');
    expect(advanced()).toHaveAttribute('aria-expanded', 'true');
  });

  it('never commits a closed tier naming the row it is about to unfold', async () => {
    // Watch from before the render: the bad frame is committed while the deep link resolves.
    const added: string[] = [];
    const collect = (records: MutationRecord[]) =>
      records.forEach((r) => r.addedNodes.forEach((n) => added.push(n.textContent ?? '')));
    const observer = new MutationObserver(collect);
    observer.observe(document.body, { childList: true, subtree: true });
    renderShell('/projects/p1/settings#sharing');
    await within(rail()).findByRole('button', { name: 'Sharing' });
    collect(observer.takeRecords());
    observer.disconnect();
    expect(advanced()).toHaveAttribute('aria-expanded', 'true');
    expect(added.filter((text) => text.includes('Current:'))).toEqual([]);
  });

  it('names the current section when closed by hand around it', async () => {
    renderShell('/projects/p1/settings#sharing');
    await within(rail()).findByRole('button', { name: 'Sharing' });
    fireEvent.click(advanced());
    expect(within(rail()).queryByRole('button', { name: 'Sharing' })).toBeNull();
    expect(advanced()).toHaveTextContent('Current: Sharing');
  });

  it('never folds a filter match away', () => {
    renderShell();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter settings sections' }), {
      target: { value: 'rebaseline' },
    });
    expect(within(rail()).getByRole('button', { name: 'Baselines' })).toBeVisible();
    expect(within(rail()).queryByRole('button', { name: /^Advanced/ })).toBeNull();
  });

  it('marks the row of an off-route page current, with Advanced open', () => {
    renderShell('/settings/trash', buildWorkspaceNavGroups({ linked: true }));
    expect(within(rail()).getByRole('button', { name: 'Trash' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('renders no disclosure on a rail with no advanced group', () => {
    renderShell(undefined, buildProjectSettingsMemberNav());
    expect(within(rail()).queryByRole('button', { name: /^Advanced/ })).toBeNull();
  });

  it('lists every section in the phone menu, naming the tier', () => {
    vi.mocked(useBreakpoint).mockReturnValue('sm');
    renderShell();
    const jump = screen.getByLabelText('Jump to section');
    expect(within(jump).getAllByRole('option')).toHaveLength(3);
    expect(
      within(jump).getByRole('group', { name: 'Advanced: Configuration' }),
    ).toBeInTheDocument();
  });
});
