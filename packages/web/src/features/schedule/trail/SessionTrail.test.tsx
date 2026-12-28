import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { SessionTrail } from './SessionTrail';
import { useTrailStore } from './trailStore';
import { expectNoAxeViolations } from '@/test/a11y';

describe('SessionTrail', () => {
  beforeEach(() => useTrailStore.getState().clear());
  afterEach(cleanup);

  it('renders nothing when no structural act has happened', () => {
    // A viewer, or anyone who has only scrolled, must not see an empty panel.
    const { container } = render(<SessionTrail projectId="p1" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows nothing for acts recorded on another project', () => {
    useTrailStore.getState().record('p1', 'Permits indented under Mobilization.', 'op-1');
    const { container } = render(<SessionTrail projectId="p2" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('carries the count in the accessible name, not just the visible text', () => {
    useTrailStore.getState().record('p1', 'Permits indented under Mobilization.');
    render(<SessionTrail projectId="p1" />);
    expect(
      screen.getByRole('button', { name: /1 structural change this session/i }),
    ).toBeInTheDocument();
  });

  it('pluralizes', () => {
    const { record } = useTrailStore.getState();
    record('p1', 'one');
    record('p1', 'two');
    render(<SessionTrail projectId="p1" />);
    expect(screen.getByRole('button', { name: /2 structural changes/i })).toBeInTheDocument();
  });

  it('lists acts newest first', async () => {
    const user = userEvent.setup();
    const { record } = useTrailStore.getState();
    record('p1', 'older act');
    record('p1', 'newer act');
    render(<SessionTrail projectId="p1" />);
    await user.click(screen.getByRole('button', { name: /2 structural changes/i }));
    const items = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(items[0]).toContain('newer act');
    expect(items[1]).toContain('older act');
  });

  it('says plainly that it is a record and not a way to reverse anything', async () => {
    // The honest half: there is no general structural undo in this tree, and an
    // Undo button here that silently did nothing would be worse than silence.
    const user = userEvent.setup();
    useTrailStore.getState().record('p1', 'Procurement deleted with 3 items under it.');
    render(<SessionTrail projectId="p1" />);
    await user.click(screen.getByRole('button', { name: /1 structural change/i }));
    expect(screen.getByRole('dialog')).toHaveTextContent(/not a way to reverse it/i);
    expect(screen.queryByRole('button', { name: /^undo/i })).not.toBeInTheDocument();
  });

  it('renders the panel OUTSIDE the trigger subtree, so no ancestor can clip it', async () => {
    // #3663: the panel used to be an in-flow `absolute right-0 w-[380px]` inside the
    // Schedule toolbar, whose wrapper is `overflow-hidden` — so a panel wider than the
    // distance from the trigger to that wrapper's edge had its left half painted
    // nowhere. jsdom has no layout and cannot measure the clip (the E2E spec asserts
    // the box), but it CAN assert the property that makes the clip impossible: only
    // leaving the subtree escapes a clipping ancestor, a `z-index` never does.
    const user = userEvent.setup();
    useTrailStore.getState().record('p1', 'an act');
    const { container } = render(<SessionTrail projectId="p1" />);
    await user.click(screen.getByRole('button', { name: /1 structural change/i }));
    const panel = screen.getByRole('dialog');
    expect(panel).toBeInTheDocument();
    await expectNoAxeViolations();
    expect(container.contains(panel)).toBe(false);
  });

  it('moves focus into the panel on open, which the portal would otherwise strand', async () => {
    // Portaled to the end of `<body>`, the panel is no longer the trigger's DOM
    // neighbour: without this, Tab from the trigger walks into the rest of the
    // toolbar and the panel's Close and Undo are reachable only from the document's
    // very end.
    const user = userEvent.setup();
    useTrailStore.getState().record('p1', 'an act');
    render(<SessionTrail projectId="p1" />);
    await user.click(screen.getByRole('button', { name: /1 structural change/i }));
    expect(screen.getByRole('dialog')).toHaveFocus();
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    useTrailStore.getState().record('p1', 'an act');
    render(<SessionTrail projectId="p1" />);
    const trigger = screen.getByRole('button', { name: /1 structural change/i });
    await user.click(trigger);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
