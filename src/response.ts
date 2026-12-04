/** Read a bounded UTF-8 response without waiting for an uncooperative body to cancel. */
export async function readBoundedResponse(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid response byte limit.')
  signal?.throwIfAborted()
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let complete = false
  let abort: (() => void) | undefined
  const cancelled = signal ? new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  }) : undefined
  try {
    for (;;) {
      const next = reader.read()
      const { done, value } = await (cancelled ? Promise.race([next, cancelled]) : next)
      if (done) { complete = true; break }
      size += value.byteLength
      if (size > maxBytes) throw new Error('Response body exceeds the byte limit.')
      chunks.push(value)
    }
    signal?.throwIfAborted()
    return new TextDecoder().decode(Buffer.concat(chunks, size))
  } finally {
    if (abort) signal?.removeEventListener('abort', abort)
    if (!complete) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
