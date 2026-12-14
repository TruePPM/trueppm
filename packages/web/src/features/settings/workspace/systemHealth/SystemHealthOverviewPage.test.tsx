/**
 * SystemHealthOverviewPage — component unit tests.
 *
 * Exercises the status-to-chrome mapping and the four render branches over a
 * mocked useSystemHealth: first-load skeleton, hard error (no data), a healthy
 * "all-ok" snapshot, and a "degraded" snapshot (stale beat, parked dead-letter
 * tasks, a critical component). Fixtures use the REAL SystemHealthResponse shape
 * (TRUEPPM_WEBHOOK_RETENTION_DAYS retention keys, beat.stale_threshold_seconds,
 * dead_letter.by_status) — no invented keys.
 */
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AxiosError } from 'axios';
import { SystemHealthOverviewPage } from './SystemHealthOverviewPage';
import type { SystemHealthResponse } from '@/hooks/useSystemHealth';

const useSystemHealth = vi.fn();

vi.mock('@/hooks/useSystemHealth', async () => {
  const actual = await vi.importActual('@/hooks/useSystemHealth');
  return {
    ...actual,
    useSystemHealth: () => useSystemHealth() as unknown,
  };
});

function makeHealth(over: Partial<SystemHealthResponse> = {}): SystemHealthResponse {
  return {
    generated_at: '2026-05-25T00:00:00Z',
    components: [
      {
        key: 'outbox_dispatcher',
        label: 'Outbox dispatcher',
        status: 'ok',
        state_label: 'Running',
        meta: 'drain every 5s',
      },
      {
        key: 'celery_worker',
        label: 'Celery worker',
        status: 'ok',
        state_label: 'Online',
        meta: '2 workers',
      },
    ],
    beat: {
      last_heartbeat: '2026-05-25T00:00:00Z',
      seconds_since: 5,
      stale: false,
      stale_threshold_seconds: 120,
    },
    scheduled_tasks: [
      {
        name: 'Heartbeat',
        task: 'trueppm.beat_heartbeat',
        cadence: 'every 60s',
        category: 'heartbeat',
      },
    ],
    dead_letter: { parked: 0, oldest_age_seconds: null, top_cause: null, by_status: {} },
    retention: [
      {
        key: 'TRUEPPM_WEBHOOK_RETENTION_DAYS',
        label: 'Webhook delivery records',
        unit: 'days',
        value: 30,
        disabled: false,
      },
    ],
    telemetry: {
      enabled: false,
      endpoint: '',
      endpoint_configured: false,
      protocol: 'grpc',
      service_name: 'trueppm-api',
      service_version: '0.5.0',
      edition: 'community',
      traces_enabled: true,
      metrics_enabled: true,
      sampler: 'parentbased_always_on',
      sampler_arg: '',
      live: { available: false },
    },
    security: { rate_limiting_enabled: true },
    ...over,
  };
}

function mockResult(over: Record<string, unknown> = {}) {
  return {
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
    dataUpdatedAt: Date.now(),
    ...over,
  };
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <SystemHealthOverviewPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('SystemHealthOverviewPage', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders the first-load skeleton while isLoading', () => {
    useSystemHealth.mockReturnValue(mockResult({ isLoading: true }));
    renderPage();
    expect(screen.getByLabelText(/Loading system health/i)).toBeInTheDocument();
  });

  it('renders a hard-error state with a Retry button when there is no data', () => {
    useSystemHealth.mockReturnValue(
      mockResult({ error: new Error('boom'), data: undefined }),
    );
    renderPage();
    expect(screen.getByText(/Couldn't load system health/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument();
  });

  it('renders a role-aware message and no Retry button on 403', () => {
    const err = new AxiosError('Forbidden');
    // Minimal AxiosResponse shape — only status is read by the component.
    err.response = { status: 403 } as never;
    useSystemHealth.mockReturnValue(mockResult({ error: err, data: undefined }));
    renderPage();
    expect(screen.getByText(/Admin access required/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry/i })).not.toBeInTheDocument();
  });

  it('renders the all-ok snapshot: live beat, clean dead-letter, component cards', () => {
    useSystemHealth.mockReturnValue(mockResult({ data: makeHealth() }));
    renderPage();

    expect(screen.getByText('Outbox dispatcher')).toBeInTheDocument();
    expect(screen.getByText('Celery worker')).toBeInTheDocument();
    // Beat is live (not stale).
    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    // Clean dead-letter queue.
    expect(screen.getByText(/No parked tasks/i)).toBeInTheDocument();
    // Retention row rendered from the real key.
    expect(screen.getByText('Webhook delivery records')).toBeInTheDocument();
    expect(screen.getByText('30 days')).toBeInTheDocument();
    // No OK status dots should carry a Critical label.
    expect(screen.queryByLabelText('Critical')).not.toBeInTheDocument();
  });

  it('renders the degraded snapshot: stale beat, parked tasks, per-status breakdown', () => {
    const degraded = makeHealth({
      components: [
        {
          key: 'celery_worker',
          label: 'Celery worker',
          status: 'crit',
          state_label: 'No workers online',
          meta: '0 workers',
        },
      ],
      beat: {
        last_heartbeat: '2026-05-25T00:00:00Z',
        seconds_since: 900,
        stale: true,
        stale_threshold_seconds: 120,
      },
      dead_letter: {
        parked: 4,
        oldest_age_seconds: 7200,
        top_cause: 'RuntimeError',
        by_status: { dead: 3, pending_retry: 1 },
      },
    });
    useSystemHealth.mockReturnValue(mockResult({ data: degraded }));
    renderPage();

    // Critical component chrome.
    expect(screen.getByText('No workers online')).toBeInTheDocument();
    expect(screen.getByLabelText('Critical')).toBeInTheDocument();
    // Stale beat.
    expect(screen.getByText('Stale')).toBeInTheDocument();
    // Parked count + top cause.
    expect(screen.getByText('4')).toBeInTheDocument();
    expect(screen.getByText('RuntimeError')).toBeInTheDocument();
    // Per-status breakdown string.
    expect(screen.getByText('3 dead · 1 pending_retry')).toBeInTheDocument();
    // Clean-queue message must be absent when parked > 0.
    expect(screen.queryByText(/No parked tasks/i)).not.toBeInTheDocument();
  });

  it('renders the telemetry export status line as Not configured when export is unset (#2250)', () => {
    // The full guided-setup card now lives on the Observability page; System
    // Health keeps only a one-line status readout that cross-links there.
    useSystemHealth.mockReturnValue(mockResult({ data: makeHealth() }));
    renderPage();
    expect(screen.getByText('Telemetry export')).toBeInTheDocument();
    expect(screen.getByText('Not configured')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Configure in Observability/i })).toHaveAttribute(
      'href',
      '/settings/observability',
    );
    // Deep config no longer renders on this page (moved to /settings/observability).
    expect(screen.queryByText(/Export is off — no collector endpoint set/i)).not.toBeInTheDocument();
  });

  it('renders the telemetry export status line as Exporting and cross-links to Observability when live (#2250)', () => {
    const health = makeHealth({
      telemetry: {
        enabled: true,
        endpoint: 'otel-collector.internal:4317',
        endpoint_configured: true,
        protocol: 'grpc',
        service_name: 'trueppm-api',
        service_version: '0.5.0',
        edition: 'community',
        traces_enabled: true,
        metrics_enabled: false,
        sampler: 'parentbased_traceidratio',
        sampler_arg: '0.1',
        live: { available: false },
      },
    });
    useSystemHealth.mockReturnValue(mockResult({ data: health }));
    renderPage();
    expect(screen.getByText('Exporting')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Configure in Observability/i })).toBeInTheDocument();
    // Endpoint / sampler / test-export moved to the Observability page.
    expect(screen.queryByText('otel-collector.internal:4317')).not.toBeInTheDocument();
    expect(screen.queryByText('Test export')).not.toBeInTheDocument();
  });

  it('renders a Disabled chip for a disabled retention entry', () => {
    const health = makeHealth({
      retention: [
        {
          key: 'TRUEPPM_WEBHOOK_RETENTION_DAYS',
          label: 'Webhook delivery records',
          unit: 'days',
          value: null,
          disabled: true,
        },
      ],
    });
    useSystemHealth.mockReturnValue(mockResult({ data: health }));
    renderPage();
    expect(screen.getByText('Disabled')).toBeInTheDocument();
  });

  const ADDRESS = {
    num_proxies: 1,
    resolved: '10.42.1.7',
    remote_addr: '10.42.1.7',
    forwarded_for: [] as string[],
    forwarded_for_entries: 0,
    status: 'fewer_hops_than_configured' as const,
    detail: 'Fewer proxies wrote the header than the setting claims.',
  };

  it('shows the resolved client address and the server explanation (#4024)', () => {
    useSystemHealth.mockReturnValue(
      mockResult({
        data: makeHealth({ security: { rate_limiting_enabled: true, client_address: ADDRESS } }),
      }),
    );
    renderPage();
    const card = screen.getByTestId('request-security');
    expect(card).toHaveTextContent('Check proxy depth');
    expect(card).toHaveTextContent('10.42.1.7');
    expect(card).toHaveTextContent('not sent');
    expect(card).toHaveTextContent(ADDRESS.detail);
  });

  it('labels a non-public address neutrally, not as a fault (#4024)', () => {
    useSystemHealth.mockReturnValue(
      mockResult({
        data: makeHealth({
          security: {
            rate_limiting_enabled: true,
            client_address: { ...ADDRESS, status: 'non_public' },
          },
        }),
      }),
    );
    renderPage();
    const card = screen.getByTestId('request-security');
    expect(card).toHaveTextContent('Internal address');
    expect(card).not.toHaveTextContent('Check proxy depth');
    expect(screen.getByText('Internal address')).not.toHaveClass('text-semantic-at-risk');
  });

  it('says so when the payload carries no client address (#4024)', () => {
    useSystemHealth.mockReturnValue(mockResult({ data: makeHealth() }));
    renderPage();
    expect(screen.getByTestId('request-security')).toHaveTextContent(
      'did not report a client address',
    );
  });
});
