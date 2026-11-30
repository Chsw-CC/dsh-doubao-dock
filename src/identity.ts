/** Never use a rounded numeric ID to identify or merge account sessions. */
export function parseUserId(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length ? value : undefined
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined
}
