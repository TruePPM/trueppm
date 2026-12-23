import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { useCommandPaletteStore } from '@/stores/commandPaletteStore';
import { ScheduleSearchButton } from './ScheduleSearchButton';

describe('ScheduleSearchButton (#3895)', () => {
  beforeEach(() => useCommandPaletteStore.getState().setOpen(false));

  it('opens the command palette', () => {
    render(<ScheduleSearchButton />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Search tasks, people, epics, projects and settings' }),
    );
    expect(useCommandPaletteStore.getState().open).toBe(true);
  });
});
