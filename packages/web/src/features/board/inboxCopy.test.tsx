import { act, render, screen } from '@testing-library/react';
import { DndContext } from '@dnd-kit/core';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { BacklogBand } from './BacklogBand';
import { inboxCopyFor, InboxCopyContext } from './inboxCopy';

function renderBand(methodology: string) {
  return render(
    <InboxCopyContext.Provider value={inboxCopyFor(methodology)}>
      <DndContext>
        <BacklogBand
          tasks={[]}
          isDragActive={false}
          isOver={false}
          phaseColorFor={() => '#000'}
          onCardFocus={vi.fn()}
          onCardClick={vi.fn()}
          onQuickCapture={vi.fn()}
        />
      </DndContext>
    </InboxCopyContext.Provider>,
  );
}

describe('BacklogBand copy by methodology', () => {
  beforeEach(() => localStorage.clear());

  it('uses no inbox, ideas or backlog wording on a waterfall project', () => {
    const { container } = renderBand('WATERFALL');
    expect(screen.getByText('Not started')).toBeInTheDocument();
    expect(screen.getByRole('complementary')).toHaveAccessibleName('0 tasks not started');
    const said = [
      container.textContent,
      ...Array.from(container.querySelectorAll('[aria-label], [placeholder]')).map(
        (el) => `${el.getAttribute('aria-label')} ${el.getAttribute('placeholder')}`,
      ),
    ].join(' ');
    expect(said).not.toMatch(/inbox|idea|backlog/i);
  });

  it.each(['AGILE', 'HYBRID'])('keeps the inbox heading on %s', (methodology) => {
    renderBand(methodology);
    expect(screen.getByText('Inbox · backlog')).toBeInTheDocument();
  });

  it('writes singular and plural counts', () => {
    const copy = inboxCopyFor('WATERFALL');
    expect(copy.countSentence(1)).toBe('1 task not started');
    expect(copy.countSentence(4)).toBe('4 tasks not started');
    expect(copy.toolbarCount(4)).toBe('4 not started');
  });
});

describe('holding-list count filter', () => {
  beforeEach(() => localStorage.clear());

  it('is described on keyboard focus of the rail count', () => {
    renderBand('AGILE');
    const counted = screen.getByRole('img', { name: '0 ideas in the inbox' });
    expect(counted).toHaveAttribute('tabindex', '0');
    act(() => counted.focus());
    expect(counted).toHaveAccessibleDescription(inboxCopyFor('AGILE').countFilter);
  });
});

describe('Next up count filter', () => {
  it('does not claim "Not started" on waterfall, where that heads the holding list', () => {
    const waterfall = inboxCopyFor('WATERFALL');
    expect(waterfall.queueHeading).toMatch(/^Not started/);
    expect(waterfall.nextUpFilter).toMatch(/To do column/);
    expect(waterfall.nextUpFilter).not.toMatch(/Not started/i);
  });

  it('keeps the status wording on the inbox methodologies', () => {
    expect(inboxCopyFor('AGILE').nextUpFilter).toMatch(/Not started status/);
  });
});
