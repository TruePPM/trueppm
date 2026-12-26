import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScrollLinkedCardIntoView } from './useScrollLinkedCardIntoView';

function Probe({ cardId }: { cardId: string | null }) {
  useScrollLinkedCardIntoView();
  return cardId ? <div data-board-card={cardId} data-testid="card" /> : null;
}

const scroll = vi.fn();
beforeEach(() => {
  scroll.mockReset();
  Element.prototype.scrollIntoView = scroll;
});
afterEach(() => {
  // jsdom has no scrollIntoView; leave it as found.
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

const at = (search: string, card: string | null) => (
  <MemoryRouter initialEntries={[`/projects/p1/board${search}`]}>
    <Probe cardId={card} />
  </MemoryRouter>
);

describe('useScrollLinkedCardIntoView', () => {
  it('scrolls the linked card into view', () => {
    render(at('?task=t1', 't1'));
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalledWith({ block: 'center', inline: 'center' });
  });

  it('waits for a card that renders later, then scrolls once', () => {
    const { rerender } = render(at('?task=t1', null));
    expect(scroll).not.toHaveBeenCalled();
    rerender(at('?task=t1', 't1'));
    rerender(at('?task=t1', 't1'));
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('does nothing without a ?task= link, or for a different card', () => {
    render(at('', 't1'));
    render(at('?task=other', 't1'));
    expect(scroll).not.toHaveBeenCalled();
  });
});
