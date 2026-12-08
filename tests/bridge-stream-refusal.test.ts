import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, vi } from 'vitest'
import { DoubaoClient, DoubaoError, WorkRiskDiagnosticError, type WorkGenerationLifecycle, type WorkStreamEvent } from '../src/doubao/client.js'
import { BridgeIdentityError, type BridgeTransport } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'
import { getAccountScheduler, resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import { publicError } from '../src/service.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=private-refusal-cookie', userAgent: 'Offline fixture', query: { aid: 'fixture-app', device_id: 'fixture-device' }, capturedAt: '2026-12-07' }
const model: ModelConfig = { id: 'fixture-model', modelItemKey: 'fixture-model', name: 'Offline', enabled: true, mode: 'work', source: 'manual', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const text = (value: string, type = 10000) => ({ block_type: type, block_id: 'fixture-block', content: { text_block: { text: value } } })
const refusal = { error_code: 710022004, error_msg: 'private-response-body', decision: { type: 'verify' } }
const riskFrame = frame('STREAM_ERROR', refusal)
const answer = frame('STREAM_CHUNK', text('完成')) + frame('SSE_REPLY_END', { end_type: 3 })
const identityResult = () => ({ status: 200, text: JSON.stringify({ data: { user_id_str: 'fixture-user', name: 'Offline fixture' } }) })
const ackResult = () => ({ status: 200, text: JSON.stringify({ code: 0, data: { msgs: [{ body: { agent_finished: true } }] } }) })
const collect = async (stream: AsyncIterable<WorkStreamEvent>) => { const events: WorkStreamEvent[] = []; for await (const event of stream) events.push(event); return events }

function fixture(output: string | Error = answer, contentType = 'text/event-stream', characterwise = false) {
  const state = { signed: 0, direct: 0, bodies: [] as Record<string, any>[], polled: [] as string[] }
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async (url, body) => {
      if (new URL(url).pathname === PATHS.identity) return identityResult()
      assert.equal(new URL(url).pathname, PATHS.ack)
      state.polled.push(...JSON.parse(body!).msg_ids)
      return ackResult()
    },
    stream: async function* (_url, body, _port, _signal, onResponse, _expectedUserId, onDispatch) {
      onDispatch?.()
      state.signed++
      state.bodies.push(JSON.parse(body))
      if (output instanceof Error) throw output
      onResponse?.({ status: 200, contentType })
      if (characterwise) { for (const character of output) yield character }
      else yield output
    },
  }
  const client = (accountId?: string, generationLifecycle?: WorkGenerationLifecycle) => new DoubaoClient({ session, accountId, identity: { userId: 'fixture-user' }, bridge: true, bridgePolicy: 'fallback', bridgeTransport, generationLifecycle,
    fetch: async () => { state.direct++; throw new Error('unsigned request forbidden') },
  })
  return { state, bridgeTransport, client }
}

function streamResponse(value: string, contentType?: string): Response {
  return new Response(value, { headers: contentType ? { 'content-type': contentType } : {} })
}

test.each([
  ['missing MIME', '', riskFrame, false],
  ['wrong MIME', 'application/octet-stream', riskFrame, false],
  ['plain MIME', 'text/plain; charset=utf-8', riskFrame, false],
  ['JSON-declared SSE at EOF', 'application/json; charset=utf-8', riskFrame.trimEnd(), true],
  ['comment prefix', 'text/event-stream', ': private-heartbeat\r\n\r\n' + riskFrame, false],
  ['multiline data and reordered fields', 'text/event-stream', 'data: {"error_code":710022004,\r\nid: private-frame-id\r\ndata: "decision":{"type":"verify"}}\r\nevent: STREAM_ERROR\r\n\r\n', false],
  ['single character chunks', '', ': 心跳\n\n' + riskFrame, true],
  ['EOF without delimiter', '', riskFrame.trimEnd(), false],
] as const)('a signed initial refusal with %s stops without another generation', async (_label, contentType, responseText, characterwise) => {
  const f = fixture(responseText, contentType, characterwise)
  const client = f.client()
  await assert.rejects(collect(client.streamWorkChat('private prompt', { model, requestMode: 'chat' })), error => {
    assert.ok(error instanceof WorkRiskDiagnosticError)
    assert.equal(error.code, 'RISK_CHALLENGE')
    assert.equal(error.upstreamCode, 710022004)
    assert.doesNotMatch(JSON.stringify(error) + JSON.stringify(publicError(error)), /private/)
    return true
  })
  await assert.rejects(client.getIdentity(), error => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE' && error.local)
  assert.equal(f.state.direct, 0)
  assert.equal(f.state.signed, 1)
})

test('a signer disconnect before its first byte pauses an unknown generation without inventing a risk challenge', async () => {
  const accountId = randomUUID(), f = fixture(new Error('private bridge failure'))
  try {
    await assert.rejects(collect(f.client(accountId).streamWorkChat('private prompt', { model, requestMode: 'chat' })), error =>
      error instanceof DoubaoError && ['BRIDGE_TRANSPORT', 'TRANSPORT'].includes(error.code))
    assert.throws(() => getAccountScheduler(accountId).assertAvailable(), { code: 'GENERATION_UNCONFIRMED' })
    await assert.rejects(collect(f.client(accountId).streamWorkChat('next prompt', { model, requestMode: 'chat' })), { code: 'GENERATION_UNCONFIRMED' })
    assert.equal(f.state.direct, 0)
    assert.equal(f.state.signed, 1)
  } finally { resetAccountScheduler(accountId) }
})

test.each(['BRIDGE_ACCOUNT_MISMATCH', 'BRIDGE_IDENTITY_UNCONFIRMED'] as const)('a signed credential refusal preserves %s without pausing the account', async code => {
  const accountId = randomUUID(), f = fixture(new BridgeIdentityError(code))
  const lifecycle = { beforeDispatch: vi.fn(() => 'refused-operation'), settled: vi.fn() }
  try {
    await assert.rejects(collect(f.client(accountId, lifecycle).streamWorkChat('private prompt', { model, requestMode: 'chat' })), error =>
      error instanceof DoubaoError && error.code === code && error.local)
    assert.equal(lifecycle.beforeDispatch.mock.calls.length, 1)
    assert.deepEqual(lifecycle.settled.mock.calls, [['refused-operation', 'rejected']])
    assert.doesNotThrow(() => getAccountScheduler(accountId).assertAvailable())
    assert.equal(f.state.direct, 0)
    assert.equal(f.state.signed, 1)
  } finally { resetAccountScheduler(accountId) }
})

test.each([
  ['ACK', frame('SSE_ACK', {})],
  ['empty chunk', frame('STREAM_CHUNK', {})],
  ['reasoning', frame('CHUNK_DELTA', text('私有推理', 10040))],
  ['full notification', frame('FULL_MSG_NOTIFY', {})],
  ['stream notification', frame('STREAM_MSG_NOTIFY', {})],
  ['intermediate end', frame('SSE_REPLY_END', { end_type: 1 })],
])('a signed refusal after %s never replays an accepted turn', async (_label, accepted) => {
  const f = fixture(accepted + riskFrame)
  await assert.rejects(collect(f.client().streamWorkChat('private prompt', { model, requestMode: 'chat' })), { code: 'RISK_CHALLENGE' })
  assert.equal(f.state.signed, 1)
  assert.equal(f.state.direct, 0)
})

test('task polling retains the only signed generation key', async () => {
  const f = fixture()
  const events = await collect(f.client().streamWorkChat('private task', { model, requestMode: 'task' }))
  const signedKey = f.state.bodies[0].option.unique_key
  assert.deepEqual(f.state.polled, [`${signedKey}:fixture-device:fixture-app:message:0`])
  assert.equal(events.at(-1)?.done, true)
  assert.equal(f.state.direct, 0)
  assert.equal(f.state.signed, 1)
})

test('a signed initial refusal pauses other clients sharing the account scheduler', async () => {
  vi.useFakeTimers()
  const accountId = randomUUID(), f = fixture(riskFrame)
  try {
    await assert.rejects(collect(f.client(accountId).streamWorkChat('private prompt', { model, requestMode: 'chat' })), { code: 'RISK_CHALLENGE' })
    await assert.rejects(f.client(accountId).getIdentity(), error => error instanceof DoubaoError && error.code === 'REQUEST_COOLDOWN' && error.local)
    await vi.advanceTimersByTimeAsync(120_000)
    await assert.rejects(f.client(accountId).getIdentity(), error => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE' && error.local)
    assert.equal(f.state.signed, 1)
    assert.equal(f.state.direct, 0)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test.each(['cancel', 'session-update'] as const)('a %s during signer identity verification prevents dispatch', async interruption => {
  const accountId = randomUUID(), controller = new AbortController()
  let direct = 0, signed = 0, checked = 0
  let announceCheck!: () => void
  let finishCheck!: (value: ReturnType<typeof identityResult>) => void
  const checking = new Promise<void>(resolve => { announceCheck = resolve })
  const identity = new Promise<ReturnType<typeof identityResult>>(resolve => { finishCheck = resolve })
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async url => {
      assert.equal(new URL(url).pathname, PATHS.identity)
      checked++
      announceCheck()
      return identity
    },
    stream: async function* () { signed++; yield answer },
  }
  try {
    const client = new DoubaoClient({ session, accountId, identity: { userId: 'fixture-user' }, bridgeTransport,
      fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
    })
    const pending = collect(client.streamWorkChat('private prompt', { model, requestMode: 'chat', signal: controller.signal }))
    const rejected = assert.rejects(pending, error => interruption === 'cancel'
      ? error instanceof Error && error.name === 'AbortError'
      : error instanceof DoubaoError && error.code === 'ACCOUNT_CHANGED' && error.local)
    await checking
    if (interruption === 'cancel') controller.abort()
    else resumeAccountScheduler(accountId)
    finishCheck(identityResult())
    await rejected
    assert.equal(direct, 0)
    assert.equal(checked, 1)
    assert.equal(signed, 0, 'late identity verification cannot dispatch cancelled work')
    assert.doesNotThrow(() => getAccountScheduler(accountId).assertAvailable())
  } finally { finishCheck(identityResult()); controller.abort(); resetAccountScheduler(accountId) }
})

test('risk diagnostics bound event names and discard content-type parameters and frame data', async () => {
  const secret = 'private-response-secret'
  const unknownFrames = Array.from({ length: 24 }, () => frame(`https://private.example/${secret}`, { cookie: session.cookie, device_id: secret, prompt: secret })).join('')
  const client = new DoubaoClient({ session, requestForTests: async () => streamResponse(unknownFrames + riskFrame, `text/plain; device_id=${secret}`) })
  await assert.rejects(collect(client.streamWorkChat(secret, { model, requestMode: 'chat' })), error => {
    assert.ok(error instanceof WorkRiskDiagnosticError)
    assert.equal(error.diagnostics.contentType, 'text/plain')
    assert.equal(error.diagnostics.frameEvents?.length, 16)
    assert.deepEqual(error.diagnostics.frameEvents, Array(16).fill('other'))
    assert.ok(Object.isFrozen(error.diagnostics.frameEvents))
    const serialized = JSON.stringify(error) + JSON.stringify(publicError(error))
    assert.doesNotMatch(serialized, /private-|device_id|cookie|https:/)
    assert.match(publicError(error).error, /响应类型 text\/plain；帧事件 other/)
    return true
  })
})

test('externally supplied risk diagnostics sanitize unknown MIME and event strings before retention', () => {
  const error = new WorkRiskDiagnosticError(new DoubaoError('固定风控错误', 'RISK_CHALLENGE', 429, 710022004), {
    kind: 'direct', promptBytes: 12, toolCount: 0, effort: '5', continued: false, clearContext: false, riskSource: 'upstream',
    contentType: 'application/private-cookie; secret=private-value',
    frameEvents: ['STREAM_ERROR', ...Array(30).fill('private-event')],
  })
  assert.equal(error.diagnostics.contentType, 'other')
  assert.equal(error.diagnostics.frameEvents?.length, 16)
  assert.deepEqual(error.diagnostics.frameEvents, ['STREAM_ERROR', ...Array(15).fill('other')])
  assert.doesNotMatch(JSON.stringify(error) + JSON.stringify(publicError(error)), /private/)
})

test.each(['answer', 'risk'] as const)('a silent signed task starts ACK polling and handles %s without replay', async outcome => {
  const f = fixture()
  let polls = 0
  let release!: () => void
  const outputReady = new Promise<void>(resolve => { release = resolve })
  f.bridgeTransport.stream = async function* (_url, body, _port, _signal, onResponse, _expectedUserId, onDispatch) {
    onDispatch?.()
    f.state.signed++
    f.state.bodies.push(JSON.parse(body))
    onResponse?.({ status: 200, contentType: 'text/event-stream' })
    await outputReady
    yield outcome === 'answer' ? answer : riskFrame
  }
  f.bridgeTransport.json = async url => {
    if (new URL(url).pathname === PATHS.identity) return identityResult()
    assert.equal(new URL(url).pathname, PATHS.ack)
    polls++
    release()
    return ackResult()
  }
  const pending = collect(f.client().streamWorkChat('private task', { model, requestMode: 'task' }))
  if (outcome === 'risk') await assert.rejects(pending, { code: 'RISK_CHALLENGE' })
  else assert.equal((await pending).at(-1)?.done, true)
  assert.equal(polls, 1)
  assert.equal(f.state.signed, 1)
  assert.equal(f.state.direct, 0)
})
