import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/Toast';
import { whenOnline } from './offlineUndo';

vi.mock('@/components/Toast', () => ({ toast: { error: vi.fn() } }));

const setOnline = (value: boolean) =>
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(value);

describe('whenOnline (#5618)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(toast.error).mockClear();
  });

  it('refuses offline, offers the same Undo again on reconnect, and then writes', () => {
    setOnline(false);
    const undo = vi.fn();
    const offer = vi.fn<(onClick: () => void) => void>();
    const press = whenOnline(undo, offer);
    press();
    expect(undo).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      'You’re offline — nothing was changed. Undo comes back when you reconnect.',
      10_000,
    );
    expect(offer).not.toHaveBeenCalled();

    setOnline(true);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('online'));
    expect(offer).toHaveBeenCalledTimes(1);
    offer.mock.calls[0][0]();
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it('runs a local Undo offline', () => {
    setOnline(false);
    const undo = vi.fn();
    whenOnline(undo, vi.fn(), true)();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
