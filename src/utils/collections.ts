/**
 * Deduplicates an iterable of items by a string key, skipping empty keys and
 * optionally capping the resulting array length.
 */
export function dedupeByKey<T>(
  items: Iterable<T>,
  getKey: (item: T) => string,
  limit?: number,
): T[] {
  const seen = new Set<string>()
  const result: T[] = []
  for (const item of items) {
    const key = getKey(item)
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(item)
    if (limit !== undefined && result.length >= limit) break
  }
  return result
}

/**
 * Inserts or refreshes `key` in a capacity-bounded LRU `Map`, evicting the oldest entry
 * when `maxSize` would be exceeded.
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value
    if (oldestKey !== undefined) {
      map.delete(oldestKey)
    }
  }
  map.set(key, value)
}

/**
 * Trims, deduplicates, and optionally truncates a list of strings.
 */
export function dedupeWithLimit(items: Iterable<unknown>, limit?: number): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    const trimmed = String(item ?? '').trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (limit !== undefined && result.length >= limit) break
  }
  return result
}

/**
 * Normalizes an unknown value into a deduplicated string array.
 * Accepts string arrays or comma/newline-delimited strings.
 */
export function normalizeStringList(value: unknown, limit?: number): string[] {
  if (Array.isArray(value)) {
    return dedupeWithLimit(value, limit)
  }
  if (typeof value === 'string') {
    return dedupeWithLimit(value.split(/[,，\n]/), limit)
  }
  return []
}

/**
 * Merges `additions` onto `base`, removing duplicates and optionally capping length.
 */
export function mergeUniqueStrings(
  base: Iterable<string>,
  additions: Iterable<string>,
  limit?: number,
): string[] {
  return dedupeWithLimit([...base, ...additions], limit)
}

/**
 * Unwraps OneBot / NTQQ action response envelopes of the shape `{ data: payload }`.
 */
export function unwrapOneBotPayload(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && 'data' in raw) {
    const data = (raw as { data?: unknown }).data
    return data !== undefined ? data : raw
  }
  return raw
}
