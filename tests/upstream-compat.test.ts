import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { DoubaoClient, DoubaoError, WorkRiskDiagnosticError, type WorkStreamEvent } from '../src/doubao/client.js'
import { buildWorkBody, PATHS, record } from '../src/doubao/protocol.js'
import { publicError } from '../src/service.js'
import type { ModelConfig } from '../src/types.js'

const session = {
  cookie: 'sessionid=private-compat-cookie', userAgent: 'Own Browser/147', referer: 'https://www.doubao.com/chat/',
  query: { aid: 'own-app', real_aid: 'own-app', device_id: 'own-device', fp: 'own-fingerprint', pc_version: 'own-version' }, capturedAt: '2026-12-04',
}
const model: ModelConfig = {
  id: 'glm-work', modelItemKey: 'person-glm-fixture', name: 'GLM fixture', mode: 'work', source: 'manual', enabled: true,
  contextWindow: 128000, maxTokens: 8192, images: false, tools: true, reasoning: true, thinking: 'enabled',
  reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '5', name: '高', level: 5 }, { id: '7', name: '最高', level: 7 }],
}
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const text = (value: string, id: string): string => frame('STREAM_CHUNK', { block_type: 10000, block_id: id, content: { text_block: { text: value } } })
const end = frame('SSE_REPLY_END', { end_type: 3 })
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => {
  const events: WorkStreamEvent[] = []; for await (const event of stream) events.push(event); return events
}

test.each([undefined, { conversationId: 'existing-chat', sectionId: 'section-one', messageIndex: 2 }])('ordinary work chat keeps the selected model, effort and own web identity without a task runtime (%j)', async conversation => {
  const paths: string[] = []
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    const target = new URL(String(url)); paths.push(target.pathname)
    assert.equal(target.pathname, PATHS.chat, 'ordinary chat must never poll local commands')
    for (const [key, value] of Object.entries(session.query)) assert.equal(target.searchParams.get(key), value)
    assert.equal(new Headers(init?.headers).get('user-agent'), session.userAgent)
    assert.equal(new Headers(init?.headers).get('origin'), 'https://www.doubao.com')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.option.model_config.model_item_key, model.modelItemKey)
    assert.equal(body.option.model_config.reasoning_effort, 7)
    assert.equal(body.option.aggregate_params.reasoning_effort, '7')
    assert.equal(body.option.aggregate_params.mode_id, '3')
    assert.equal(body.option.conversation_mode, 2)
    assert.equal(body.option.aggregate_params.conversation_mode, '2')
    assert.equal(body.option.support_lazy_fetch_stream, false)
    assert.equal(body.option.general_task_param, undefined)
    assert.equal(body.ext.general_task_param, undefined)
    assert.doesNotMatch(JSON.stringify(body), /sandbox_id|agent_workspace|dsh-doubao-task|enable_sandbox/)
    assert.equal(body.client_meta.conversation_id, conversation?.conversationId ?? '')
    assert.equal(body.option.need_create_conversation, !conversation)
    return new Response(text('OK', 'answer') + end)
  } })
  const events = await collect(client.streamWorkChat('reply OK', { model, requestMode: 'chat', reasoningEffort: 'max', conversation }))
  assert.equal(events.map(event => event.text ?? '').join(''), 'OK')
  assert.deepEqual(events.at(-1), { done: true })
  assert.deepEqual(paths, [PATHS.chat])
})

test('native task bodies retain the private runtime and paired command parameters', () => {
  const body = buildWorkBody('use the declared tool', { model, requestMode: 'task', runtimeRoot: '/private/runtime', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' })
  const option = record(body.option)!, task = record(option.general_task_param)!
  assert.equal(option.support_lazy_fetch_stream, true)
  assert.equal(record(task.client_option)?.enable_sandbox, true)
  assert.equal(record(task.client_option)?.workspace, '/private/runtime')
  assert.equal(record(body.ext)?.general_task_param, JSON.stringify(task))
})

test.each([
  { saved: undefined, cookie: 'verify_own-cookie-fingerprint', expected: 'verify_own-cookie-fingerprint' },
  { saved: 'observed-request-fp', cookie: 'verify_own-cookie-fingerprint', expected: 'observed-request-fp' },
  { saved: undefined, cookie: 'not-a-verification-fingerprint', expected: null },
  { saved: undefined, cookie: undefined, expected: null },
])('missing fp uses only this login cookie and preserves an observed request value (%j)', async ({ saved, cookie, expected }) => {
  const query: Record<string, string> = { aid: 'own-app', device_id: '123456789' }
  if (saved) query.fp = saved
  const ownSession = { ...session, query, cookie: 'sessionid=private-cookie' + (cookie ? `; s_v_web_id=${cookie}` : '') }
  const client = new DoubaoClient({ session: ownSession, requestForTests: async url => {
    assert.equal(new URL(String(url)).searchParams.get('fp'), expected)
    return new Response(text('OK', 'answer') + end)
  } })
  await collect(client.streamWorkChat('OK', { model, requestMode: 'chat' }))
  assert.equal(ownSession.query.fp, saved, 'request repair must not mutate the saved session or persist credentials')
})

test('ordinary mode carries adapter text tools without starting a native task runtime', async () => {
  const paths: string[] = []
  const toolReply = '```doubao-tool\n{"name":"read_file","arguments":{"path":"/Users/example/project/file.ts"}}\n```'
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    paths.push(new URL(String(url)).pathname)
    assert.equal(paths.at(-1), PATHS.chat)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.option.general_task_param, undefined)
    assert.equal(body.ext.general_task_param, undefined)
    return new Response(text(toolReply, 'tool-reply') + end)
  } })
  const events = await collect(client.streamWorkChat('use the declared text tool', { model, requestMode: 'chat', declaredTools: [{ type: 'function', function: { name: 'read_file' } }] }))
  assert.equal(events.map(event => event.text ?? '').join(''), toolReply)
  assert.deepEqual(events.at(-1), { done: true })
  assert.deepEqual(paths, [PATHS.chat])
})

test('the billed model probe sends exactly one ordinary chat request', async () => {
  let requests = 0
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    requests++
    assert.equal(new URL(String(url)).pathname, PATHS.chat)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.option.general_task_param, undefined)
    return new Response(text('OK', 'answer') + end)
  } })
  assert.ok((await client.testModel(model)).latencyMs >= 0)
  assert.equal(requests, 1)
})

test('intermediate reply boundaries never truncate the rest of the response', async () => {
  const client = new DoubaoClient({ session, requestForTests: async () => new Response(
    text('first ', 'first') + frame('SSE_REPLY_END', { end_type: 1 })
    + text('second ', 'second') + frame('SSE_REPLY_END', { end_type: '2' })
    + text('last', 'last') + end + text('must not be consumed', 'after-final'),
  ) })
  const events = await collect(client.streamWorkChat('reply', { model, requestMode: 'chat' }))
  assert.equal(events.map(event => event.text ?? '').join(''), 'first second last')
  assert.equal(events.filter(event => event.done).length, 1)
})

test.each([{}, { end_type: 1 }, { end_type: 2 }, { end_type: 'invalid' }])('EOF after a non-final boundary is not success (%j)', async boundary => {
  const events: WorkStreamEvent[] = []
  const client = new DoubaoClient({ session, requestForTests: async () => new Response(text('partial', 'answer') + frame('SSE_REPLY_END', boundary)) })
  await assert.rejects((async () => { for await (const event of client.streamWorkChat('reply', { model, requestMode: 'chat' })) events.push(event) })(), { code: 'STREAM_CLOSED' })
  assert.ok(!events.some(event => event.done || event.handoff))
})

test('ordinary chat forwards text before the upstream response completes', async () => {
  let push: ReadableStreamDefaultController<Uint8Array> | undefined
  const client = new DoubaoClient({ session, requestForTests: async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { push = controller; controller.enqueue(new TextEncoder().encode(text('live', 'answer'))) } })) })
  const iterator = client.streamWorkChat('reply', { model, requestMode: 'chat' })
  assert.deepEqual((await iterator.next()).value, { text: 'live', reasoning: '' })
  push!.enqueue(new TextEncoder().encode(end))
  push!.close()
  assert.deepEqual((await iterator.next()).value, { done: true })
  assert.equal((await iterator.next()).done, true)
})

test.each(['sse', 'json-200', 'json-403', 'json-429'] as const)('risk classification retains the upstream evidence across %s envelopes', async transport => {
  for (const [decision, expected] of [
    [undefined, 'REQUEST_RESTRICTED'], [{ type: 'verify', subtype: 'device' }, 'RISK_CHALLENGE'], [{ type: 'verify', subtype: 'frequency' }, 'REQUEST_RATE_LIMITED'],
  ] as const) {
    let requests = 0
    const payload = { error_detail: { error_code: 710022004, error_msg: session.cookie, extra: { decision: decision ? JSON.stringify({ ...decision, challenge: 'private-challenge' }) : undefined } } }
    const client = new DoubaoClient({ session, requestForTests: async () => {
      requests++
      return transport === 'sse' ? new Response(frame('STREAM_ERROR', payload)) : Response.json(payload, { status: Number(transport.slice(5)) })
    } })
    await assert.rejects(collect(client.streamWorkChat('private prompt', { model, requestMode: 'chat' })), error => {
      assert.ok(error instanceof WorkRiskDiagnosticError)
      assert.equal(error.code, expected)
      assert.equal(error.status, 429)
      assert.equal(error.diagnostics.riskSource, 'upstream')
      assert.equal(error.diagnostics.requestMode, 'chat')
      assert.doesNotMatch(JSON.stringify(error) + error.message, /private-|重新登录|积分不足/)
      if (!decision) assert.doesNotMatch(error.message, /要求.*验证/)
      return true
    })
    await assert.rejects(client.getIdentity(), error => error instanceof DoubaoError && error.code === expected)
    assert.equal(requests, 1, 'risk must not automatically replay or submit another request')
  }
})

test.each(['REQUEST_RESTRICTED', 'REQUEST_RATE_LIMITED'] as const)('public errors keep %s distinct from quota exhaustion', code => {
  const safe = publicError(new DoubaoError('private upstream message', code, 429))
  assert.equal(safe.code, code)
  assert.equal(safe.status, 429)
  assert.doesNotMatch(safe.error, /private|额度不足|重新登录/)
})

test('unknown JSON business errors never expose the raw upstream explanation', async () => {
  const client = new DoubaoClient({ session, requestForTests: async () => Response.json({ code: 999999, msg: 'private prompt device_id=own-device https://private.example/secret' }) })
  await assert.rejects(collect(client.streamWorkChat('private prompt', { model, requestMode: 'chat' })), error => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'UPSTREAM_ERROR')
    assert.equal(error.upstreamCode, 999999)
    assert.doesNotMatch(error.message, /private|own-device|https:|device_id/)
    return true
  })
})

test.each([400, 401, 413])('HTTP %i fails immediately even if its JSON error body never ends', async status => {
  let cancelled = false
  const client = new DoubaoClient({ session, requestForTests: async () => new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { status, headers: { 'content-type': 'application/json' } }) })
  await assert.rejects(collect(client.streamWorkChat('OK', { model, requestMode: 'chat' })), error => error instanceof DoubaoError && error.status === status)
  assert.equal(cancelled, true)
})

test('a stalled 429 JSON error body is bounded separately from the work request timeout', async () => {
  vi.useFakeTimers()
  try {
    let cancelled = false, started: () => void = () => {}
    const ready = new Promise<void>(resolve => { started = resolve })
    const client = new DoubaoClient({ session, requestForTests: async () => { started(); return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { status: 429, headers: { 'content-type': 'application/json' } }) } })
    const failed = assert.rejects(collect(client.streamWorkChat('OK', { model, requestMode: 'chat' })), { code: 'RATE_LIMITED', status: 429 })
    await ready
    await vi.advanceTimersByTimeAsync(2000)
    await failed
    assert.equal(cancelled, true)
  } finally { vi.useRealTimers() }
})
