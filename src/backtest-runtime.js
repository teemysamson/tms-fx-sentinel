export function minimumKvExpirationTtl(ttlSeconds) {
  const requested = Number(ttlSeconds);
  if (!Number.isFinite(requested) || requested < 1) {
    throw new RangeError("KV lock TTL must be a positive number of seconds.");
  }
  // Cloudflare KV requires expiration_ttl >= 60 seconds. The logical lock
  // timestamp remains independently controlled by the requested TTL.
  return Math.max(60, Math.ceil(requested) + 30);
}

export function rotatingSymbols(symbols, start, count) {
  if (!Array.isArray(symbols) || symbols.length === 0) return [];
  const offset = ((Math.trunc(Number(start) || 0) % symbols.length) + symbols.length) % symbols.length;
  const size = Math.max(0, Math.min(symbols.length, Math.trunc(Number(count) || 0)));
  return Array.from({ length: size }, (_, index) => symbols[(offset + index) % symbols.length]);
}
