import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { LivePresence } from './LivePresence';

vi.mock('@/hooks/useProjectPresence', () => ({
  useProjectPresence: () => [
    { user_id: '7', display_name: 'Me Myself' },
    { user_id: '9', display_name: 'Dana Li' },
  ],
}));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: { id: 7 } }) }));

describe('LivePresence', () => {
  beforeEach(() => useWsConnectionStore.setState({ state: 'live' }));

  it('counts everyone viewing and draws only the others', () => {
    render(<LivePresence projectId="p1" />);
    expect(screen.getByRole('img', { name: /Live — connected, 2 viewing/ })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Dana Li viewing' })).toBeInTheDocument();
  });

  it('claims no live channel when the socket is not live', () => {
    useWsConnectionStore.setState({ state: 'refused' });
    render(<LivePresence projectId="p1" />);
    expect(screen.queryByRole('img', { name: /viewing/ })).toBeNull();
  });
});
