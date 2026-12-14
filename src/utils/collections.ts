/**
 * Trims, deduplicates, and optionally truncates a list of strings.
 */
export function dedupeWithLimit(items: Iterable<string>, limit?: number): string[] {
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
    return dedupeWithLimit(
      value.map((item) => String(item ?? '')),
      limit,
    )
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
