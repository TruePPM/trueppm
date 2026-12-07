import { afterEach, describe, expect, it, vi } from 'vitest';
import { mintIdempotencyKey } from './mintIdempotencyKey';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('mintIdempotencyKey', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses crypto.randomUUID when available', () => {
    vi.stubGlobal('crypto', { randomUUID: () => 'uuid-1' });
    expect(mintIdempotencyKey()).toBe('uuid-1');
  });

  it('falls back to a v4 UUID from getRandomValues when randomUUID is missing', () => {
    const math = vi.spyOn(Math, 'random');
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });
    expect(mintIdempotencyKey()).toMatch(V4);
    expect(math).not.toHaveBeenCalled();
  });

  it('produces unique v4 UUIDs across calls and never touches Math.random', () => {
    const real = globalThis.crypto;
    const math = vi.spyOn(Math, 'random');
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });
    const keys = new Set(Array.from({ length: 50 }, () => mintIdempotencyKey()));
    expect(keys.size).toBe(50);
    for (const k of keys) expect(k).toMatch(V4);
    expect(math).not.toHaveBeenCalled();
  });

  it('throws when Web Crypto is entirely unavailable', () => {
    vi.stubGlobal('crypto', undefined);
    expect(() => mintIdempotencyKey()).toThrow(/Web Crypto/);
  });
});
