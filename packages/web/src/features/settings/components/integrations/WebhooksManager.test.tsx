import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebhooksManager } from './WebhooksManager';
import type { ApiWebhook } from '@/hooks/useWebhooks';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const useWebhooks = vi.fn();
const deleteMutate = vi.fn();
const testMutate = vi.fn();
const testReset = vi.fn();
/** What `useWebhookTestResult` reports back — the receiver's real answer (#2884). */
const testResult = vi.fn(() => ({
  delivery: null as unknown,
  settled: false,
  timedOut: false,
  forbidden: false,
}));
const currentUser = vi.fn(() => ({ user: { id: '1' }, isLoading: false }));

vi.mock('@/hooks/useWebhooks', () => ({
  useWebhooks: () => useWebhooks() as unknown,
  useDeleteWebhook: () => ({ mutate: deleteMutate, isPending: false }),
  useTestWebhook: () => ({
    mutate: testMutate,
    reset: testReset,
    isPending: false,
    isError: false,
  }),
  useWebhookTestResult: () => testResult(),
}));

// #4310: the Edit action is gated on being the webhook's creator at program scope.
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => currentUser(),
}));

// The editor modal has its own tests; here it's a marker so we can assert it opens.
vi.mock('./WebhookEditorModal', () => ({
  WebhookEditorModal: ({ webhook }: { webhook?: ApiWebhook }) => (
    <div data-testid="webhook-editor">{webhook ? `edit:${webhook.id}` : 'create'}</div>
  ),
}));

const SCOPE = { kind: 'project' as const, id: 'p-1' };

const WEBHOOK: ApiWebhook = {
  id: 'wh-1',
  project: 'p-1',
  program: null,
  user: null,
  url: 'https://hooks.slack.com/services/X/Y/Z',
  events: ['task.created', 'task.assigned'],
  format: 'slack',
  is_active: true,
  secret_set: true,
  consecutive_failures: 0,
  last_failure_at: null,
  last_failure_reason: '',
  disabled_at: null,
  disabled_reason: '',
  created_at: '2026-05-20T12:00:00Z',
  created_by: null,
};

beforeEach(() => {
  useWebhooks.mockReset();
  deleteMutate.mockReset();
  testMutate.mockReset();
  testReset.mockReset();
  testResult.mockReset();
  testResult.mockReturnValue({ delivery: null, settled: false, timedOut: false, forbidden: false });
  currentUser.mockReset();
  currentUser.mockReturnValue({ user: { id: '1' }, isLoading: false });
});

describe('WebhooksManager', () => {
  it('shows a loading skeleton', () => {
    useWebhooks.mockReturnValue({ data: undefined, isLoading: true, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={SCOPE} />);
    expect(screen.getByLabelText('Loading webhooks')).toBeInTheDocument();
  });

  it('shows the empty state when there are no webhooks', () => {
    useWebhooks.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={SCOPE} />);
    expect(screen.getByText(/No webhooks yet/i)).toBeInTheDocument();
  });

  it('renders a webhook row with url, event count and format', () => {
    useWebhooks.mockReturnValue({ data: [WEBHOOK], isLoading: false, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={SCOPE} />);
    expect(screen.getByText('https://hooks.slack.com/services/X/Y/Z')).toBeInTheDocument();
    expect(screen.getByText('2 events')).toBeInTheDocument();
    expect(screen.getByText('Slack')).toBeInTheDocument();
  });

  it('opens the editor in create mode when New webhook is clicked', () => {
    useWebhooks.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={SCOPE} />);
    fireEvent.click(screen.getByRole('button', { name: 'New webhook' }));
    expect(screen.getByTestId('webhook-editor')).toHaveTextContent('create');
  });

  it('sends a test ping when Test is clicked', () => {
    useWebhooks.mockReturnValue({ data: [WEBHOOK], isLoading: false, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={SCOPE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    expect(testMutate).toHaveBeenCalledWith('wh-1', expect.anything());
  });

  it('reports the receiver\'s real answer, not the enqueue ack (#2884)', () => {
    // The old button flipped to "Sent ✓" in the POST's onSuccess. Because the ping
    // also skipped the format renderer, a Slack-format webhook — the default — was
    // guaranteed to fail while the UI claimed success. The button now waits for the
    // delivery row.
    useWebhooks.mockReturnValue({ data: [WEBHOOK], isLoading: false, isError: false, refetch: vi.fn() });
    testResult.mockReturnValue({
      delivery: { id: 'd1', status: 'failed', response_status: 400 } as unknown,
      settled: true,
      timedOut: false,
      forbidden: false,
    });
    render(<WebhooksManager scope={SCOPE} />);

    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    const [, callbacks] = testMutate.mock.calls[0] as [
      string,
      { onSuccess: (d: { delivery_id: string }) => void },
    ];
    act(() => callbacks.onSuccess({ delivery_id: 'd1' }));

    expect(screen.getByRole('button', { name: 'Failed 400' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delivered/ })).not.toBeInTheDocument();
    // The outcome must reach a live region too: the button's accessible name is only
    // read on focus, and the click moved focus nowhere useful.
    expect(screen.getByRole('status')).toHaveTextContent('The receiver answered HTTP 400.');
  });

  it('reports a delivered ping once the row settles', () => {
    useWebhooks.mockReturnValue({ data: [WEBHOOK], isLoading: false, isError: false, refetch: vi.fn() });
    testResult.mockReturnValue({
      delivery: { id: 'd1', status: 'success', response_status: 200 } as unknown,
      settled: true,
      timedOut: false,
      forbidden: false,
    });
    render(<WebhooksManager scope={SCOPE} />);

    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    const [, callbacks] = testMutate.mock.calls[0] as [
      string,
      { onSuccess: (d: { delivery_id: string }) => void },
    ];
    act(() => callbacks.onSuccess({ delivery_id: 'd1' }));

    expect(screen.getByRole('button', { name: /Delivered/ })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Test delivered successfully.');
  });

  it('keeps the Test button focusable while a delivery is in flight (#2884)', () => {
    // aria-disabled, not disabled: a focused element that becomes `disabled` is
    // removed from the focusability tree, so the browser blurs it and the keyboard
    // user is thrown off the row for the whole poll.
    useWebhooks.mockReturnValue({ data: [WEBHOOK], isLoading: false, isError: false, refetch: vi.fn() });
    testResult.mockReturnValue({ delivery: null, settled: false, timedOut: false, forbidden: false });
    render(<WebhooksManager scope={SCOPE} />);

    const button = screen.getByRole('button', { name: 'Test' });
    fireEvent.click(button);
    const [, callbacks] = testMutate.mock.calls[0] as [
      string,
      { onSuccess: (d: { delivery_id: string }) => void },
    ];
    act(() => callbacks.onSuccess({ delivery_id: 'd1' }));

    const waiting = screen.getByRole('button', { name: 'Waiting…' });
    expect(waiting).toHaveAttribute('aria-disabled', 'true');
    expect(waiting).not.toBeDisabled();

    // A second click while busy must not fire another request.
    fireEvent.click(waiting);
    expect(testMutate).toHaveBeenCalledTimes(1);
  });

  it('reports a still-pending test rather than polling forever', () => {
    useWebhooks.mockReturnValue({ data: [WEBHOOK], isLoading: false, isError: false, refetch: vi.fn() });
    testResult.mockReturnValue({ delivery: null, settled: false, timedOut: true, forbidden: false });
    render(<WebhooksManager scope={SCOPE} />);

    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    const [, callbacks] = testMutate.mock.calls[0] as [
      string,
      { onSuccess: (d: { delivery_id: string }) => void },
    ];
    act(() => callbacks.onSuccess({ delivery_id: 'd1' }));

    expect(screen.getByRole('button', { name: 'Pending' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('still pending');
  });

  it('surfaces the auto-disable state on the row (#2884)', () => {
    useWebhooks.mockReturnValue({
      data: [{ ...WEBHOOK, is_active: false, consecutive_failures: 5, disabled_at: 'x' }],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    render(<WebhooksManager scope={SCOPE} />);
    expect(screen.getByText('paused after 5 failures')).toBeInTheDocument();
  });

  it('confirms before deleting', () => {
    useWebhooks.mockReturnValue({ data: [WEBHOOK], isLoading: false, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={SCOPE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('alertdialog', { name: /Delete webhook/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete webhook' }));
    expect(deleteMutate).toHaveBeenCalledWith('wh-1', expect.anything());
  });

  it('shows an error state with retry', () => {
    const refetch = vi.fn();
    useWebhooks.mockReturnValue({ data: undefined, isLoading: false, isError: true, refetch });
    render(<WebhooksManager scope={SCOPE} />);
    expect(screen.getByText(/Couldn.t load webhooks/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
  });

  it('renders explanatory copy scoped to the project (#597)', () => {
    useWebhooks.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={SCOPE} />);
    expect(
      screen.getByText(/Webhooks let external systems receive real-time events/i),
    ).toBeInTheDocument();
  });

  it('renders program-scoped explanatory copy at program scope (#597)', () => {
    useWebhooks.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={{ kind: 'program', id: 'prog-1' }} />);
    expect(
      screen.getByText(/Program webhooks let external systems receive real-time events/i),
    ).toBeInTheDocument();
  });

  it('shows Edit on a project-scoped webhook regardless of creator (#4310)', () => {
    useWebhooks.mockReturnValue({
      data: [{ ...WEBHOOK, created_by: 999 }],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    render(<WebhooksManager scope={SCOPE} />);
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('hides Edit on a program-scoped webhook for a non-creator admin (#4310)', () => {
    useWebhooks.mockReturnValue({
      data: [{ ...WEBHOOK, program: 'prog-1', project: null, created_by: 999 }],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    render(<WebhooksManager scope={{ kind: 'program', id: 'prog-1' }} />);
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    // Delete stays available — this is an edit gate, not a visibility gate.
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });

  it('shows Edit on a program-scoped webhook for its creator (#4310)', () => {
    currentUser.mockReturnValue({ user: { id: '7' }, isLoading: false });
    useWebhooks.mockReturnValue({
      data: [{ ...WEBHOOK, program: 'prog-1', project: null, created_by: 7 }],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    render(<WebhooksManager scope={{ kind: 'program', id: 'prog-1' }} />);
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it("surfaces a 'Sent' outcome, not a hang, when the test result is forbidden (#4310)", () => {
    testResult.mockReturnValue({ delivery: null, settled: false, timedOut: false, forbidden: true });
    useWebhooks.mockReturnValue({ data: [WEBHOOK], isLoading: false, isError: false, refetch: vi.fn() });
    render(<WebhooksManager scope={SCOPE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    const [, callbacks] = testMutate.mock.calls[0] as [
      string,
      { onSuccess: (d: { delivery_id: string }) => void },
    ];
    act(() => callbacks.onSuccess({ delivery_id: 'd-1' }));
    expect(screen.getByRole('button', { name: /Sent/ })).toBeInTheDocument();
  });
});
