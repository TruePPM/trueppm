/**
 * The Integrations connector catalog (#1623). Each connector states its status and
 * milestone once, here. `connectorManifest.test.ts` binds both to the published
 * roadmap: a `planned` connector whose version has moved under "Shipped" fails, so
 * the card cannot keep saying "Coming soon" about it, and so does one that its
 * milestone's section no longer names.
 */

interface ConnectorBase {
  name: string;
  description: string;
  /** The roadmap version (`0.X`) it shipped in, or is planned for. */
  milestone: string;
}

/** A shipped connector, optionally pointing to where the capability lives. */
export interface ShippedConnector extends ConnectorBase {
  status: 'shipped';
  /**
   * Where to go to use it. `external` links open the published docs site in a
   * new tab (rule 212 — never an in-app docs route); in-app links route
   * within the SPA. Omitted when the capability has no destination of its own
   * (the cloud-file preview lives on the task, so linking anywhere is wrong).
   */
  link?: { label: string; href: string; external: boolean };
  /**
   * The capability is configured per project only. The program view omits it:
   * advertising a connector on a page that offers no way to set it up is a
   * dead end (#3254).
   */
  projectOnly?: boolean;
}

/** A connector still on the roadmap, with its tracking issue(s). */
export interface PlannedConnector extends ConnectorBase {
  status: 'planned';
  issues: number[];
  /** Words the roadmap's `### 0.X` section for `milestone` uses to name this connector. */
  roadmapTerm: string;
}

export type Connector = ShippedConnector | PlannedConnector;

export const CONNECTORS: readonly Connector[] = [
  {
    status: 'shipped',
    milestone: '0.2',
    name: 'Inbound Jira / Linear / GitHub task-sync',
    // Direction matters and this line had it backwards for two audits running
    // (#2882): the endpoint is PUSH-only. The operator mints a project API token
    // and their tracker POSTs to /projects/{id}/task-sync/ — TruePPM never reaches
    // out, fetches, or polls anything. "Pull … into this project" described a
    // capability that does not exist and sent operators looking for a Connect
    // button. Keep the verb on the tracker, not on us.
    description:
      'Let your tracker push issues and status changes into a project with a project API token.',
    link: {
      label: 'Set-up guide',
      href: 'https://docs.trueppm.com/features/inbound-task-sync',
      external: true,
    },
  },
  {
    projectOnly: true,
    status: 'shipped',
    milestone: '0.3',
    name: 'Git-event card automation (GitHub / GitLab)',
    description:
      'Point a repository webhook at a project and a linked pull/merge request moves its card to Review, then Complete.',
    link: {
      label: 'Set-up guide',
      href: 'https://docs.trueppm.com/administration/git-event-automation',
      external: true,
    },
  },
  {
    status: 'shipped',
    milestone: '0.2',
    name: 'Personal connected accounts',
    description: 'Per-user credentials for connectors that authenticate as you.',
    link: {
      label: 'Manage accounts',
      href: '/me/settings/connected-accounts',
      external: false,
    },
  },
  {
    status: 'shipped',
    milestone: '0.3',
    name: 'Drive / Box / Dropbox URL preview',
    description: 'Paste a cloud-file link on any task for an inline preview — no account needed.',
  },
  {
    status: 'planned',
    name: 'Calendar export (Google Calendar / Outlook)',
    description: 'Publish milestones and deadlines to your team calendar.',
    issues: [570],
    milestone: '0.6',
    roadmapTerm: 'calendar export',
  },
  {
    status: 'planned',
    name: 'Zoom / Meet / Teams meeting links on milestones',
    description: 'Attach meeting links directly to schedule milestones.',
    issues: [572],
    milestone: '0.6',
    roadmapTerm: 'meeting links',
  },
];
