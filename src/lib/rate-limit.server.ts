/**
 * Tiny in-memory sliding-window rate limiter (per server instance).
 *
 * Serverless instances are short-lived and not shared, so this is a
 * best-effort guard against accidental loops / spam, not a security
 * boundary. Returns true when the call is allowed.
 */
const buckets = new Map<string, number[]>();

export function rateLimit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    buckets.set(key, hits);
    return false;
  }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 5000) {
    // Drop the oldest keys to bound memory.
    for (const k of Array.from(buckets.keys()).slice(0, 1000)) buckets.delete(k);
  }
  return true;
}
