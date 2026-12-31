import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { WorkFlyout } from './WorkFlyout';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(() => new Promise(() => {})) },
}));
vi.mock('./workModel', () => ({
  WORK_PATH: '/work',
  useWorkModel: () => ({
    rows: { pinned: [], programs: [] },
    loading: false,
    failed: false,
    refetch: vi.fn(),
    cutoff: { shown: 200, total: 201 },
  }),
}));

describe('WorkFlyout cut-off project list (#5619)', () => {
  it('says the list is cut off', async () => {
    renderWithProvidersAndRouter(
      <WorkFlyout
        item={{ key: 'work', label: 'Work', to: '/work', active: false, Icon: () => null }}
      />,
    );
    fireEvent.focus(screen.getByRole('link', { name: 'Work' }));
    expect(
      await screen.findByText('Showing 200 of 201 projects — type to search the rest'),
    ).toBeInTheDocument();
  });
});
