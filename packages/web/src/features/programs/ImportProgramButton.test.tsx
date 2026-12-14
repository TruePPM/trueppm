import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { AxiosError, AxiosHeaders } from 'axios';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ImportProgramButton } from './ImportProgramButton';
import { useImportJobStore } from './importJobStore';

const importMutate = vi.fn();
const jobResult: { data?: { status: string; error_detail: string } } = {};

vi.mock('@/hooks/useProgramSeedIo', () => ({
  useImportProgramSeed: () => ({ mutate: importMutate, isPending: false }),
  useProgramImportStatus: (_p?: string, jobId?: string) => (jobId ? jobResult : {}),
  seedImportErrors: () => [],
  seedReplaceConflict: () => null,
}));

function throttled(retryAfter: string) {
  return new AxiosError('throttled', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 429,
    statusText: 'Too Many Requests',
    data: {},
    headers: new AxiosHeaders({ 'retry-after': retryAfter }),
    config: { headers: new AxiosHeaders() },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  jobResult.data = undefined;
  useImportJobStore.setState({ job: null });
});

function renderButton() {
  return render(
    <MemoryRouter>
      <ImportProgramButton />
    </MemoryRouter>,
  );
}

describe('ImportProgramButton resumed job (#3803)', () => {
  it('shows a persisted in-flight job again after a remount', () => {
    useImportJobStore.setState({ job: { programId: 'p1', jobId: 'j1' } });
    jobResult.data = { status: 'running', error_detail: '' };
    renderButton();
    expect(screen.getByRole('button', { name: 'Building…' })).toBeDisabled();
    expect(localStorage.getItem('trueppm.program-import')).toContain('j1');
  });

  it('offers a link, not a redirect, when a resumed job has finished', async () => {
    useImportJobStore.setState({ job: { programId: 'p1', jobId: 'j1' } });
    jobResult.data = { status: 'success', error_detail: '' };
    renderButton();
    const link = screen.getByRole('link', { name: 'Open program' });
    expect(link).toHaveAttribute('href', '/programs/p1/overview');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(useImportJobStore.getState().job).toBeNull();
  });

  it('reports a resumed job that failed and forgets it', () => {
    useImportJobStore.setState({ job: { programId: 'p1', jobId: 'j1' } });
    jobResult.data = { status: 'failed', error_detail: 'Calendar missing' };
    renderButton();
    expect(screen.getByRole('alert')).toHaveTextContent('Calendar missing');
    expect(useImportJobStore.getState().job).toBeNull();
  });
});

describe('ImportProgramButton rate limiting (#2432)', () => {
  it('names the Retry-After wait, disables the trigger, and shows no generic failure on a 429', async () => {
    importMutate.mockImplementation((_input: unknown, opts: { onError: (e: unknown) => void }) =>
      opts.onError(throttled('42')),
    );
    render(
      <MemoryRouter>
        <ImportProgramButton />
      </MemoryRouter>,
    );
    const file = new File(['{}'], 'seed.json', { type: 'application/json' });
    await userEvent.upload(screen.getByTestId('program-seed-file-input'), file);

    expect(screen.getByRole('alert')).toHaveTextContent('Pick the file again in 42 seconds');
    expect(screen.queryByText(/Could not import this file/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Import from JSON' })).toBeDisabled();
  });
});
