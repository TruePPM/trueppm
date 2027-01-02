import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { vi } from 'vitest';
import { ToastHost } from '@/components/Toast';
import { useToastStore } from '@/components/Toast/toastStore';
import { memoryOutboxStorage, setOutboxStorage } from '@/lib/pwa/outbox';
import { resetServer } from './logTimeTestServer';
import { useTimeEditStore } from './timeEditStore';
import { TimeEditHost } from './TimeEditHost';

export function goOffline(): void {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
}

/** Below `md`, so the popover is a bottom sheet. */
export function onPhone(): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

export function setUpLogTime() {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-07T12:00:00Z') });
  resetServer();
  const device = memoryOutboxStorage();
  setOutboxStorage(device);
  useToastStore.setState({ toasts: [], action: null } as never);
  useTimeEditStore.getState().close();
  return device;
}

export function tearDownLogTime(): void {
  setOutboxStorage(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
}

/** Render with the toasts and the edit popover the shell provides. */
export function renderLogTime(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(['current-user'], { id: '7', username: 'aisha' });
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <main id="main-content" tabIndex={-1}>
          {node}
        </main>
        <ToastHost />
        <TimeEditHost />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(wrap(ui));
  return { client, rerender: (node: ReactElement) => view.rerender(wrap(node)) };
}
