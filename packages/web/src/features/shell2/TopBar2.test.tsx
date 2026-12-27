import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useCommandPaletteStore } from '@/stores/commandPaletteStore';
import { TopBar2 } from './TopBar2';

let mockBreakpoint = 'sm';
// The demo marker has its own spec and needs a QueryClient.
vi.mock('@/features/shell/DemoMarker', () => ({ DemoMarker: () => null }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => mockBreakpoint }));
vi.mock('@/features/shell/useLocationModel', () => ({
  useLocationModel: () => ({ suppressed: false, leaf: 'My Work', program: null, project: null }),
}));
vi.mock('./StatusSlot', () => ({ StatusSlot: () => null }));
vi.mock('@/features/shell/CreateMenu', () => ({ CreateMenu: () => null }));
vi.mock('@/features/shell/UserMenu', () => ({ UserMenu: () => <div data-testid="user-menu" /> }));

afterEach(() => {
  useCommandPaletteStore.getState().setOpen(false);
  mockBreakpoint = 'sm';
});

// Both triggers carry the same name and only CSS (which jsdom does not apply)
// hides one, so pick by the breakpoint class.
function searchTrigger(at: 'phone' | 'desktop') {
  return screen
    .getAllByRole('button', { name: 'Search tasks, people, epics, projects and settings' })
    .find((b) => b.classList.contains('md:hidden') === (at === 'phone'))!;
}

describe('TopBar2 phone quick-find (#1592)', () => {
  it('shows a Search icon button on a phone that opens the palette by tap', () => {
    render(<TopBar2 />);
    const btn = searchTrigger('phone');
    expect(btn).toHaveAttribute('aria-haspopup', 'dialog');
    // 44px target, and hidden from md up where the labelled ⌘K trigger takes over.
    expect(btn.className).toContain('h-11');
    expect(btn.className).toContain('w-11');
    expect(btn.className).toContain('md:hidden');
    expect(useCommandPaletteStore.getState().open).toBe(false);
    fireEvent.click(btn);
    expect(useCommandPaletteStore.getState().open).toBe(true);
  });

  it('keeps the desktop trigger alongside it, opening the same palette', () => {
    mockBreakpoint = 'lg';
    render(<TopBar2 />);
    fireEvent.click(searchTrigger('desktop'));
    expect(useCommandPaletteStore.getState().open).toBe(true);
  });
});
