/** Milliseconds in one second. */
export const MS_PER_SECOND = 1_000

/** Milliseconds in one minute. */
export const MS_PER_MINUTE = 60_000

/** Milliseconds in one hour. */
export const MS_PER_HOUR = 3_600_000

/** Milliseconds in one day. */
export const MS_PER_DAY = 86_400_000

/** Bytes in one kibibyte. */
export const BYTES_PER_KB = 1024

/** Bytes in one mebibyte. */
export const BYTES_PER_MB = 1024 * 1024

/**
 * Clamps `value` to the inclusive range `[min, max]`.
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/**
 * Rounds `value` to `decimals` decimal places.
 */
export function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

/**
 * Parses a finite number from a numeric value or non-empty numeric string.
 */
export function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * Parses a finite number from `value`, returning `fallback` if invalid.
 */
export function parseFiniteNumberOr(value: unknown, fallback: number): number {
  return parseFiniteNumber(value) ?? fallback
}
