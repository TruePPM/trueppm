/**
 * Mint an idempotency key for a write (an RFC 4122 v4 UUID).
 *
 * `crypto.randomUUID` only exists in secure contexts (https or localhost), so a
 * self-hosted install on plain http lacks it. `crypto.getRandomValues` is available in
 * insecure contexts too, so the fallback builds the v4 UUID from it. There is
 * deliberately no `Math.random` path: a key must come from a cryptographic RNG.
 */
export function mintIdempotencyKey(): string {
  if (typeof crypto === 'undefined') {
    throw new Error('Web Crypto is unavailable; cannot mint an idempotency key');
  }
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
