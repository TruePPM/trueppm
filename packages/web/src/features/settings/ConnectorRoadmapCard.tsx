/**
 * Integrations connector catalog (#588, corrected in #1622).
 *
 * Two sections:
 *  - "Available now" — connectors that already ship, each pointing to where the
 *    capability lives (an in-app page, a docs guide, or — for the task-level
 *    cloud-file preview — the task itself).
 *  - "Coming soon" — connectors still on the roadmap, with the tracking issue
 *    and the target milestone.
 *
 * Both lists derive from `connectorManifest.ts`.
 *
 * Shared by the project- and program-scoped Integrations pages, which are
 * documented visual mirrors. A contributor or program manager landing on an
 * Integrations surface looking for Jira/GitHub sync (VoC 2026-05-21, Priya
 * hard-NO) sees both what already works and what is coming, instead of reading
 * the absence of connectors as "this product does not do this".
 */

import { CONNECTORS, type PlannedConnector, type ShippedConnector } from './connectorManifest';
import { SettingsCard } from './SettingsShell';

/** Which Integrations page is rendering the card. */
export type ConnectorScope = 'project' | 'program';

const ISSUE_URL_BASE = 'https://gitlab.com/trueppm/trueppm/-/issues/';

const AVAILABLE_CONNECTORS = CONNECTORS.filter((c): c is ShippedConnector => c.status === 'shipped');
const ROADMAP_CONNECTORS = CONNECTORS.filter((c): c is PlannedConnector => c.status === 'planned');

const SECTION_HEADER =
  'text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary';

const LINK_CLASS =
  'text-[12px] text-brand-primary underline-offset-2 hover:underline ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary ' +
  'focus-visible:ring-offset-1 rounded';

export function ConnectorRoadmapCard({ scope = 'project' }: { scope?: ConnectorScope } = {}) {
  const available = AVAILABLE_CONNECTORS.filter((c) => scope === 'project' || !c.projectOnly);
  return (
    <SettingsCard>
      <div className="px-4 pt-3.5 pb-2 flex items-baseline gap-2 border-b border-neutral-border/55">
        <h2 className="text-[14px] font-semibold text-neutral-text-primary">Connectors</h2>
        <span className="text-[12px] text-neutral-text-secondary">What connects to your stack</span>
      </div>

      <div className="px-4 py-3 border-b border-neutral-border/55">
        <h3 className={SECTION_HEADER}>Available now</h3>
        <ul className="mt-2 space-y-3">
          {available.map((connector) => (
            <li key={connector.name} className="min-w-0">
              <div className="flex items-baseline gap-2 flex-wrap">
                <span className="text-[13px] font-medium text-neutral-text-primary">
                  {connector.name}
                </span>
                {connector.link &&
                  (connector.link.external ? (
                    <a
                      href={connector.link.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={LINK_CLASS}
                    >
                      {connector.link.label} →
                    </a>
                  ) : (
                    <a href={connector.link.href} className={LINK_CLASS}>
                      {connector.link.label} →
                    </a>
                  ))}
              </div>
              <p className="text-[12px] text-neutral-text-secondary mt-0.5">
                {connector.description}
              </p>
            </li>
          ))}
        </ul>
      </div>

      <div className="px-4 py-3">
        <div className="flex items-baseline gap-2">
          <h3 className={SECTION_HEADER}>Coming soon</h3>
          <span className="text-[11px] text-neutral-text-secondary">on the roadmap</span>
        </div>
        <ul className="mt-2 space-y-3">
          {ROADMAP_CONNECTORS.map((connector) => (
            <li key={connector.name} className="min-w-0">
              <div className="flex items-baseline gap-2 flex-wrap">
                <span className="text-[13px] font-medium text-neutral-text-primary">
                  {connector.name}
                </span>
                {connector.issues.map((issue) => (
                  <a
                    key={issue}
                    href={`${ISSUE_URL_BASE}${issue}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`${LINK_CLASS} tppm-mono`}
                  >
                    #{issue}
                  </a>
                ))}
                <span className="text-[12px] text-neutral-text-secondary tppm-mono">
                  {connector.milestone}
                </span>
              </div>
              <p className="text-[12px] text-neutral-text-secondary mt-0.5">
                {connector.description}
              </p>
            </li>
          ))}
        </ul>
      </div>
    </SettingsCard>
  );
}
