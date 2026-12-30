import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProjectSharingPage } from './ProjectSharingPage';
import type { ShareLink } from '../hooks/useShareLinks';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock('@/components/Toast', () => ({
  toast: {
    success: (m: string) => {
      toastSuccess(m);
    },
    error: (m: string) => {
      toastError(m);
    },
  },
}));

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p-1' }));

// This page mounts ShareViewDialog, which since #2910 reads the server-resolved
// sharing flag and the workspace-admin role. Both reach useQuery, and this file
// renders without a QueryClientProvider by design, so they are mocked on the
// unblocked path — these specs are about the page's own create/revoke flow.
let projectData: { effective_public_sharing: boolean; public_sharing?: boolean | null };
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: projectData }),
}));
vi.mock('@/hooks/useIsWorkspaceAdmin', () => ({ useIsWorkspaceAdmin: () => true }));

// Distinctive sentinel so a spec can prove the reveal's "Expires …" string is
// rendered through the user date-format preference (rule 257 / #2059) and not a
// bare `toLocaleDateString()`.
vi.mock('@/hooks/useUserDateFormat', () => ({
  useUserDateFormat: () => ({
    format: (iso: string) => `PREF[${iso}]`,
    formatInstant: (iso: string) => `PREF[${iso}]`,
    formatInstantDate: (iso: string) => `PREF[${iso}]`,
    formatInstantTime: (iso: string) => `PREF[${iso}]`,
  }),
}));

const createMutate = vi.fn();
let createMutation: { mutate: typeof createMutate; isPending: boolean; error: unknown };
const revokeMutate = vi.fn();
let revokeMutation: { mutate: typeof revokeMutate; isPending: boolean; error: unknown };
let sharedLinksResult: {
  data: ShareLink[] | undefined;
  isLoading: boolean;
  isError?: boolean;
  refetch?: () => void;
};

vi.mock('../hooks/useShareLinks', () => ({
  useShareLinks: () => sharedLinksResult,
  useCreateShareLink: () => createMutation,
  useRevokeShareLink: () => revokeMutation,
}));

function link(overrides: Partial<ShareLink> = {}): ShareLink {
  return {
    id: 'link-1',
    contentKind: 'board',
    tokenPrefix: 'sample-pfx-1',
    label: 'Client board',
    showAssignees: false,
    showMilestoneDates: true,
    createdBy: 7,
    createdByName: 'Kelly',
    createdAt: '2026-07-06T00:00:00Z',
    expiresAt: null,
    revokedAt: null,
    accessCount: 3,
    lastAccessedAt: '2026-07-06T01:00:00Z',
    isActive: true,
    isExpired: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  projectData = { effective_public_sharing: true };
  createMutation = { mutate: createMutate, isPending: false, error: null };
  revokeMutation = { mutate: revokeMutate, isPending: false, error: null };
  sharedLinksResult = { data: [], isLoading: false };
});

describe('ProjectSharingPage (#283 / #1486)', () => {
  it('shows the loading state', () => {
    sharedLinksResult = { data: undefined, isLoading: true };
    render(<ProjectSharingPage />);
    // Rule 248: a skeleton ghost with a named status node, never bare text (#2431).
    expect(screen.getByRole('status', { name: /Loading share links/i })).toBeInTheDocument();
  });

  it('shows the empty state when there are no links', () => {
    render(<ProjectSharingPage />);
    expect(screen.getByText(/No share links yet/i)).toBeInTheDocument();
  });

  it('renders contextual help for creating a public link (#2266)', () => {
    render(<ProjectSharingPage />);
    expect(
      screen.getByRole('button', { name: /About the Public links options/i }),
    ).toBeInTheDocument();
  });

  it('names the creator from createdByName, never the integer createdBy id (#4290)', () => {
    sharedLinksResult = { data: [link()], isLoading: false };
    render(<ProjectSharingPage />);
    expect(screen.getByText(/Created by Kelly/)).toBeInTheDocument();
    expect(screen.queryByText(/Created by 7/)).not.toBeInTheDocument();
  });

  it('groups active links by kind with a count and expiry clause', () => {
    // Derived from now, never a pinned calendar date: `expiryClause` rounds
    // (expiresAt - Date.now()) to whole days, so a fixed date silently decays —
    // once now drifts within half a day of it the clause flips to "expires today"
    // and this assertion fails permanently rather than flakily (#2758).
    const inThirtyDays = new Date(Date.now() + 30 * 86_400_000).toISOString();
    sharedLinksResult = {
      data: [
        link({ id: 'b1', contentKind: 'board', label: 'Vendor board' }),
        link({
          id: 's1',
          contentKind: 'schedule',
          label: 'Client review',
          expiresAt: inThirtyDays,
        }),
      ],
      isLoading: false,
    };
    render(<ProjectSharingPage />);
    expect(screen.getByText(/Schedule links/)).toBeInTheDocument();
    expect(screen.getByText(/Board links/)).toBeInTheDocument();
    expect(screen.getByText('Vendor board')).toBeInTheDocument();
    expect(screen.getByText('Client review')).toBeInTheDocument();
    // The schedule link carries an expiry clause, the board link does not.
    expect(screen.getByText(/expires in 30d/)).toBeInTheDocument();
    expect(screen.getByText(/never expires/)).toBeInTheDocument();
  });

  // The three arms of `expiryClause` are a rounding boundary, not three unrelated
  // strings — "expires in Nd" gives way to "expires today" at half a day out, which
  // is what made #2758 look like a flake. Pin each arm against a derived instant.
  it('says "expires today" inside the final half-day, not "expires in 0d" (#2758)', () => {
    sharedLinksResult = {
      data: [
        link({
          id: 's1',
          contentKind: 'schedule',
          expiresAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
        }),
      ],
      isLoading: false,
    };
    render(<ProjectSharingPage />);
    expect(screen.getByText(/expires today/)).toBeInTheDocument();
    expect(screen.queryByText(/expires in/)).not.toBeInTheDocument();
  });

  it('says "expired" once the instant has passed (#2758)', () => {
    sharedLinksResult = {
      data: [
        link({
          id: 's1',
          contentKind: 'schedule',
          expiresAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        }),
      ],
      isLoading: false,
    };
    render(<ProjectSharingPage />);
    expect(screen.getByText(/expired/)).toBeInTheDocument();
  });

  it('states the milestone reveal on a schedule row only (#2532)', () => {
    sharedLinksResult = {
      data: [
        link({ id: 'b1', contentKind: 'board', label: 'Vendor board' }),
        link({
          id: 's1',
          contentKind: 'schedule',
          label: 'Client review',
          showMilestoneDates: false,
        }),
      ],
      isLoading: false,
    };
    render(<ProjectSharingPage />);
    // Exactly one row carries the clause — the board row has no milestone lane, so
    // the clause there would be meaningless noise.
    expect(screen.getByText(/milestone dates hidden/)).toBeInTheDocument();
    expect(screen.queryByText(/milestone dates shown/)).not.toBeInTheDocument();
  });

  it('says "milestone dates shown" on a schedule row that keeps them (#2532)', () => {
    sharedLinksResult = {
      data: [link({ id: 's1', contentKind: 'schedule', showMilestoneDates: true })],
      isLoading: false,
    };
    render(<ProjectSharingPage />);
    expect(screen.getByText(/milestone dates shown/)).toBeInTheDocument();
  });

  it('creates a schedule link (with a content kind + expiry) and reveals the one-time token', async () => {
    const user = userEvent.setup();
    createMutate.mockImplementation(
      (_input, { onSuccess }: { onSuccess: (l: unknown) => void }) => {
        onSuccess({
          ...link({ contentKind: 'schedule' }),
          token: 'RAWTOKEN',
          sharePath: '/share/schedule/RAWTOKEN',
        });
      },
    );
    render(<ProjectSharingPage />);

    await user.click(screen.getByRole('button', { name: 'Create link…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Share this schedule' });
    expect(dialog).toBeInTheDocument();

    await user.type(screen.getByLabelText(/Label/), 'Client review');
    await user.click(screen.getByRole('button', { name: 'Create link' }));

    expect(createMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        label: 'Client review',
        showAssignees: false,
        contentKind: 'schedule',
        // Default nudge is a 30-day expiry (a computed ISO timestamp).
        expiresAt: expect.any(String) as unknown,
      }),
      expect.objectContaining({ onSuccess: expect.any(Function) as unknown }),
    );

    await waitFor(() =>
      expect(screen.getByText(/won.t be able to see it again/i)).toBeInTheDocument(),
    );
    const reveal = screen.getByLabelText<HTMLInputElement>('Public share link');
    expect(reveal.value).toContain('/share/schedule/RAWTOKEN');
  });

  it('renders the revealed link expiry through the user date-format preference (rule 257 / #2059)', async () => {
    const user = userEvent.setup();
    createMutate.mockImplementation(
      (_input, { onSuccess }: { onSuccess: (l: unknown) => void }) => {
        onSuccess({
          ...link({ contentKind: 'schedule', expiresAt: '2026-08-05T00:00:00Z' }),
          token: 'RAWTOKEN',
          sharePath: '/share/schedule/RAWTOKEN',
        });
      },
    );
    render(<ProjectSharingPage />);

    await user.click(screen.getByRole('button', { name: 'Create link…' }));
    await screen.findByRole('dialog', { name: 'Share this schedule' });
    await user.click(screen.getByRole('button', { name: 'Create link' }));

    await waitFor(() =>
      expect(screen.getByText(/won.t be able to see it again/i)).toBeInTheDocument(),
    );
    // Routed through the preference hook — not `new Date(...).toLocaleDateString()`.
    expect(screen.getByText(/Expires PREF\[2026-08-05T00:00:00Z\]/)).toBeInTheDocument();
  });

  it('can pick "Never" so the minted link has no expiry', async () => {
    const user = userEvent.setup();
    render(<ProjectSharingPage />);
    await user.click(screen.getByRole('button', { name: 'Create link…' }));
    await screen.findByRole('dialog', { name: 'Share this schedule' });

    await user.click(screen.getByRole('button', { name: 'Never' }));
    await user.click(screen.getByRole('button', { name: 'Create link' }));

    expect(createMutate).toHaveBeenCalledWith(
      expect.objectContaining({ contentKind: 'schedule', expiresAt: null }),
      expect.anything(),
    );
  });

  it('revokes a link after confirmation', async () => {
    const user = userEvent.setup();
    revokeMutate.mockImplementation((_id, { onSuccess }: { onSuccess: () => void }) => onSuccess());
    sharedLinksResult = { data: [link()], isLoading: false };
    render(<ProjectSharingPage />);

    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(revokeMutate).toHaveBeenCalledWith(
      'link-1',
      expect.objectContaining({ onSuccess: expect.any(Function) as unknown }),
    );
    expect(toastSuccess).toHaveBeenCalledWith('Share link revoked');
  });

  it('cancels a pending revoke without mutating', async () => {
    const user = userEvent.setup();
    sharedLinksResult = { data: [link()], isLoading: false };
    render(<ProjectSharingPage />);

    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(revokeMutate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
  });
});

describe('ProjectSharingPage — failed GET (#3542)', () => {
  const refetch = vi.fn();

  // Before the fix, `links` fell through to `?? []` on a failed GET, which read
  // identically to "No share links yet" — a lie on a 500, not a stall, but the
  // user still had no error and no way forward.
  it('renders an error with Retry, not "No share links yet", when the links GET fails', () => {
    sharedLinksResult = { data: undefined, isLoading: false, isError: true, refetch };
    render(<ProjectSharingPage />);

    expect(screen.getByText("Couldn't load share links.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText(/No share links yet/i)).not.toBeInTheDocument();
  });

  it('retries the share-links query on click', async () => {
    const user = userEvent.setup();
    sharedLinksResult = { data: undefined, isLoading: false, isError: true, refetch };
    render(<ProjectSharingPage />);

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('disables Create link and names the inherited policy when sharing is off by policy', () => {
    projectData = { effective_public_sharing: false, public_sharing: null };
    sharedLinksResult = { data: [], isLoading: false };
    render(<ProjectSharingPage />);
    const btn = screen.getByRole('button', { name: 'Create link…' });
    expect(btn).toBeDisabled();
    expect(screen.getByText(/workspace or program policy/)).toBeInTheDocument();
    expect(btn).toHaveAttribute('aria-describedby', 'sharing-blocked-reason');
  });

  it('says the project itself turned sharing off when its own override is false', () => {
    projectData = { effective_public_sharing: false, public_sharing: false };
    sharedLinksResult = { data: [], isLoading: false };
    render(<ProjectSharingPage />);
    expect(screen.getByRole('button', { name: 'Create link…' })).toBeDisabled();
    expect(screen.getByText(/turned off for this project/)).toBeInTheDocument();
  });

  it('keeps Create link enabled when sharing is allowed', () => {
    sharedLinksResult = { data: [], isLoading: false };
    render(<ProjectSharingPage />);
    expect(screen.getByRole('button', { name: 'Create link…' })).toBeEnabled();
  });

  it('lists a status-update link with its update number and revokes it (#4805)', async () => {
    const user = userEvent.setup();
    sharedLinksResult = {
      data: [link({ id: 'u1', contentKind: 'status_update', statusUpdateSeq: 3, label: '' })],
      isLoading: false,
    };
    render(<ProjectSharingPage />);
    expect(screen.getByRole('heading', { name: /Status update links/ })).toBeInTheDocument();
    expect(screen.getByText(/update 3/)).toBeInTheDocument();
    expect(screen.getByText(/share\/status-update\//)).toBeInTheDocument();
    expect(screen.queryByText(/No share links yet/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(revokeMutate).toHaveBeenCalledWith('u1', expect.anything());
  });
});

describe('cost on a status-update link (#4810)', () => {
  it('says whether each status-update link shows cost, and never says it of a board link', () => {
    sharedLinksResult = {
      isLoading: false,
      data: [
        link({ id: 'a', contentKind: 'status_update', statusUpdateSeq: 3, showCost: true }),
        link({ id: 'b', contentKind: 'status_update', statusUpdateSeq: 2, showCost: false }),
        link({ id: 'c', contentKind: 'board' }),
      ],
    };
    render(<ProjectSharingPage />);
    expect(screen.getAllByText(/cost shown/)).toHaveLength(1);
    expect(screen.getAllByText(/cost hidden/)).toHaveLength(1);
    // Neither link opted into phases, and a board link says nothing about them (#5610).
    expect(screen.getAllByText(/phases hidden/)).toHaveLength(2);
    expect(screen.queryByText(/phases shown/)).toBeNull();
  });
});
