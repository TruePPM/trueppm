import { act } from '@testing-library/react';
import { vi } from 'vitest';

/** Presses an Undo with no connection, then lets any write it started reach its mock (#5618). */
export async function pressOffline(press: () => void): Promise<void> {
  const offline = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
  await act(async () => {
    press();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  offline.mockRestore();
}
