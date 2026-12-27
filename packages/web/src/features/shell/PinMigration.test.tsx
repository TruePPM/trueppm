import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PinMigration } from './PinMigration';

const ctx = vi.hoisted(() => ({ demo: false, loading: false, error: false, migrate: vi.fn() }));

vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: { id: 1 } }) }));
vi.mock('@/hooks/useDemoMode', () => ({
  useDemoMode: () => ({ isDemoReadOnly: ctx.demo, isLoading: ctx.loading, isError: ctx.error }),
}));
vi.mock('@/hooks/usePinMigration', () => ({ usePinMigration: ctx.migrate }));

describe('PinMigration', () => {
  beforeEach(() => {
    ctx.demo = false;
    ctx.loading = false;
    ctx.error = false;
    ctx.migrate.mockReset();
  });

  it.each([
    ['a normal install', false, false, true],
    ['the read-only demo', true, false, false],
    ['the edition still loading', false, true, false],
  ])('on %s the legacy-pin upload is gated correctly', (_label, demo, loading, enabled) => {
    ctx.demo = demo;
    ctx.loading = loading;
    render(<PinMigration />);
    expect(ctx.migrate).toHaveBeenCalledWith(enabled);
  });

  it('skips the upload when the edition read failed, since a demo cannot be ruled out', () => {
    ctx.error = true;
    render(<PinMigration />);
    expect(ctx.migrate).toHaveBeenCalledWith(false);
  });
});
