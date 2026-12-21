type CacheEntry = {
  expiresAt: number;
  value: unknown;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();
const DEFAULT_TTL_MS = 30_000;
const MAX_ENTRIES = 256;

export async function cachedFirestoreRequest<T>(
  key: string,
  load: () => Promise<T>,
  ttlMs = DEFAULT_TTL_MS
): Promise<T> {
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value as T;
  if (cached) cache.delete(key);

  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;

  const request = load().then((value) => {
    cache.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (cache.size > MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    return value;
  }).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, request);
  return request;
}

export function invalidateFirestoreCache(keyOrPrefix: string): void {
  for (const key of cache.keys()) {
    if (key === keyOrPrefix || key.startsWith(keyOrPrefix)) cache.delete(key);
  }
}

export function clearFirestoreCache(): void {
  cache.clear();
  inFlight.clear();
}
