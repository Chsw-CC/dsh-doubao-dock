import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, vi } from 'vitest'
import { DoubaoClient, DoubaoError, WorkRiskDiagnosticError, type WorkStreamEvent } from '../src/doubao/client.js'
import type { BridgeTransport } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'
import { resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-fallback-response', userAgent: 'Offline', query: { aid: 'offline-app', device_id: 'offline-device' }, capturedAt: '2026-12-07' }
const identity = { userId: 'same-account' }
const model: ModelConfig = { id: '9', modelItemKey: '9', name: 'Offline', enabled: true, mode: 'work', source: 'remote', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
const risk = { code: 710022004, decision: { type: 'verify', subtype: 'device' } }
const refusal = `event: STREAM_ERROR\ndata: ${JSON.stringify(risk)}\n\n`
const collect = async (stream: AsyncIterable<WorkStreamEvent>) => { for await (const _event of stream) { /* Drain the generation. */ } }

test.each([204, 413])('a signed HTTP %s preserves its failure without unsigned fallback', async status => {
  let direct = 0, signed = 0
  const bridgeTransport: BridgeTransport = {
    ensure: async () => true, available: async () => true,
    json: async () => ({ status: 200, text: JSON.stringify({ data: { name: 'Offline', user_id_str: identity.userId } }) }),
    stream: async function* (_url, _body, _port, _signal, onResponse) {
      signed++
      onResponse?.({ status, contentType: 'application/json' })
      if (status !== 204) yield '{}'
    },
  }
  const client = new DoubaoClient({ session, identity, bridge: true, bridgePolicy: 'fallback' as const, bridgeTransport,
    fetch: async () => { direct++; return new Response(refusal, { headers: { 'content-type': 'text/event-stream' } }) },
  })
  await assert.rejects(collect(client.streamWorkChat('offline prompt', { model, requestMode: 'chat' })), error =>
    error instanceof DoubaoError && error.code === (status === 413 ? 'CONTEXT_WINDOW_EXCEEDED' : 'EMPTY_RESPONSE'))
  assert.equal(direct, 0)
  assert.equal(signed, 1)
})

test.each(['answer', 'risk'] as const)('signed SSE mislabeled JSON keeps its original key without replay (%s)', async result => {
  let direct = 0, signed = 0, signedKey = ''
  const polled: string[] = []
  const bridgeTransport: BridgeTransport = {
    ensure: async () => true, available: async () => true,
    json: async (url, body) => {
      if (new URL(url).pathname === PATHS.identity) return { status: 200, text: JSON.stringify({ data: { name: 'Offline', user_id_str: identity.userId } }) }
      assert.equal(new URL(url).pathname, PATHS.ack)
      polled.push(...JSON.parse(body!).msg_ids)
      return { status: 200, text: JSON.stringify({ code: 0, data: { msgs: [{ body: { agent_finished: true } }] } }) }
    },
    stream: async function* (_url, body, _port, _signal, onResponse) {
      signed++
      signedKey = JSON.parse(body).option.unique_key
      onResponse?.({ status: 200, contentType: 'application/json' })
      yield result === 'risk' ? refusal : 'event: STREAM_CHUNK\ndata: {"block_type":10000,"block_id":"answer","content":{"text_block":{"text":"OK"}}}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n'
    },
  }
  const client = new DoubaoClient({ session, identity, bridge: true, bridgePolicy: 'fallback' as const, bridgeTransport,
    fetch: async () => { direct++; return new Response(refusal, { headers: { 'content-type': 'text/event-stream' } }) },
  })
  const pending = collect(client.streamWorkChat('offline prompt', { model, requestMode: 'task' }))
  if (result === 'risk') await assert.rejects(pending, error => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE')
  else {
    await pending
    assert.deepEqual(polled, [`${signedKey}:offline-device:offline-app:message:0`])
  }
  assert.equal(direct, 0)
  assert.equal(signed, 1)
})

test.each([200, 403, 429].flatMap(status => (['chat', 'task'] as const).map(requestMode => ({ status, requestMode }))))(
  'signed HTTP $status JSON refusal in $requestMode pauses the account without replay',
  async ({ status, requestMode }) => {
    vi.useFakeTimers()
    const accountId = randomUUID()
    let direct = 0, signed = 0, signedKey = ''
    const bridgeTransport: BridgeTransport = {
      ensure: async () => true,
      available: async () => true,
      json: async url => {
        assert.equal(new URL(url).pathname, PATHS.identity, 'a refused generation must not start task polling')
        return { status: 200, text: JSON.stringify({ data: { name: 'Offline', user_id_str: identity.userId } }) }
      },
      stream: async function* (_url, body, _port, _signal, onResponse) {
        signed++
        signedKey = JSON.parse(body).option.unique_key
        onResponse?.({ status, contentType: 'application/json' })
        yield JSON.stringify(risk)
      },
    }
    const options = { session, identity, accountId, bridge: true, bridgePolicy: 'fallback' as const, bridgeTransport,
      fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
    }
    try {
      await assert.rejects(collect(new DoubaoClient(options).streamWorkChat('offline prompt', { model, requestMode })), error => {
        assert.ok(error instanceof WorkRiskDiagnosticError)
        assert.equal(error.code, 'RISK_CHALLENGE')
        assert.equal(error.upstreamCode, 710022004)
        assert.equal(error.diagnostics.contentType, 'application/json')
        return true
      })
      assert.ok(signedKey, 'the only dispatched generation owns the task key')
      await vi.advanceTimersByTimeAsync(120_000)
      await assert.rejects(new DoubaoClient(options).getQuota(), error => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE' && error.local)
      assert.equal(direct, 0)
      assert.equal(signed, 1)
    } finally {
      resetAccountScheduler(accountId)
      vi.useRealTimers()
    }
  },
)
