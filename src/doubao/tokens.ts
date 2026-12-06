/**
 * Deterministic token estimation for DSH's native usage chunk.
 *
 * Doubao's work endpoint does not report per-request prompt/completion counts.
 * Estimating from the exact Harness prompt and the relayed answer keeps the
 * Host's token meter, context pressure and usage pill populated. CJK is priced
 * near one token per character and ASCII near 3.7 characters per token; every
 * non-empty string gets at least one token.
 */
import { createHash } from 'node:crypto'

function isCjkOrFullwidth(code: number): boolean {
  return (code >= 0x2E80 && code <= 0x30FF) || (code >= 0x3400 && code <= 0x4DBF)
    || (code >= 0x4E00 && code <= 0x9FFF) || (code >= 0xAC00 && code <= 0xD7AF)
    || (code >= 0xF900 && code <= 0xFAFF) || (code >= 0xFF00 && code <= 0xFFEF)
}
function isAsciiWordChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5A)
    || (code >= 0x61 && code <= 0x7A) || code === 0x5F
}
function count(text: string): number {
  let score = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) { score += 2; i += 1; continue }
    }
    if (code <= 0x20) score += 0.25
    else if (isAsciiWordChar(code)) score += 0.27
    else if (isCjkOrFullwidth(code)) score += 1
    else if (code < 0x80) score += 0.6
    else score += 0.75
  }
  return Math.max(1, Math.ceil(score))
}
const CACHE_MAX = 2048
const cache = new Map<string, number>()
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0
  if (text.length < 256) return count(text)
  const key = createHash('sha1').update(text).digest('base64url')
  const hit = cache.get(key)
  if (hit !== undefined) { cache.delete(key); cache.set(key, hit); return hit }
  const value = count(text)
  cache.set(key, value)
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return value
}
