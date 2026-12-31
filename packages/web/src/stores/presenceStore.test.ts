import { describe, it, expect, beforeEach } from 'vitest';
import { clearUserData } from '@/lib/queryClient';
import { selectProjectUsers, usePresenceStore } from './presenceStore';

beforeEach(() => {
  usePresenceStore.getState().reset();
});

const U1 = { user_id: '1', display_name: 'Alice' };
const U2 = { user_id: '2', display_name: 'Bob' };

describe('presenceStore', () => {
  it('starts empty', () => {
    expect(usePresenceStore.getState().users).toEqual({});
  });

  it('setUsers replaces the entire set', () => {
    usePresenceStore.getState().addUser('p1', U1);
    usePresenceStore.getState().setUsers('p1', [U2]);
    const { users } = usePresenceStore.getState();
    expect(users).toEqual({ '2': U2 });
  });

  it('addUser inserts or refreshes a user', () => {
    usePresenceStore.getState().addUser('p1', U1);
    usePresenceStore.getState().addUser('p1', { user_id: '1', display_name: 'Alice Renamed' });
    expect(usePresenceStore.getState().users['1'].display_name).toBe('Alice Renamed');
  });

  it('removeUser deletes by id and is a no-op if absent', () => {
    usePresenceStore.getState().setUsers('p1', [U1, U2]);
    usePresenceStore.getState().removeUser('p1', '1');
    expect(usePresenceStore.getState().users).toEqual({ '2': U2 });
    usePresenceStore.getState().removeUser('p1', 'missing');
    expect(usePresenceStore.getState().users).toEqual({ '2': U2 });
  });

  it("never hands one project the other project's list", () => {
    usePresenceStore.getState().setUsers('p1', [U1]);
    expect(selectProjectUsers('p2')(usePresenceStore.getState())).toEqual({});
    expect(selectProjectUsers(undefined)(usePresenceStore.getState())).toEqual({});

    usePresenceStore.getState().removeUser('p2', '1');
    expect(selectProjectUsers('p1')(usePresenceStore.getState())).toEqual({ '1': U1 });

    // A join for another project starts its own list.
    usePresenceStore.getState().addUser('p2', U2);
    expect(usePresenceStore.getState()).toMatchObject({ projectId: 'p2', users: { '2': U2 } });
  });

  it('is emptied when user data is cleared', () => {
    usePresenceStore.getState().setUsers('p1', [U1]);
    clearUserData();
    expect(usePresenceStore.getState()).toMatchObject({ projectId: null, users: {} });
  });
});
