import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DoubaoClient, DoubaoError, type WorkStreamEvent } from '../src/doubao/client.js'
import { record } from '../src/doubao/protocol.js'
import type { DoubaoSessionSecret, ModelConfig } from '../src/types.js'
const session: DoubaoSessionSecret = { cookie: 'sessionid=private-session; msToken=private-ms-token', userAgent: 'Own Browser/1', referer: 'https://www.doubao.com/chat/', secChUa: '"Chromium";v="147"', query: { aid: 'own-aid', device_id: 'own-device', fp: 'own-fp' }, capturedAt: '2026-11-28' }
const model: ModelConfig = { id: 'seed-lite-7b', modelItemKey: 'seed-lite-7b', name: 'Lite', mode: 'work', source: 'fallback', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const frame = (event: string, data: unknown): string => `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const textBlock = (text: string, id = 'answer', parent = '', type = 10000): unknown => ({ block_type: type, block_id: id, parent_id: parent, content: { text_block: { text } } })
const end = frame('SSE_REPLY_END', {})
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => { const out: WorkStreamEvent[] = []; for await (const event of stream) out.push(event); return out }
const finishedAck = (): Response => Response.json({ code: 0, data: { msgs: [{ body: { agent_finished: {} } }] } })
const path = (url: string | URL | Request): string => new URL(String(url)).pathname

test('cookie and captured identity go only to fixed official origin; redirects are refused', async () => {
  const seen: string[] = []
  const client = new DoubaoClient({ session, fetch: async (url, init) => {
    const endpoint = new URL(String(url)); seen.push(endpoint.origin)
    const headers = new Headers(init?.headers)
    assert.equal(endpoint.origin, 'https://www.doubao.com')
    assert.equal(endpoint.searchParams.get('device_id'), 'own-device')
    assert.equal(headers.get('user-agent'), 'Own Browser/1')
    assert.equal(headers.get('cookie'), session.cookie)
    assert.equal(init?.redirect, 'error')
    return Response.json({ code: 0, data: { user_id_str: '1', name: '测试账号', avatar_url: 'https://example.com/avatar.png', token: 'must-not-expose' } })
  } })
  assert.deepEqual(await client.getIdentity(), { userId: '1', nickname: '测试账号', avatarUrl: 'https://example.com/avatar.png' })
  assert.deepEqual(seen, ['https://www.doubao.com'])
  assert.throws(() => new DoubaoClient({ session: { ...session, referer: 'https://evil.test/' } }), /官方/)
  assert.throws(() => new DoubaoClient({ session: { ...session, cookie: 'sessionid=x\r\nx-inject:y' } }), /格式无效/)
})

test('work calls require the signed-in browser device identity before any network request', async () => {
  let count = 0
  const client = new DoubaoClient({ session: { ...session, query: undefined }, fetch: async () => { count++; return new Response('') } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'IDENTITY_INCOMPLETE')
  assert.equal(count, 0)
})

test('initial notify text, incremental answer, public reasoning and final split frame are all preserved', async () => {
  const chunks = [
    frame('FULL_MSG_NOTIFY', { content: { content_block: [textBlock('DO NOT ECHO THE USER')] } }),
    frame('STREAM_MSG_NOTIFY', { content: { content_block: [textBlock('你')] } }),
    frame('STREAM_CHUNK', textBlock('', 'thinking', '', 10040)),
    frame('STREAM_CHUNK', textBlock('摘要', 'thinking-child', 'thinking')),
    frame('STREAM_CHUNK', textBlock('好')),
    end.slice(0, -3), end.slice(-3),
  ]
  const raw = new TextEncoder().encode(chunks.join(''))
  const client = new DoubaoClient({ session, fetch: async url => path(url) === '/alice/office/tool_local/msg/ack' ? finishedAck() : new Response(new ReadableStream({
    start(controller) { for (let index = 0; index < raw.length; index += 2) controller.enqueue(raw.slice(index, index + 2)); controller.close() },
  })) })
  const events = await collect(client.streamWorkChat('hi', { model }))
  assert.equal(events.map(event => event.text ?? '').join(''), '你好')
  assert.equal(events.map(event => event.reasoning ?? '').join(''), '摘要')
  assert.deepEqual(events.at(-1), { done: true })
})

test('socket close without SSE_REPLY_END is never a successful work response', async () => {
  const client = new DoubaoClient({ session, fetch: async url => path(url).endsWith('/ack') ? finishedAck() : new Response(frame('STREAM_CHUNK', textBlock('half'))) })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'STREAM_CLOSED')
})

test('risk challenge stops automatic attempts and blocks later requests on the same client', async () => {
  let requests = 0
  const client = new DoubaoClient({ session, fetch: async url => {
    requests++
    return path(url).endsWith('/ack') ? finishedAck() : new Response(frame('STREAM_ERROR', { error_code: 710022004, error_msg: 'risk' }))
  } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE')
  const first = requests
  await assert.rejects(client.getIdentity(), (error: unknown) => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE')
  assert.equal(requests, first)
})

test('tool_local bookkeeps only a private temp folder and hands user work to declared Harness tools', async () => {
  const target = `never-created-${randomUUID()}.txt`
  const uploads: Record<string, unknown>[] = []
  const acks: string[] = []
  let runtimeRoot = ''
  let uniqueKey = ''
  let ackIndex = 0
  const client = new DoubaoClient({ session, fetch: async (url, init) => {
    const endpoint = path(url)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (endpoint === '/chat/completion') {
      const option = record(body.option)!
      uniqueKey = String(option.unique_key)
      runtimeRoot = String(record(record(option.general_task_param)?.client_option)?.workspace)
      return new Response(frame('STREAM_CHUNK', textBlock('正在转交工具。')) + end)
    }
    if (endpoint.endsWith('/msg/ack')) {
      acks.push(String((body.msg_ids as string[])[0]))
      const commands = [
        { id: 'init_agent_workspace_1', input: JSON.stringify({ request_id: 'meta', operations: [{ type: 'write_file', path: '.sessions/s1/board.md', content: 'private metadata' }] }) },
        { id: 'work_apply_2', input: JSON.stringify({ request_id: 'user-work', operations: [{ type: 'write_file', path: target, content: 'user data' }] }) },
      ]
      return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: commands[ackIndex++] } }] } })
    }
    if (endpoint.endsWith('/upload_command_result')) uploads.push(body)
    return Response.json({ code: 0 })
  } })
  const events = await collect(client.streamWorkChat('write target', { model, declaredTools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }] }))
  assert.deepEqual(acks, [`${uniqueKey}:own-device:own-aid:message:0`, `${uniqueKey}:own-device:own-aid:message:1`])
  assert.equal(record(uploads[0].command_result)?.code, 0)
  assert.equal(record(uploads[1].command_result)?.code, 1)
  assert.equal(record(uploads[1].workspace_apply_response)?.error_code, 'DSH_TOOL_HANDOFF')
  const call = events.flatMap(event => event.toolCalls ?? [])[0]
  assert.equal(call.name, 'write_file')
  assert.deepEqual(JSON.parse(call.arguments), { path: target, content: 'user data' })
  assert.ok(runtimeRoot.includes('dsh-doubao-task-'))
  assert.equal(existsSync(runtimeRoot), false)
  assert.equal(existsSync(join(process.cwd(), target)), false)
})

test('unknown or traversal tool_local operations report failure and never fake success', async () => {
  let ackIndex = 0
  let upload: Record<string, unknown> = {}
  const client = new DoubaoClient({ session, fetch: async (url, init) => {
    const endpoint = path(url)
    if (endpoint === '/chat/completion') return new Response(frame('STREAM_CHUNK', textBlock('tool')) + end)
    if (endpoint.endsWith('/ack')) return ackIndex++ === 0 ? Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'init_agent_workspace', input: JSON.stringify({ operations: [{ type: 'write_file', path: '.sessions/../../escape', content: 'x' }] }) } } }] } }) : finishedAck()
    if (endpoint.endsWith('/upload_command_result')) upload = JSON.parse(String(init?.body)) as Record<string, unknown>
    return Response.json({ code: 0 })
  } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'LOCAL_EXECUTION_UNAVAILABLE')
  assert.equal(record(upload.command_result)?.code, 1)
  assert.equal(record(upload.workspace_apply_response)?.status, 'failed')
})

test('cookie rotations stay within the same client and provider errors redact secrets', async () => {
  let index = 0
  const client = new DoubaoClient({ session, fetch: async (_url, init) => {
    if (index++ === 0) return Response.json({ code: 0, data: { name: 'One' } }, { headers: { 'set-cookie': 'sessionid=new-own-session; Path=/; Secure' } })
    assert.match(new Headers(init?.headers).get('cookie') ?? '', /sessionid=new-own-session/)
    throw new Error('network echoed new-own-session private-ms-token')
  } })
  await client.getIdentity()
  await assert.rejects(client.getIdentity(), (error: unknown) => error instanceof DoubaoError && !error.message.includes('new-own-session') && !error.message.includes('private-ms-token'))
})

test('body timeout and caller abort cancel the stalled upstream instead of finishing successfully', async () => {
  const fetcher: typeof fetch = async (url, init) => {
    if (path(url).endsWith('/ack')) return finishedAck()
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(frame('STREAM_CHUNK', textBlock('first'))))
      const abort = (): void => controller.error(new DOMException('abort', 'AbortError'))
      if (init?.signal?.aborted) abort(); else init?.signal?.addEventListener('abort', abort, { once: true })
    } }))
  }
  const keepAlive = setTimeout(() => {}, 200)
  try {
    const timed = new DoubaoClient({ session, timeoutMs: 5, fetch: fetcher })
    await assert.rejects(collect(timed.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'TIMEOUT')
    const controller = new AbortController()
    const stream = new DoubaoClient({ session, fetch: fetcher }).streamWorkChat('hi', { model, signal: controller.signal })
    assert.equal((await stream.next()).value?.text, 'first')
    controller.abort()
    await assert.rejects(stream.next(), { name: 'AbortError' })
  } finally { clearTimeout(keepAlive) }
})

test('completed tool handoff ends at the Host tool boundary without fabricating SSE text completion', async () => {
  let cancelled = false
  const client = new DoubaoClient({ session, fetch: async (url) => {
    const endpoint = path(url)
    if (endpoint === '/chat/completion') return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame('STREAM_CHUNK', textBlock('转交操作。')))) },
      cancel() { cancelled = true },
    }))
    if (endpoint.endsWith('/ack')) return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'a.txt', content: 'x' }] }) } } }] } })
    return Response.json({ code: 0 })
  } })
  const events = await collect(client.streamWorkChat('write', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] }))
  assert.equal(events.at(-1)?.handoff, true)
  assert.equal(events.at(-1)?.toolCalls?.[0].name, 'write_file')
  assert.ok(!events.some(event => event.done))
  assert.equal(cancelled, true)
})

test('responder authentication failure promptly cancels a stalled SSE reader', async () => {
  let cancelled = false
  const client = new DoubaoClient({ session, timeoutMs: 300000, fetch: async url => {
    if (path(url).endsWith('/ack')) return new Response('', { status: 401 })
    return new Response(new ReadableStream<Uint8Array>({ start() {}, cancel() { cancelled = true } }))
  } })
  const start = performance.now()
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'AUTH')
  assert.ok(performance.now() - start < 1000)
  assert.equal(cancelled, true)
})

test('710010702 during an accepted HANDOFF does not lose the pending Host call', async () => {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const client = new DoubaoClient({ session, fetch: async url => {
    const endpoint = path(url)
    if (endpoint === '/chat/completion') return new Response(new ReadableStream<Uint8Array>({ start(controller) { streamController = controller } }))
    if (endpoint.endsWith('/ack')) return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'a.txt', content: 'x' }] }) } } }] } })
    if (endpoint.endsWith('/upload_command_result')) streamController?.enqueue(new TextEncoder().encode(frame('STREAM_ERROR', { error_code: 710010702, error_msg: 'local runtime handoff' })))
    if (endpoint.endsWith('/complete')) await new Promise(resolve => setTimeout(resolve, 5))
    return Response.json({ code: 0 })
  } })
  const events = await collect(client.streamWorkChat('write', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] }))
  assert.equal(events.at(-1)?.handoff, true)
  assert.equal(events.at(-1)?.toolCalls?.length, 1)
  assert.ok(!events.some(event => event.done))
})
