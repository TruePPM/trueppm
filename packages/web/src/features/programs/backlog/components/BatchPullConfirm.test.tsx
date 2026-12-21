/**
 * Batch pull confirm (#1993): one bounded request for every ticked item, the
 * server's all-or-nothing refusal shown in place, and a row checkbox that does
 * not select the row underneath it.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BacklogItem, MemberProject } from '../types';
import { BacklogListRow } from './BacklogListRow';
import { BatchPullConfirm } from './BatchPullConfirm';
import { BatchSelectionBar } from './BatchSelectionBar';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { post } }));

function item(id: string, title: string): BacklogItem {
  return {
    id,
    programId: 'p1',
    title,
    itemType: 'story',
    status: 'PROPOSED',
    tags: [],
    priorityRank: 1,
    serverVersion: 1,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

const ITEMS = [item('a', 'First'), item('b', 'Second')];
const PROJECTS: MemberProject[] = [{ id: 'proj-1', name: 'Avionics' }];

function renderConfirm(onPulled = vi.fn()) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BatchPullConfirm
        programId="p1"
        items={ITEMS}
        projects={PROJECTS}
        onCancel={vi.fn()}
        onPulled={onPulled}
      />
    </QueryClientProvider>,
  );
  return onPulled;
}

describe('BatchPullConfirm', () => {
  // Braces matter: a function returned from beforeEach runs as a teardown.
  beforeEach(() => {
    post.mockReset();
  });

  it('sends one request naming every item and the target', async () => {
    post.mockResolvedValue({ data: { results: [] } });
    const onPulled = renderConfirm();

    fireEvent.click(screen.getByRole('button', { name: 'Pull 2 to Avionics' }));

    await waitFor(() => expect(onPulled).toHaveBeenCalledWith(2, PROJECTS[0]));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Pull 2 to Avionics' })).toBeEnabled(),
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/programs/p1/backlog-items/pull-batch/', {
      project_id: 'proj-1',
      item_ids: ['a', 'b'],
    });
  });

  it("shows the server's refusal and does not report a pull", async () => {
    post.mockRejectedValue({
      response: { data: { detail: '1 of the selected items can no longer be pulled.' } },
    });
    const onPulled = renderConfirm();

    fireEvent.click(screen.getByRole('button', { name: 'Pull 2 to Avionics' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('can no longer be pulled');
    expect(onPulled).not.toHaveBeenCalled();
  });

  it('does not claim an outcome when the server never answered', async () => {
    post.mockRejectedValue(new Error('Network Error'));
    renderConfirm();

    fireEvent.click(screen.getByRole('button', { name: 'Pull 2 to Avionics' }));

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't confirm the pull");
  });
});

describe('batch selection controls', () => {
  it('ticking a row does not select it', () => {
    const onSelect = vi.fn();
    const onToggle = vi.fn();
    render(
      <BacklogListRow
        item={ITEMS[0]}
        selected={false}
        dim={false}
        query=""
        canEdit
        pending={false}
        draggable={false}
        isDropTarget={false}
        onSelect={onSelect}
        onPull={vi.fn()}
        onToggleChecked={onToggle}
      />,
    );

    const box = screen.getByRole('checkbox', { name: 'Select First' });
    fireEvent.click(box);
    fireEvent.keyDown(box, { key: ' ' });

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('takes focus back when the confirm closes', () => {
    const props = { count: 2, onPull: vi.fn(), onClear: vi.fn() };
    const { rerender } = render(<BatchSelectionBar {...props} confirmOpen />);
    rerender(<BatchSelectionBar {...props} confirmOpen={false} />);
    expect(screen.getByRole('button', { name: 'Pull 2 to project' })).toHaveFocus();
  });

  it('refuses more than the server bound', () => {
    render(
      <BatchSelectionBar count={101} confirmOpen={false} onPull={vi.fn()} onClear={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: 'Pull 101 to project' })).toBeDisabled();
  });
});
