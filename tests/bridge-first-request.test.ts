import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, vi } from 'vitest'
import { DoubaoClient, DoubaoError, type WorkStreamEvent } from '../src/doubao/client.js'
import type { BridgeTransport } from '../src/doubao/bridge.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-first-request', userAgent: 'Offline', query: { aid: 'offline-app', device_id: 'offline-device' }, capturedAt: '2026-12-07' }
const identity = { userId: 'same-account' }
const model: ModelConfig = { id: '9', modelItemKey: '9', name: 'Offline', enabled: true, mode: 'work', source: 'remote', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const answer = 'event: STREAM_CHUNK\ndata: {"block_type":10000,"block_id":"answer","content":{"text_block":{"text":"OK"}}}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n'
const risk = { code: 710022004, decision: { type: 'verify', subtype: 'device' } }
const collect = async (events: AsyncIterable<WorkStreamEvent>) => { const result: WorkStreamEvent[] = []; for await (const event of events) result.push(event); return result }
const bridge = (stream: BridgeTransport['stream']): BridgeTransport => ({
  available: async () => true, ensure: async () => true,
  json: async () => ({ status: 200, text: JSON.stringify({ data: { name: 'Offline', user_id_str: identity.userId } }) }),
  stream,
})

test('fresh clients sign their first model test and Harness generation without an unsigned probe', async () => {
  let direct = 0, signed = 0
  const transport = bridge(async function* () { signed++; yield answer })
  for (const requestKind of ['model-test', 'harness', 'model-test'] as const) {
    const client = new DoubaoClient({ session, identity, bridge: true, bridgeTransport: transport,
      fetch: async () => { direct++; return Response.json(risk, { status: 429 }) },
    })
    const result = await collect(client.streamWorkChat('hi', { model, requestMode: 'chat', requestKind }))
    assert.equal(result.map(event => event.text ?? '').join(''), 'OK')
  }
  assert.equal(signed, 3)
  assert.equal(direct, 0)
})

test('a first signed generation that disconnects before any response never replays unsigned', async () => {
  let direct = 0, signed = 0
  const client = new DoubaoClient({ session, identity, bridge: true,
    bridgeTransport: bridge(async function* () { signed++; throw new Error('disconnected after dispatch') }),
    fetch: async () => { direct++; return new Response(answer) },
  })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), (error: unknown) => error instanceof DoubaoError && error.code === 'BRIDGE_TRANSPORT')
  assert.equal(signed, 1)
  assert.equal(direct, 0)
})

test.each([200, 403, 429])('signed HTTP %s JSON verification enters the shared account pause without replay', async status => {
  vi.useFakeTimers()
  try {
    let direct = 0, signed = 0
    const accountId = randomUUID()
    const transport = bridge(async function* (_url, _body, _port, _signal, onResponse) {
      signed++
      onResponse?.({ status, contentType: 'application/json' })
      yield JSON.stringify(risk)
    })
    const options = { session, identity, accountId, bridge: true, bridgeTransport: transport,
      fetch: async () => { direct++; return new Response(answer) },
    }
    await assert.rejects(collect(new DoubaoClient(options).streamWorkChat('hi', { model, requestMode: 'chat' })), (error: unknown) => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE')
    await vi.advanceTimersByTimeAsync(10_000)
    await assert.rejects(new DoubaoClient(options).getQuota(), (error: unknown) => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE' && error.local)
    assert.equal(signed, 1)
    assert.equal(direct, 0)
  } finally { vi.useRealTimers() }
})

test('a signed 429 freezes the account before its stalled body is read and cancels that body at the error deadline', async () => {
  vi.useFakeTimers()
  try {
    let headerSeen!: () => void
    const headers = new Promise<void>(resolve => { headerSeen = resolve })
    let pageSignal: AbortSignal | undefined
    let direct = 0
    const transport = bridge(async function* (_url, _body, _port, signal, onResponse) {
      pageSignal = signal
      onResponse?.({ status: 429, contentType: 'application/json' })
      headerSeen()
      await new Promise<void>((_resolve, reject) => {
        const abort = () => reject(signal?.reason ?? new DOMException('aborted', 'AbortError'))
        if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
      })
    })
    const options = { session, identity, accountId: randomUUID(), bridge: true, bridgeTransport: transport,
      fetch: async () => { direct++; return new Response(answer) },
    }
    const pending = collect(new DoubaoClient(options).streamWorkChat('hi', { model, requestMode: 'chat' })).catch((error: unknown) => error)
    await headers
    await assert.rejects(new DoubaoClient(options).getQuota(), (error: unknown) => error instanceof DoubaoError && error.code === 'REQUEST_COOLDOWN' && error.retryAfterMs === 10_000)
    await vi.advanceTimersByTimeAsync(2000)
    const failure = await pending
    assert.ok(failure instanceof DoubaoError)
    assert.equal(failure.code, 'RATE_LIMITED')
    assert.equal(pageSignal?.aborted, true)
    assert.equal(direct, 0)
  } finally { vi.useRealTimers() }
})

test('an empty signed response preserves its HTTP status and never retries another transport', async () => {
  let direct = 0
  const client = new DoubaoClient({ session, identity, bridge: true,
    bridgeTransport: bridge(async function* (_url, _body, _port, _signal, onResponse) { onResponse?.({ status: 204, contentType: '' }) }),
    fetch: async () => { direct++; return new Response(answer) },
  })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), (error: unknown) => error instanceof DoubaoError && error.code === 'EMPTY_RESPONSE')
  assert.equal(direct, 0)
})
