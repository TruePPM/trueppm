import { useRef } from 'react';
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react';
import { formatChord } from '@/lib/platform';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { ScheduleCoachBar } from './ScheduleCoachBar';
import { ROW_VOCABULARY } from '../rowVocabulary';

describe('ScheduleCoachBar', () => {
  afterEach(cleanup);

  function Host({ bar }: { bar: boolean }) {
    const fallback = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={fallback}>Display</button>
        <button>Elsewhere</button>
        {bar && (
          <ScheduleCoachBar
            onDismiss={() => {}}
            onShowCheatsheet={() => {}}
            focusFallbackRef={fallback}
          />
        )}
      </>
    );
  }

  it('names the menu that brings it back', () => {
    render(
      <ScheduleCoachBar
        onDismiss={() => {}}
        onShowCheatsheet={() => {}}
        restoreFrom="the More menu"
      />,
    );
    expect(
      screen.getByRole('button', { name: /bring it back from the More menu$/ }),
    ).toBeInTheDocument();
  });

  it('hands focus to the fallback when it is removed while holding it', () => {
    // The `T4` path: the last row is deleted by someone else and the bar goes.
    const { rerender } = render(<Host bar />);
    // Focusing opens the control's tooltip, which is a state change.
    act(() => screen.getByRole('button', { name: /bring it back from Display options/i }).focus());
    rerender(<Host bar={false} />);
    expect(screen.getByRole('button', { name: 'Display' })).toHaveFocus();
  });

  it('takes no focus when it appears, or when removed with focus elsewhere', () => {
    const { rerender } = render(<Host bar={false} />);
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    elsewhere.focus();
    rerender(<Host bar />);
    expect(elsewhere).toHaveFocus();
    rerender(<Host bar={false} />);
    expect(elsewhere).toHaveFocus();
  });

  it('teaches the gesture a static screen cannot show', () => {
    render(<ScheduleCoachBar onDismiss={() => {}} onShowCheatsheet={() => {}} />);
    // The row controls only appear on hover, so nothing else can announce them.
    expect(screen.getByText('+ ⇤ ⇥ ◆')).toBeInTheDocument();
    // #3020: the indent chip names ⌥→, the key that is actually bound. It
    // shipped as ⇥, and Tab is bound to nothing on purpose — binding it
    // reproduces the WCAG 2.1.2 keyboard trap fixed in #2192/#2727. The
    // liveness property is gated in scheduleTeachingChords.test.tsx; this pins
    // the specific string a reader sees.
    expect(screen.getByText(formatChord('alt+ArrowRight'))).toBeInTheDocument();
    expect(screen.getByText('the one above becomes a phase')).toBeInTheDocument();
    expect(screen.getByText('wrap them in a phase')).toBeInTheDocument();
  });

  it('does not teach the row cluster as the only way to insert (#3264)', () => {
    render(<ScheduleCoachBar onDismiss={() => {}} onShowCheatsheet={() => {}} />);
    expect(screen.getByRole('group', { name: 'How the outline works' })).toHaveTextContent(
      `insert (or “${ROW_VOCABULARY.create.toolbarButton}”), move, milestone`,
    );
  });

  it('groups its lines under a real accessible name, not a discarded aria-label', () => {
    // `role="group"` is load-bearing, not decoration: a bare <div> maps to
    // `role="generic"`, which is name-PROHIBITED, so the `aria-label` was being
    // dropped outright and a screen-reader user met the two buttons with no
    // container context. Without this assertion the role can be deleted and
    // every other test in the tree stays green.
    render(<ScheduleCoachBar onDismiss={() => {}} onShowCheatsheet={() => {}} />);
    expect(screen.getByRole('group', { name: 'How the outline works' })).toBeInTheDocument();
  });

  it('says where the bar went, so dismissing it is not a one-way door', () => {
    // The strip this replaces could only be dismissed; a keyboard user who hid
    // it had no route back to the surface that explained the keyboard.
    render(<ScheduleCoachBar onDismiss={() => {}} onShowCheatsheet={() => {}} />);
    expect(
      screen.getByRole('button', { name: /bring it back from Display options/i }),
    ).toBeInTheDocument();
  });

  it('surfaces its label via Tooltip, not a bare title (#2454)', () => {
    render(<ScheduleCoachBar onDismiss={() => {}} onShowCheatsheet={() => {}} />);
    const dismiss = screen.getByRole('button', { name: /bring it back from Display options/i });
    expect(dismiss).not.toHaveAttribute('title');
    fireEvent.focus(dismiss);
    // describe={false}: the tooltip restates the aria-label, so the panel is
    // aria-hidden and must be queried directly rather than via getByRole.
    expect(document.querySelector('[role="tooltip"]')).toHaveTextContent('Hide the how-to bar');
  });

  it('dismisses', async () => {
    const onDismiss = vi.fn();
    const user = userEvent.setup();
    render(<ScheduleCoachBar onDismiss={onDismiss} onShowCheatsheet={() => {}} />);
    await user.click(screen.getByRole('button', { name: /Hide the how-to bar/i }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it('opens the full cheatsheet', async () => {
    const onShowCheatsheet = vi.fn();
    const user = userEvent.setup();
    render(<ScheduleCoachBar onDismiss={() => {}} onShowCheatsheet={onShowCheatsheet} />);
    await user.click(screen.getByRole('button', { name: /How this works/i }));
    expect(onShowCheatsheet).toHaveBeenCalled();
  });
});
