import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { ReactElement } from 'react';
import type { MyCommitmentRequest, MyCommitmentRequests } from '@/api/types';

const mutate = vi.fn();
let online = true;
let canDecide = true;
let readResult: { data?: MyCommitmentRequests; isError: boolean } = { isError: false };
const readSpy = vi.fn();

vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => online }));
vi.mock('@/hooks/useCanManageScope', () => ({ useCanManageScope: () => canDecide }));
vi.mock('@/hooks/useMyCommitmentRequests', () => ({
  useDecideCommitmentRequest: () => ({ mutate, isPending: false, variables: undefined }),
  useMyCommitmentRequests: (...args: unknown[]) => {
    readSpy(...args);
    return readResult;
  },
}));

import { CommitmentRequestList, requestAgeLabel } from './CommitmentRequestList';
import { SprintSlipRequests, slipCountCaption } from './SprintSlipRequests';
import { MyCommitmentRequestsPanel } from '@/features/me/MyCommitmentRequestsPanel';

function row(over: Partial<MyCommitmentRequest> = {}): MyCommitmentRequest {
  return {
    id: 'sc-1',
    kind: 'slip',
    batch_id: null,
    task_id: 't-1',
    task_name: 'Ship login',
    requested_by: 7,
    requested_by_name: 'Dana',
    requested_at: '2026-01-01T00:00:00Z',
    age_seconds: 3 * 86_400,
    proposed_start: '2026-01-05',
    proposed_finish: '2026-01-21',
    reason: '',
    project_id: 'p-1',
    project_name: 'Alpha',
    sprint_id: 's-1',
    sprint_name: 'Sprint 4',
    sprint_finish_date: '2026-01-16',
    ...over,
  };
}

function envelope(requests: MyCommitmentRequest[]): MyCommitmentRequests {
  return {
    pending_count: requests.length,
    slip_count: requests.filter((r) => r.kind === 'slip').length,
    injection_count: requests.filter((r) => r.kind === 'injection').length,
    oldest_requested_at: requests[0]?.requested_at ?? null,
    oldest_age_seconds: requests[0]?.age_seconds ?? null,
    requests,
    truncated: false,
    as_of: '2026-01-04T00:00:00Z',
  };
}

function wrap(ui: ReactElement) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

beforeEach(() => {
  mutate.mockReset();
  readSpy.mockReset();
  online = true;
  canDecide = true;
  readResult = { isError: false };
});

describe('labels', () => {
  it('words the age and the slip count', () => {
    expect(requestAgeLabel(0)).toBe('requested today');
    expect(requestAgeLabel(86_400)).toBe('waited 1 day');
    expect(requestAgeLabel(5 * 86_400 + 10)).toBe('waited 5 days');
    expect(requestAgeLabel(null)).toBe('');
    expect(slipCountCaption(0)).toBeNull();
    expect(slipCountCaption(1)).toBe('1 date slip pending a decision');
    expect(slipCountCaption(3)).toBe('3 date slips pending a decision');
  });
});

describe('CommitmentRequestList', () => {
  it('accepts and declines a slip in place', () => {
    wrap(<CommitmentRequestList requests={[row()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Accept date change for Ship login' }));
    expect(mutate).toHaveBeenCalledWith({ id: 'sc-1', accept: true });
    fireEvent.click(screen.getByRole('button', { name: 'Decline date change for Ship login' }));
    expect(mutate).toHaveBeenCalledWith({ id: 'sc-1', accept: false });
  });

  it('links added scope to the board instead of deciding it here', () => {
    wrap(<CommitmentRequestList requests={[row({ kind: 'injection' })]} />);
    expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Review on the board' })).toHaveAttribute(
      'href',
      '/projects/p-1/board',
    );
  });

  it('disables the decision offline and says why, never queueing it', () => {
    online = false;
    wrap(<CommitmentRequestList requests={[row()]} />);
    const accept = screen.getByRole('button', { name: 'Accept date change for Ship login' });
    expect(accept).toHaveAttribute('aria-disabled', 'true');
    expect(accept).toHaveAttribute('aria-describedby', screen.getByRole('status').id);
    expect(screen.getByRole('status')).toHaveTextContent('Deciding needs a connection');
    fireEvent.click(accept);
    expect(mutate).not.toHaveBeenCalled();
  });
});

describe('SprintSlipRequests', () => {
  it('renders nothing without pending slips', () => {
    const { container } = wrap(<SprintSlipRequests projectId="p-1" sprintId="s-1" slipCount={0} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the count to everyone but the review only to a decider', () => {
    canDecide = false;
    wrap(<SprintSlipRequests projectId="p-1" sprintId="s-1" slipCount={2} />);
    expect(screen.getByTestId('sprint-slip-count')).toHaveTextContent('2 date slips');
    expect(screen.queryByRole('button', { name: 'Review pending date slips' })).toBeNull();
    expect(readSpy).toHaveBeenCalledWith({ sprintId: 's-1', kind: 'slip' }, false);
  });

  it('fetches the sprint slips once opened and lists them', () => {
    readResult = { data: envelope([row()]), isError: false };
    wrap(<SprintSlipRequests projectId="p-1" sprintId="s-1" slipCount={1} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review pending date slips' }));
    expect(readSpy).toHaveBeenLastCalledWith({ sprintId: 's-1', kind: 'slip' }, true);
    expect(screen.getByRole('button', { name: 'Accept date change for Ship login' })).toBeVisible();
  });
});

describe('MyCommitmentRequestsPanel', () => {
  it('hides when nothing waits', () => {
    readResult = { data: envelope([]), isError: false };
    const { container } = wrap(<MyCommitmentRequestsPanel />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the count, the oldest age and the project context', () => {
    readResult = { data: envelope([row(), row({ id: 'sc-2', kind: 'injection' })]), isError: false };
    wrap(<MyCommitmentRequestsPanel />);
    expect(screen.getByTestId('commitment-requests-count')).toHaveTextContent('2');
    expect(screen.getByRole('region', { name: 'Waiting on your decision' })).toHaveTextContent(
      'oldest waited 3 days',
    );
    expect(screen.getAllByText(/Alpha \/ Sprint 4/)).toHaveLength(2);
  });

  it('says so when the read fails', () => {
    readResult = { isError: true };
    wrap(<MyCommitmentRequestsPanel />);
    expect(screen.getByRole('status')).toHaveTextContent("Couldn't load");
  });
});
