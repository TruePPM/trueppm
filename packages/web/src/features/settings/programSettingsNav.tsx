import type { ReactNode } from 'react';
import type { SettingsNavGroup } from './SettingsShell';
import {
  FolderIcon,
  ResourcesIcon,
  BarChartIcon,
  SprintIcon,
  RiskIcon,
  SettingsIcon,
  WarningIcon,
  CalendarIcon,
  LockIcon,
  PaperclipIcon,
  AgentIcon,
  PlugIcon,
} from '@/components/Icons';

function NavIcon({ children }: { children: ReactNode }) {
  return (
    <span className="w-4 h-4 inline-flex items-center justify-center shrink-0">{children}</span>
  );
}

/**
 * The program settings rail (issue 2425).
 *
 * Lifted out of the component so the glyph-uniqueness invariant can be asserted
 * directly on the data. A repeated glyph inside one group is negative information:
 * it teaches the eye to stop scanning the column, which costs the rows whose icon
 * does mean something.
 */
export function buildProgramSettingsNav(): SettingsNavGroup[] {
  return [
    // Common: what the program is, which projects are in it, who can see it and which
    // days count. The rest is a policy or report with a working default (Advanced).
    {
      label: 'Common',
      items: [
        {
          id: 'general',
          label: 'General',
          keywords: 'name description code program',
          icon: (
            <NavIcon>
              <SettingsIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'projects',
          label: 'Projects',
          keywords: 'member projects add remove grouping',
          icon: (
            <NavIcon>
              <FolderIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'access',
          label: 'Access',
          keywords: 'members permissions roles visibility rbac',
          icon: (
            <NavIcon>
              <LockIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'calendar',
          label: 'Working calendar',
          keywords: 'holidays working days hours timezone',
          icon: (
            <NavIcon>
              <CalendarIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
      ],
    },
    {
      label: 'Program',
      tier: 'advanced',
      items: [
        {
          id: 'stakeholders',
          label: 'External stakeholders',
          keywords: 'sponsors contacts external people governance',
          icon: (
            <NavIcon>
              <ResourcesIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'rollup',
          label: 'Rollup KPIs',
          keywords: 'metrics kpi aggregate health dashboard indicators',
          icon: (
            <NavIcon>
              <BarChartIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'cadence',
          label: 'Cadence',
          keywords:
            'rhythm sync meetings frequency schedule reporting weekly email digest recipients',
          icon: (
            <NavIcon>
              <SprintIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'risk',
          label: 'Risk policy',
          keywords: 'raid threshold monte carlo confidence appetite',
          icon: (
            <NavIcon>
              <RiskIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
      ],
    },
    {
      label: 'Configuration',
      tier: 'advanced',
      items: [
        {
          id: 'attachments',
          label: 'Attachments',
          keywords: 'files uploads storage size limit',
          icon: (
            <NavIcon>
              <PaperclipIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'agents',
          label: 'Agents',
          keywords: 'ai agent mcp llm assistant read access opt out consent privacy',
          icon: (
            <NavIcon>
              <AgentIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
        {
          id: 'integrations',
          label: 'Integrations',
          keywords: 'jira gitlab connect external source',
          icon: (
            <NavIcon>
              <PlugIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
      ],
    },
    {
      label: 'Danger',
      tier: 'advanced',
      items: [
        {
          id: 'lifecycle',
          label: 'Archive / Close',
          keywords: 'archive close delete complete status',
          icon: (
            <NavIcon>
              <WarningIcon aria-hidden="true" />
            </NavIcon>
          ),
        },
      ],
    },
  ];
}
