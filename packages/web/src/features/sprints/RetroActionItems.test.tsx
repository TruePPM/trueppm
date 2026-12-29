import { render, screen } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, it, expect, vi } from 'vitest';

import type { SprintRetroActionItem } from '@/hooks/useSprints';
import { RetroActionItems, type DraftActionItem } from './RetroActionItems';

function makePersisted(over: Partial<SprintRetroActionItem> = {}): SprintRetroActionItem {
  return {
    id: 'action-1',
    text: 'Automate the deploy step',
    assignee: null,
    assignee_username: null,
    story_points: 3,
    promoted_task_id: null,
    created_at: '2026-06-20T00:00:00Z',
    ...over,
  };
}

/**
 * RetroActionItems reads the active project from the URL via useProjectId(), so it
 * is mounted under a real `/projects/:projectId` route here — the shared
 * renderWithRouter helper uses a catch-all path that would not populate the param.
 */
function renderUnderProject(
  items: DraftActionItem[],
  persisted: SprintRetroActionItem[],
  onPromote: (id: string) => void = vi.fn(),
) {
  const persistedById = new Map(persisted.map((p) => [p.id, p]));
  const element = (
    <RetroActionItems
      items={items}
      persistedById={persistedById}
      savePending={false}
      promotePending={false}
      onAdd={vi.fn()}
      onUpdate={vi.fn()}
      onRemove={vi.fn()}
      onPromote={onPromote}
    />
  );
  const router = createMemoryRouter([{ path: '/projects/:projectId/sprints', element }], {
    initialEntries: ['/projects/proj-1/sprints'],
  });
  return render(<RouterProvider router={router} />);
}

describe('RetroActionItems', () => {
  it('links a promoted action item to the schedule view by project + task hash', () => {
    const promoted = makePersisted({ promoted_task_id: 'task-abc123' });
    renderUnderProject([{ id: promoted.id, text: promoted.text, story_points: '3' }], [promoted]);

    const link = screen.getByRole('link', { name: /Open promoted task for action item 1/i });
    // Regression (#1288): this was previously href="#task-..." — a dead in-page
    // anchor that navigated nowhere. It must be a real project-scoped route.
    expect(link).toHaveAttribute('href', '/projects/proj-1/schedule#task-task-abc123');
  });

  it('shows the Promote button for a saved-but-unpromoted item', () => {
    const saved = makePersisted({ promoted_task_id: null });
    renderUnderProject([{ id: saved.id, text: saved.text, story_points: '3' }], [saved]);

    expect(
      screen.getByRole('button', { name: /Promote action item 1 to backlog/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows a visible "Save to promote" for an unsaved draft item', () => {
    renderUnderProject([{ text: 'A brand new idea', story_points: '' }], []);

    expect(screen.getByText(/Save to promote/i)).toBeInTheDocument();
  });

  it('promotes the row it is on when two rows share the same text (#4591)', () => {
    const first = makePersisted({ id: 'action-1', text: 'Same text' });
    const second = makePersisted({ id: 'action-2', text: 'Same text' });
    const onPromote = vi.fn();
    renderUnderProject(
      [
        { id: 'action-1', text: 'Same text', story_points: '' },
        { id: 'action-2', text: 'Same text', story_points: '' },
      ],
      [first, second],
      onPromote,
    );
    screen.getByRole('button', { name: /Promote action item 1 to backlog/i }).click();
    screen.getByRole('button', { name: /Promote action item 2 to backlog/i }).click();
    expect(onPromote.mock.calls).toEqual([['action-1'], ['action-2']]);
  });

  it("shows the task chip of the row's own item when texts collide", () => {
    const promoted = makePersisted({
      id: 'action-1',
      text: 'Same',
      promoted_task_id: 'task-aaa111',
    });
    const plain = makePersisted({ id: 'action-2', text: 'Same', promoted_task_id: null });
    renderUnderProject(
      [
        { id: 'action-2', text: 'Same', story_points: '' },
        { id: 'action-1', text: 'Same', story_points: '' },
      ],
      [promoted, plain],
    );
    expect(
      screen.getByRole('button', { name: /Promote action item 1 to backlog/i }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  it('keeps each input with its own draft row when an earlier row is removed', () => {
    const draft = (key: string) => ({ draftKey: key, text: key, story_points: '' });
    const list = (items: DraftActionItem[]) => (
      <MemoryRouter>
        <RetroActionItems
          items={items}
          persistedById={new Map()}
          savePending={false}
          promotePending={false}
          onAdd={vi.fn()}
          onUpdate={vi.fn()}
          onRemove={vi.fn()}
          onPromote={vi.fn()}
        />
      </MemoryRouter>
    );
    const { rerender } = render(list([draft('draft-1'), draft('draft-2')]));
    const second = screen.getByDisplayValue('draft-2');

    rerender(list([draft('draft-2')]));

    expect(screen.getByDisplayValue('draft-2')).toBe(second);
  });
});
