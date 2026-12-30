/**
 * RosterDetailPanel failure-feedback tests (#2150).
 *
 * The panel's capacity edit and resource removal had no error path: a failed
 * PATCH silently didn't stick, and a non-cascade (403/500/network) delete
 * produced zero feedback. These cover the toasts that now surface those.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render as rtlRender, screen, fireEvent, act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import type { ProjectResource } from '@/types';
import { RosterDetailPanel } from './RosterDetailPanel';

const area = vi.hoisted(() => ({ off: false }));
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({ isPathOff: () => area.off }),
}));

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: MemoryRouter });

const { updateMutate, removeMutate, toastErrorMock } = vi.hoisted(() => ({
  updateMutate: vi.fn(),
  removeMutate: vi.fn(),
  toastErrorMock: vi.fn(),
}));

vi.mock('@/hooks/useProjectResourcePool', () => ({
  useUpdateProjectResource: () => ({ mutate: updateMutate, isPending: false }),
  useRemoveProjectResource: () => ({ mutate: removeMutate, isPending: false }),
}));
vi.mock('@/components/Toast/toast', () => ({ toast: { error: toastErrorMock } }));

// Stub the capacity editor so a change fires handleCapacityChange directly.
vi.mock('./CapacityInput', () => ({
  CapacityInput: ({ value, onChange }: { value: number; onChange: (v: number) => void }) => (
    <>
      <span data-testid="capacity-value">{value}</span>
      <button type="button" onClick={() => onChange(5)}>
        change-capacity
      </button>
    </>
  ),
}));
// Stub the cascade dialog to expose its confirm action.
vi.mock('./CascadeDeleteDialog', () => ({
  CascadeDeleteDialog: ({
    assignmentCount,
    onConfirm,
  }: {
    assignmentCount: number;
    onConfirm: () => void;
  }) => (
    <>
      <span data-testid="cascade-count">{assignmentCount}</span>
      <button type="button" onClick={onConfirm}>
        confirm-cascade
      </button>
    </>
  ),
}));

function makeProjectResource(): ProjectResource {
  return {
    id: 'pr-1',
    projectId: 'p1',
    unitsOverride: null,
    effectiveMaxUnits: 1,
    roleTitle: null,
    notes: '',
    resource: { id: 'r-1', name: 'Alex', maxUnits: 1, skills: [] },
  } as unknown as ProjectResource;
}

beforeEach(() => {
  updateMutate.mockReset();
  removeMutate.mockReset();
  toastErrorMock.mockReset();
});

describe('RosterDetailPanel — failure feedback (#2150)', () => {
  it('toasts when a capacity save fails', () => {
    render(<RosterDetailPanel projectResource={makeProjectResource()} />);
    fireEvent.click(screen.getByRole('button', { name: 'change-capacity' }));
    const opts = updateMutate.mock.calls[0][1] as { onError: (e: unknown) => void };
    opts.onError(new Error('Network Error'));
    expect(toastErrorMock).toHaveBeenCalledWith("Couldn't save the capacity override — try again.");
  });

  it("shows the server's reason when it refuses a capacity", () => {
    render(<RosterDetailPanel projectResource={makeProjectResource()} />);
    fireEvent.click(screen.getByRole('button', { name: 'change-capacity' }));
    const opts = updateMutate.mock.calls[0][1] as { onError: (e: unknown) => void };
    const refuse = (status: number, data: unknown) =>
      opts.onError(
        new AxiosError('x', undefined, undefined, undefined, { status, data } as AxiosResponse),
      );
    const reason =
      'A non-human resource holds a whole number of tasks at once on a project, 0 or more.';
    refuse(400, { units_override: [reason], code: 'concurrency_not_whole' });
    expect(toastErrorMock).toHaveBeenLastCalledWith(reason);
    const generic = "Couldn't save the capacity override — try again.";
    refuse(409, { code: 'conflict', detail: 'Deadlock.' });
    expect(toastErrorMock).toHaveBeenLastCalledWith(generic);
    refuse(500, { detail: 'boom' });
    expect(toastErrorMock).toHaveBeenLastCalledWith(generic);
  });

  it('toasts a non-cascade (403/500/network) removal failure', () => {
    render(<RosterDetailPanel projectResource={makeProjectResource()} />);
    fireEvent.click(screen.getByRole('button', { name: /Remove from project/i }));
    const opts = removeMutate.mock.calls[0][1] as { onError: (e: unknown) => void };
    opts.onError({ response: { status: 500 } });
    expect(toastErrorMock).toHaveBeenCalledWith("Couldn't remove the resource — try again.");
  });

  it('does NOT toast for a 409 (that opens the cascade dialog instead)', () => {
    render(<RosterDetailPanel projectResource={makeProjectResource()} />);
    fireEvent.click(screen.getByRole('button', { name: /Remove from project/i }));
    const opts = removeMutate.mock.calls[0][1] as { onError: (e: unknown) => void };
    act(() => opts.onError({ response: { status: 409, data: { assignment_count: 3 } } }));
    expect(toastErrorMock).not.toHaveBeenCalled();
    // The cascade dialog is now shown.
    expect(screen.getByRole('button', { name: 'confirm-cascade' })).toBeInTheDocument();
    expect(screen.getByTestId('cascade-count')).toHaveTextContent('3');
  });

  it('toasts try-again, not the cascade dialog, for a deadlock 409 (`code: conflict`)', () => {
    render(<RosterDetailPanel projectResource={makeProjectResource()} />);
    fireEvent.click(screen.getByRole('button', { name: /Remove from project/i }));
    const opts = removeMutate.mock.calls[0][1] as { onError: (e: unknown) => void };
    const deadlock = new AxiosError('fail', 'ERR', undefined, undefined, {
      status: 409,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: { code: 'conflict', detail: 'retry' },
    });
    act(() => opts.onError(deadlock));
    expect(toastErrorMock).toHaveBeenCalledWith("Couldn't remove the resource — try again.");
    expect(screen.queryByRole('button', { name: 'confirm-cascade' })).not.toBeInTheDocument();
  });

  it('toasts when the force (cascade) removal fails', () => {
    render(<RosterDetailPanel projectResource={makeProjectResource()} />);
    // Reach the cascade dialog via a 409 on the soft delete.
    fireEvent.click(screen.getByRole('button', { name: /Remove from project/i }));
    const softOpts = removeMutate.mock.calls[0][1] as { onError: (e: unknown) => void };
    act(() => softOpts.onError({ response: { status: 409, data: { assignment_count: 2 } } }));
    // Confirm the cascade → force delete fires a second mutate.
    fireEvent.click(screen.getByRole('button', { name: 'confirm-cascade' }));
    // The count stays while the force delete is in flight, not 0 (#5348).
    expect(screen.getByTestId('cascade-count')).toHaveTextContent('2');
    const forceOpts = removeMutate.mock.calls[1][1] as { onError: () => void };
    act(() => forceOpts.onError());
    expect(toastErrorMock).toHaveBeenCalledWith("Couldn't remove the resource — try again.");
  });
});

describe('RosterDetailPanel — availability cap (#5113)', () => {
  it('edits the stored project capacity and states the cap separately', () => {
    render(
      <RosterDetailPanel
        projectResource={{
          ...makeProjectResource(),
          effectiveMaxUnits: 0.5,
          effectiveMaxUnitsSource: 'member_availability',
        }}
      />,
    );
    expect(screen.getByTestId('capacity-value')).toHaveTextContent(/^1$/);
    expect(screen.getByText(/Capped at 50% today/)).toBeInTheDocument();
  });

  it('shows no cap note when availability is not the source', () => {
    render(<RosterDetailPanel projectResource={makeProjectResource()} />);
    expect(screen.queryByText(/Capped at/)).not.toBeInTheDocument();
  });
});

describe('RosterDetailPanel Directory link (#5589) and rates (#5590)', () => {
  afterEach(() => {
    area.off = false;
  });

  it('links the name to the Directory record', () => {
    const pr = makeProjectResource();
    render(<RosterDetailPanel projectResource={pr} />);
    expect(screen.getByRole('link', { name: pr.resource.name })).toHaveAttribute(
      'href',
      `/people?view=directory&person=${pr.resource.id}`,
    );
  });

  it('shows a plain name when the Directory is off', () => {
    area.off = true;
    const pr = makeProjectResource();
    render(<RosterDetailPanel projectResource={pr} />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: pr.resource.name })).toBeInTheDocument();
  });

  it('shows no rate on a project Team screen, even if one reaches the payload', () => {
    const pr = makeProjectResource();
    Object.assign(pr.resource, { cost_rate: '85.00', costRate: '85.00' });
    render(<RosterDetailPanel projectResource={pr} />);
    expect(screen.queryByText(/rate|85/i)).not.toBeInTheDocument();
  });
});

describe('RosterDetailPanel: a non-human resource', () => {
  const bot = () => {
    const item = makeProjectResource();
    return { ...item, resource: { ...item.resource, kind: 'ai_agent' as const, maxUnits: 3 } };
  };

  it('edits a whole number of tasks at once, not a percent or hours', () => {
    render(<RosterDetailPanel projectResource={bot()} />);
    expect(screen.queryByTestId('capacity-value')).not.toBeInTheDocument();
    const input = screen.getByRole('spinbutton', { name: 'Tasks at once' });
    expect(input).toHaveValue(3);

    fireEvent.change(input, { target: { value: '12' } });
    expect(updateMutate).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(updateMutate).toHaveBeenCalledWith({ id: 'pr-1', unitsOverride: 12 }, expect.anything());
  });

  it('refuses half a task without saving', () => {
    render(<RosterDetailPanel projectResource={bot()} />);
    const input = screen.getByRole('spinbutton', { name: 'Tasks at once' });
    fireEvent.change(input, { target: { value: '1.5' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('alert')).toHaveTextContent('whole number');
    expect(updateMutate).not.toHaveBeenCalled();
  });
});
