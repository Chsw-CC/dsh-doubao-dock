import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, vi } from 'vitest'
import { DoubaoClient, type WorkStreamEvent } from '../src/doubao/client.js'
import type { BridgeTransport } from '../src/doubao/bridge.js'
import { getAccountScheduler, resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-bridge-session', userAgent: 'Offline', query: { aid: 'fixture-app', device_id: 'fixture-device' }, capturedAt: '2026-12-07' }
const identity = { userId: 'fixture-user' }
const identityPayload = { code: 0, data: { name: 'Offline', user_id_str: identity.userId } }
const model: ModelConfig = { id: 'fixture-model', modelItemKey: 'fixture-model', name: 'Offline', enabled: true, mode: 'work', source: 'manual', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const collect = async (stream: AsyncIterable<WorkStreamEvent>) => { for await (const _event of stream) { /* Drain the generation. */ } }
const bridge = (stream: BridgeTransport['stream']): BridgeTransport => ({
  available: async () => true, ensure: async () => true,
  json: async () => ({ status: 200, text: JSON.stringify(identityPayload) }),
  stream,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test('late signed HTTP 429 headers from the previous login cannot cool or pause the renewed session', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  const started = deferred<AbortSignal>()
  const releaseHeaders = deferred<void>()
  let direct = 0, signed = 0, closed = false
  try {
    const transport = bridge(async function* (_url, _body, _port, signal, onResponse) {
      signed++
      assert.ok(signal)
      started.resolve(signal)
      try {
        // A response already on its way can arrive after cancellation or renewal.
        await releaseHeaders.promise
        onResponse?.({ status: 429, contentType: 'application/json' })
        yield JSON.stringify({ code: 710022004, decision: { type: 'verify' } })
      } finally { closed = true }
    })
    const old = new DoubaoClient({ session, identity, accountId, bridge: true, bridgeTransport: transport,
      fetch: async () => { direct++; return Response.json(identityPayload) },
    })
    const failed = assert.rejects(collect(old.streamWorkChat('old request', { model, requestMode: 'chat' })), { code: 'ACCOUNT_CHANGED', status: 409, local: true })
    const pageSignal = await started.promise
    resumeAccountScheduler(accountId)
    assert.equal(pageSignal.aborted, true)
    releaseHeaders.resolve()
    await failed
    assert.equal(closed, true)
    assert.doesNotThrow(() => getAccountScheduler(accountId).assertAvailable())

    let freshRequests = 0
    const fresh = new DoubaoClient({ session: { ...session, cookie: 'sessionid=renewed-bridge-session' }, accountId,
      requestForTests: async () => { freshRequests++; return Response.json(identityPayload) },
    })
    const completed = fresh.getIdentity()
    await vi.advanceTimersByTimeAsync(1000)
    assert.equal((await completed).userId, identity.userId)
    assert.equal(freshRequests, 1)
    assert.equal(getAccountScheduler(accountId).backoff().retryAfterMs, 10_000, 'obsolete signed headers must not advance cooldown escalation')
    assert.equal(signed, 1)
    assert.equal(direct, 0, 'renewal must never replay the old generation through the unsigned transport')
  } finally {
    releaseHeaders.resolve()
    resetAccountScheduler(accountId)
    vi.useRealTimers()
  }
})

test.each(['before-headers', 'after-200-headers', 'after-429-headers'] as const)('cancelling a signed generation %s aborts its page request without unsigned replay', async phase => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  const started = deferred<AbortSignal>()
  const controller = new AbortController()
  let direct = 0, signed = 0, closed = false
  try {
    const transport = bridge(async function* (_url, _body, _port, signal, onResponse) {
      signed++
      assert.ok(signal)
      try {
        if (phase !== 'before-headers') onResponse?.({ status: phase === 'after-429-headers' ? 429 : 200, contentType: phase === 'after-429-headers' ? 'application/json' : 'text/event-stream' })
        started.resolve(signal)
        await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(signal.reason)
          if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
        })
      } finally { closed = true }
    })
    const client = new DoubaoClient({ session, identity, accountId, bridge: true, bridgeTransport: transport,
      fetch: async () => { direct++; return Response.json(identityPayload) },
    })
    const failed = assert.rejects(collect(client.streamWorkChat('cancelled request', { model, requestMode: 'chat', signal: controller.signal })), { name: 'AbortError' })
    const pageSignal = await started.promise
    await vi.advanceTimersByTimeAsync(0)
    assert.equal(pageSignal.aborted, false)
    controller.abort()
    await failed
    assert.equal(pageSignal.aborted, true)
    assert.equal(closed, true)
    assert.equal(signed, 1)
    assert.equal(direct, 0)
  } finally {
    controller.abort()
    resetAccountScheduler(accountId)
    vi.useRealTimers()
  }
})
