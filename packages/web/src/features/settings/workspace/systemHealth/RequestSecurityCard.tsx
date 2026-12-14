/**
 * Read-only request-security posture (#2316, #4020, #4024): the rate-limiting
 * switch and how the per-IP limits resolved *this* request's address, so a wrong
 * proxy depth is visible without a token and curl. Both are env/Helm-configured.
 * The explanation is the server's `detail`, never reworded here (web rule 446).
 */
import type { ReactNode } from 'react';

import type { SystemHealthSecurity } from '@/hooks/useSystemHealth';
import { docsUrl } from '@/lib/docsUrl';
import { FieldRow, SettingsCard } from '../../SettingsShell';

/**
 * `good` is "not at risk": `ok` means nothing is provably wrong from one request,
 * not that it is verified, and `non_public` is correct for a LAN client.
 */
function Verdict({ good, children }: { good: boolean; children: ReactNode }) {
  return (
    <span
      className={`text-[13px] font-semibold ${good ? 'text-neutral-text-primary' : 'text-semantic-at-risk'}`}
    >
      {!good && <span aria-hidden="true">▲ </span>}
      {children}
    </span>
  );
}

const Mono = ({ children }: { children: ReactNode }) => (
  <span className="tppm-mono text-[13px] text-neutral-text-primary break-all">{children}</span>
);

export function RequestSecurityCard({ security }: { security: SystemHealthSecurity }) {
  const address = security.client_address;
  return (
    <SettingsCard>
      <div className="px-4 py-3 border-b border-neutral-border/55">
        <h2 className="text-[13px] font-semibold text-neutral-text-primary">Request security</h2>
      </div>
      <div className="px-4 py-3" data-testid="request-security">
        <FieldRow label="Rate limiting">
          <Verdict good={security.rate_limiting_enabled}>
            {security.rate_limiting_enabled ? 'On' : 'Off'}
          </Verdict>
        </FieldRow>
        {address ? (
          <>
            <FieldRow label="Client address check">
              <Verdict good={address.status === 'ok' || address.status === 'non_public'}>
                {address.status === 'ok'
                  ? 'No problem detected'
                  : address.status === 'non_public'
                    ? 'Internal address'
                    : 'Check proxy depth'}
              </Verdict>
            </FieldRow>
            <FieldRow label="Your address, as limited">
              <Mono>{address.resolved || '—'}</Mono>
            </FieldRow>
            <FieldRow label="Immediate peer">
              <Mono>{address.remote_addr || '—'}</Mono>
            </FieldRow>
            <FieldRow label="X-Forwarded-For">
              <Mono>{address.forwarded_for.join(', ') || 'not sent'}</Mono>
            </FieldRow>
            <FieldRow label="TRUEPPM_NUM_PROXIES">
              <Mono>{address.num_proxies ?? 'unset'}</Mono>
            </FieldRow>
            <p className="mt-2 text-[12px] text-neutral-text-secondary leading-snug">
              {address.detail}
            </p>
          </>
        ) : (
          <p className="mt-2 text-[12px] text-neutral-text-secondary">
            This server did not report a client address for the request.
          </p>
        )}
        <a
          href={docsUrl('administration/networking')}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 inline-flex text-[12px] font-semibold text-brand-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded-control"
        >
          Verify the proxy setting
        </a>
      </div>
    </SettingsCard>
  );
}
