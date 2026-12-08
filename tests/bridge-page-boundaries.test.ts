import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { test, vi } from 'vitest'
import { bridgeAvailable, jsonPageProgram, streamPageProgram } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'

const identity = { code: 0, data: { user_id_str: 'selected-user', name: '测试账号' } }

function runJson(fetcher: typeof fetch, expectedUserId?: string) {
  return runInNewContext(jsonPageProgram(`https://www.doubao.com${PATHS.identity}`, undefined, undefined, undefined, expectedUserId), {
    window: { location: new URL('https://www.doubao.com/chat/') }, URL,
    fetch: fetcher, AbortController, TextDecoder, setTimeout, clearTimeout,
  }) as Promise<{ status: number; text: string; identityError?: string }>
}

test('signed JSON reads enforce the byte limit before transferring a result over CDP', async () => {
  let cancelled = false, pulls = 0
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) { if (pulls++) controller.close(); else controller.enqueue(new Uint8Array(8_388_609)) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  }, { highWaterMark: 0 }))
  const result = await runJson(async () => response)
  assert.equal(result.status, 0)
  assert.match(result.text, /byte limit/)
  assert.equal(cancelled, true)
  assert.equal(response.body?.locked, false)
})

test('signed JSON reads preserve exact limits, a split BOM and fragmented UTF-8', async () => {
  const bytes = new TextEncoder().encode('\uFEFF' + JSON.stringify(identity))
  const result = await runJson(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
    controller.close()
  } })), 'selected-user')
  assert.deepEqual(JSON.parse(result.text), identity)
  const exact = 'x'.repeat(8_388_608)
  assert.equal((await runJson(async () => new Response(exact))).text.length, exact.length)
})

test.each(['json', 'stream'] as const)('%s identity guard rejects an oversized body before a business request', async kind => {
  let cancelled = false, business = 0, pulls = 0
  const oversized = new TextEncoder().encode(JSON.stringify({ ...identity, padding: 'x'.repeat(1_048_576) }))
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) { if (pulls++) controller.close(); else controller.enqueue(oversized) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  }, { highWaterMark: 0 }))
  const fetcher: typeof fetch = async url => {
    if (new URL(String(url)).pathname === PATHS.identity) return response
    business++
    return Response.json({ code: 0 })
  }
  const events: Array<Record<string, unknown>> = []
  let complete!: () => void
  const finished = new Promise<void>(resolve => { complete = resolve })
  const window = { location: new URL('https://www.doubao.com/chat/'), push: (value: string) => {
    events.push(JSON.parse(value)); complete()
  } }
  const program = kind === 'json'
    ? jsonPageProgram('https://www.doubao.com/request', '{}', undefined, undefined, 'selected-user')
    : streamPageProgram('https://www.doubao.com/request', '{}', 'push', undefined, 'selected-user')
  const result = await runInNewContext(program, { window, URL, fetch: fetcher, AbortController, TextDecoder, setTimeout, clearTimeout })
  if (kind === 'stream') await finished
  assert.equal(kind === 'json' ? result.identityError : events[0]?.c, 'BRIDGE_IDENTITY_UNCONFIRMED')
  assert.equal(business, 0)
  assert.equal(cancelled, true)
  assert.equal(response.body?.locked, false)
})

test('the page JSON deadline cancels a stalled reader even if the body ignores fetch cancellation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let cancelled = false
    const response = new Response(new ReadableStream<Uint8Array>({
      cancel() { cancelled = true; return new Promise(() => {}) },
    }))
    const pending = runJson(async () => response)
    await vi.advanceTimersByTimeAsync(30_000)
    const result = await pending
    assert.equal(result.status, 0)
    assert.equal(cancelled, true)
    assert.equal(response.body?.locked, false)
  } finally { vi.useRealTimers() }
})

test('debug-target discovery cancels oversized and failed HTTP bodies', async () => {
  try {
    for (const status of [200, 503]) {
      let cancelled = false, pulls = 0
      const response = new Response(new ReadableStream<Uint8Array>({
        pull(controller) { if (pulls++) controller.close(); else controller.enqueue(new Uint8Array(1_048_577)) },
        cancel() { cancelled = true; return new Promise(() => {}) },
      }, { highWaterMark: 0 }), { status })
      vi.stubGlobal('fetch', async () => response)
      assert.equal(await bridgeAvailable(), false)
      assert.equal(cancelled, true)
      assert.equal(response.body?.locked, false)
    }
  } finally { vi.unstubAllGlobals() }
})
