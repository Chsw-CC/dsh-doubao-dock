import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DoubaoClient, DoubaoError, type WorkStreamEvent } from '../src/doubao/client.js'
import type { BridgeTransport } from '../src/doubao/bridge.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-bridge-safety', userAgent: 'Offline', query: { aid: 'offline-app', device_id: 'offline-device' }, capturedAt: '2026-12-06' }
const model: ModelConfig = { id: '9', modelItemKey: '9', name: 'Offline', enabled: true, mode: 'work', source: 'remote', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const answer = frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer', content: { text_block: { text: 'done' } } }) + frame('SSE_REPLY_END', { end_type: 3 })
const risk = () => Response.json({ code: 710022004, decision: { type: 'verify' } }, { status: 429 })
async function collect(events: AsyncIterable<WorkStreamEvent>) { for await (const _event of events) { /* Drain the generation. */ } }

test('switching the official client account invalidates the next bridge request immediately', async () => {
  let officialUser = 'u1', direct = 0, streamed = 0, checked = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true, ensure: async () => true,
    json: async () => { checked++; return { status: 200, text: JSON.stringify({ data: { name: 'Offline', user_id_str: officialUser } }) } },
    stream: async function* () { streamed++; yield answer },
  }
  const client = new DoubaoClient({ session, bridge: true, bridgePolicy: 'fallback' as const, identity: { userId: 'u1' }, bridgeTransport, fetch: async () => { direct++; return risk() } })
  await collect(client.streamWorkChat('first', { model, requestMode: 'chat' }))
  officialUser = 'u2'
  await assert.rejects(collect(client.streamWorkChat('second', { model, requestMode: 'chat' })), (error: unknown) => error instanceof DoubaoError && error.code === 'BRIDGE_ACCOUNT_MISMATCH' && error.local)
  assert.equal(streamed, 1, 'the second prompt must never reach the other account')
  assert.equal(direct, 0)
  assert.ok(checked >= 2)
})

test('a signed bridge generation failure before its first byte never replays the request', async () => {
  let direct = 0, streamed = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true, ensure: async () => true,
    json: async () => ({ status: 200, text: JSON.stringify({ data: { name: 'Offline', user_id_str: 'u1' } }) }),
    stream: async function* () {
      streamed++
      if (streamed > 1) throw new Error('page accepted the request then disconnected')
      yield answer
    },
  }
  const client = new DoubaoClient({ session, bridge: true, bridgePolicy: 'fallback' as const, identity: { userId: 'u1' }, bridgeTransport, fetch: async () => { direct++; return risk() } })
  await collect(client.streamWorkChat('first generation', { model, requestMode: 'chat' }))
  await assert.rejects(collect(client.streamWorkChat('must run only once', { model, requestMode: 'chat' })), (error: unknown) => error instanceof DoubaoError && error.code === 'BRIDGE_TRANSPORT' && error.local)
  assert.equal(direct, 0, 'an ambiguous dispatched bridge failure must not send a direct request')
  assert.equal(streamed, 2, 'an ambiguous dispatched bridge failure must not start another bridge generation')
})

test.each(['SSE_ACK', 'STREAM_CHUNK'])('a risk error after %s in the same network chunk never triggers bridge replay', async event => {
  let streamed = 0, direct = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true, ensure: async () => true,
    json: async () => ({ status: 200, text: JSON.stringify({ data: { name: 'Offline', user_id_str: 'u1' } }) }),
    stream: async function* () { streamed++; yield frame(event, accepted) + frame('STREAM_ERROR', { error_code: 710022004, decision: { type: 'verify' } }) },
  }
  const accepted = event === 'SSE_ACK' ? {} : { block_type: 10000, block_id: 'partial', content: { text_block: { text: 'accepted' } } }
  const client = new DoubaoClient({ session, bridge: true, bridgePolicy: 'fallback' as const, identity: { userId: 'u1' }, bridgeTransport, fetch: async () => { direct++; throw new Error('unsigned generation forbidden') } })
  await assert.rejects(collect(client.streamWorkChat('accepted already', { model, requestMode: 'chat' })), (error: unknown) => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE')
  assert.equal(streamed, 1)
  assert.equal(direct, 0)
})
