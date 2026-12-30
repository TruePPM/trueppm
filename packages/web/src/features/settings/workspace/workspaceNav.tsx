import type { ReactNode } from 'react';
import type { SettingsNavGroup } from '../SettingsShell';
import {
  ResourcesIcon,
  WbsIcon,
  SprintIcon,
  SettingsIcon,
  WarningIcon,
  GanttIcon,
  CalendarIcon,
  FolderIcon,
  PaperclipIcon,
  InboxIcon,
  SlidersIcon,
  ClockIcon,
  AgentIcon,
} from '@/components/Icons';

/** Inline Activity icon for the System Health nav item (no lucide-react dep). */
function ActivityNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Inline trash icon for the Trash nav item. */
function RetentionNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <polyline points="3 6 5 6 21 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** Inline broadcast/signal icon for the Observability nav item — OTLP export. */
function ObservabilityNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4.93 4.93a10 10 0 0 0 0 14.14M19.07 4.93a10 10 0 0 1 0 14.14M7.76 7.76a6 6 0 0 0 0 8.48M16.24 7.76a6 6 0 0 1 0 8.48"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="2" fill="currentColor" />
    </svg>
  );
}

/** Inline shield icon for the API rate limiting nav item — abuse/DoS protection. */
function ShieldNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 2l8 3v6c0 5-3.5 8.5-8 11-4.5-2.5-8-6-8-11V5l8-3z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
    </svg>
  );
}

/** Inline lock icon for the Single sign-on nav item. */
function LockNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="11" width="18" height="11" rx="2" stroke="currentColor" strokeWidth="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function NavIcon({ children }: { children: ReactNode }) {
  return <span className="w-4 h-4 inline-flex items-center justify-center shrink-0">{children}</span>;
}

/**
 * Single source of truth for the workspace settings left rail (ADR-0146).
 *
 * The consolidated page (`/settings`) renders every section inline on one
 * scrolling page and drives the rail by scroll-spy, so its items carry NO `to`
 * (id-only — an item without a `to` is treated as inline by SettingsShell). The
 * off-route shells (System Health tools, Trash) render the same rail but must
 * navigate, so their items deep-link to the consolidated page anchor
 * `/settings#<id>`.
 *
 * The System group is now part of that same scroll surface (#2298): Observability
 * (a read-only export status and setup guide) and Retention & purge (a config
 * form) render inline, while System health
 * (a live monitoring console) and Trash (a data list) render scroll-reachable
 * landing cards that link to their full route. So EVERY item is a scroll anchor —
 * there is no `external` route-departure group any more, and the "Opens a separate
 * page" caption / divider (#2291) drops out automatically once no item is external.
 * The System group stays LAST so the scroll order (Common → Organization → Delivery →
 * Danger → System) reads top-to-bottom. Every group but Common is in the `advanced`
 * tier, which the shell folds behind one "Advanced" control.
 *
 * Keeping the three shells fed from this one builder prevents the rail from
 * drifting out of sync — the defect this replaced (#2013): the Trash and System
 * Health shells had hand-copied `NAV_GROUPS` that omitted SSO and most of the
 * Delivery group.
 *
 * @param linked `false` → inline scroll-spy rail for the consolidated page;
 *   `true` → config items deep-link back to `/settings#<id>` for off-route shells.
 */
export function buildWorkspaceNavGroups({ linked }: { linked: boolean }): SettingsNavGroup[] {
  // Config sections are inline (no `to`) on the consolidated page and deep-links
  // on the off-route shells. System Health / Trash items always navigate.
  const anchor = (slug: string): string | undefined => (linked ? `/settings#${slug}` : undefined);

  return [
    // Common: what an administrator sets before anyone else can work (the workspace,
    // its people, mail so invitations arrive, and the two defaults every new project
    // starts from). Everything else is a policy, an operator status or an occasional act.
    {
      label: 'Common',
      items: [
        { id: 'general', label: 'General',              to: anchor('general'), keywords: 'name workspace organization default view', icon: <NavIcon><SettingsIcon aria-hidden="true" /></NavIcon> },
        { id: 'members', label: 'Members',              to: anchor('members'), keywords: 'people users invite seats access', icon: <NavIcon><ResourcesIcon aria-hidden="true" /></NavIcon> },
        { id: 'methodology', label: 'Methodology defaults', to: anchor('methodology'), keywords: 'agile scrum kanban waterfall hybrid sprint iteration', icon: <NavIcon><SprintIcon aria-hidden="true" /></NavIcon> },
        { id: 'calendar',    label: 'Working calendar',     to: anchor('calendar'),    keywords: 'holidays working days hours timezone non-working', icon: <NavIcon><CalendarIcon aria-hidden="true" /></NavIcon> },
        { id: 'email',       label: 'Email & SMTP',         to: anchor('email'),       keywords: 'smtp mail sender notifications ses sendgrid outbound relay mx starttls tls host port fastmail gmail microsoft 365', icon: <NavIcon><InboxIcon aria-hidden="true" /></NavIcon> },
      ],
    },
    {
      label: 'Organization',
      tier: 'advanced',
      items: [
        { id: 'groups',  label: 'Groups & teams',       to: anchor('groups'),  keywords: 'team squad membership roster', icon: <NavIcon><WbsIcon aria-hidden="true" /></NavIcon> },
        { id: 'roles',   label: 'Roles & permissions',  to: anchor('roles'),   keywords: 'rbac access control owner admin scheduler viewer permission', icon: <NavIcon><ShieldNavIcon /></NavIcon> },
        { id: 'sso',     label: 'Single sign-on',       to: anchor('sso'),     keywords: 'sso oidc oauth saml login identity provider keycloak authentik google github idp', icon: <NavIcon><LockNavIcon /></NavIcon> },
        { id: 'agents',  label: 'Agents',               to: anchor('agents'),  keywords: 'ai agent mcp llm assistant read access opt out consent privacy', icon: <NavIcon><AgentIcon aria-hidden="true" /></NavIcon> },
        { id: 'areas',   label: 'Areas',                to: anchor('areas'),   keywords: 'area switch capability turn off hide agile resources time cost agents feature', icon: <NavIcon><SlidersIcon aria-hidden="true" /></NavIcon> },
      ],
    },
    {
      label: 'Delivery',
      tier: 'advanced',
      items: [
        { id: 'schedule',    label: 'Schedule',             to: anchor('schedule'),    keywords: 'cpm critical path dependency lag baseline gantt', icon: <NavIcon><GanttIcon aria-hidden="true" /></NavIcon> },
        { id: 'programs',    label: 'Programs',             to: anchor('programs'),    keywords: 'program defaults grouping', icon: <NavIcon><FolderIcon aria-hidden="true" /></NavIcon> },
        { id: 'attachments', label: 'Attachments',          to: anchor('attachments'), keywords: 'files uploads storage size limit', icon: <NavIcon><PaperclipIcon aria-hidden="true" /></NavIcon> },
      ],
    },
    // The "Connections" nav group (Integrations + Webhooks & API) is removed from
    // OSS per ADR-0076; the routes remain as redirect shims (see router.tsx) and
    // Enterprise re-injects this group via the slot registry.
    {
      label: 'Danger',
      tier: 'advanced',
      items: [
        { id: 'danger', label: 'Archive / Delete', to: anchor('danger'), keywords: 'delete remove archive destroy danger zone', icon: <NavIcon><WarningIcon aria-hidden="true" /></NavIcon> },
      ],
    },
    // System is now part of the consolidated scroll surface (#2298), so its items
    // are scroll anchors like every other group — NOT `external` route departures.
    // Kept LAST so the scroll order stays Common → Organization → Delivery → Danger → System.
    // On the consolidated page (linked:false) these anchor-scroll to the inline
    // Observability/Retention sections and the System-health/Trash landing cards; on
    // the off-route shells (linked:true) they deep-link back to `/settings#<id>`.
    {
      label: 'System',
      tier: 'advanced',
      items: [
        { id: 'health',        label: 'System health',     to: anchor('health'),        keywords: 'status monitoring uptime components diagnostics probe readyz healthz liveness readiness heartbeat', icon: <NavIcon><ActivityNavIcon /></NavIcon> },
        // API rate limiting (#2316) — read-only operator posture from the health
        // endpoint; grouped next to System health as the other health-backed status.
        { id: 'rate-limit',    label: 'API rate limiting', to: anchor('rate-limit'),    readOnly: true, keywords: 'throttle limit requests quota abuse 429 ratelimit rps dos', icon: <NavIcon><SlidersIcon aria-hidden="true" /></NavIcon> },
        // Observability (OTLP telemetry export) — read-only export status and setup
        // guidance (the config itself is env/Helm), rendered inline on the
        // consolidated page (#2298); still discoverable in the rail by name.
        { id: 'observability', label: 'Observability',     to: anchor('observability'), readOnly: true, keywords: 'otlp telemetry traces metrics opentelemetry otel export exporter endpoint collector grafana prometheus logs spans monitoring', icon: <NavIcon><ObservabilityNavIcon /></NavIcon> },
        { id: 'retention',     label: 'Retention & purge', to: anchor('retention'),     keywords: 'gdpr purge data retention compliance delete audit residency privacy erasure ccpa dsar', icon: <NavIcon><ClockIcon aria-hidden="true" /></NavIcon> },
        // #2392 — operator control over the in-product report-a-bug affordance.
        { id: 'feedback',      label: 'Feedback',          to: anchor('feedback'),      keywords: 'report a bug support issue tracker helpdesk contact problem', icon: <NavIcon><ShieldNavIcon /></NavIcon> },
        // Demo data (#2490) — the bundled sample fixtures, downloadable so an
        // operator can read what "Load demo data" will write before writing it.
        // A data list like Trash, so it renders a landing card here and lives on
        // its own route. Placed BEFORE trash so the retention → trash pair (the
        // two "data you might lose or recover" items) stays adjacent and last.
        { id: 'demo-data',     label: 'Demo data',         to: anchor('demo-data'),     keywords: 'sample seed fixture demo download json inspect audit sha256 checksum bundled example', icon: <NavIcon><FolderIcon aria-hidden="true" /></NavIcon> },
        { id: 'trash',         label: 'Trash',             to: anchor('trash'),         keywords: 'deleted restore recover recycle bin', icon: <NavIcon><RetentionNavIcon /></NavIcon> },
      ],
    },
  ];
}
