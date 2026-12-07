import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { conversationMetadata } from '../src/doubao/conversation-meta.js'
import { DoubaoClient, WorkTimeoutError, formatWorkTimeoutError, workAckPollDelay, type WorkStreamEvent } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import { publicError } from '../src/service.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=private-test-session', userAgent: 'Test Browser', query: { aid: 'test-app', device_id: 'test-device' }, capturedAt: '2026-12-03' }
const model: ModelConfig = { id: 'work', modelItemKey: '5', name: 'Work', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const block = (text: string): unknown => ({ block_type: 10000, block_id: 'answer', parent_id: '', content: { text_block: { text } } })
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => { const events: WorkStreamEvent[] = []; for await (const event of stream) events.push(event); return events }
const finished = (): Response => Response.json({ code: 0, data: { msgs: [{ body: { agent_finished: {} } }] } })

test('conversation cursors consume only known transport fields and never copy echoed content', () => {
  let cursor = conversationMetadata(undefined, { ack_client_meta: { conversation_id: '123', section_id: '0', local_conversation_id: 'local_1', cookie: 'private', conversation_info: { text: 'private' } } })
  assert.deepEqual(cursor, { conversationId: '123', sectionId: '0', localConversationId: 'local_1' })
  cursor = conversationMetadata(cursor, { message: { conversation_id: '123', index_in_conv: '1', section_id: 'section-2', content: 'private prompt' }, meta: { conversation_id: '123', index_in_conv: 2 } })
  assert.deepEqual(cursor, { conversationId: '123', sectionId: 'section-2', localConversationId: 'local_1', messageIndex: 2 })
  assert.equal(conversationMetadata(cursor, { meta: { conversation_id: '123', index_in_conv: 1 } })?.messageIndex, 2)
  assert.deepEqual(conversationMetadata(cursor, { ack_client_meta: { conversation_id: '456' } }), { conversationId: '456' })
})

test.each(['', '0', '../private', 'line\nbreak', 'x'.repeat(257), 123])('invalid conversation identifiers never become a saved binding: %s', id => {
  assert.equal(conversationMetadata(undefined, { ack_client_meta: { conversation_id: id, section_id: 'private' } }), undefined)
})

test('invalid cursor scalars are ignored and previous context hashes are never echoed as transport metadata', () => {
  const current = { conversationId: '123', sectionId: 'section-1', messageIndex: 2, context: { systemHash: 'a'.repeat(64), toolsHash: 'b'.repeat(64), messageHashes: [] } }
  for (const index of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1.5', 'not-a-number']) {
    assert.deepEqual(conversationMetadata(current, { meta: { conversation_id: '123', index_in_conv: index, section_id: '../bad' } }), { conversationId: '123', sectionId: 'section-1', messageIndex: 2 })
  }
})

test('late frames cannot replace the section or local cursor of a newer message', () => {
  const cursor = { conversationId: '123', sectionId: 'new-section', localConversationId: 'local-new', messageIndex: 17 }
  assert.deepEqual(conversationMetadata(cursor, { meta: { conversation_id: '123', section_id: 'old-section', local_conversation_id: 'local-old', index_in_conv: 15 } }), cursor)
  assert.deepEqual(conversationMetadata(cursor, { meta: { conversation_id: '123', section_id: 'next-section', index_in_conv: 18 } }), { ...cursor, sectionId: 'next-section', messageIndex: 18 })
})

test.each([false, true])('work continuation projects the bound cursor and clearContext=%s to the upstream body', async clearContext => {
  let requests = 0
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    if (new URL(String(url)).pathname !== PATHS.chat) return finished()
    requests++
    const body = JSON.parse(String(init?.body))
    assert.equal(body.client_meta.conversation_id, '123')
    assert.equal(body.client_meta.last_section_id, 'section-1')
    assert.equal(body.client_meta.last_message_index, 2)
    assert.equal(body.option.need_create_conversation, false)
    assert.equal(body.option.click_clear_context, clearContext)
    assert.equal(body.option.conversation_init_option, undefined)
    assert.equal(body.option.conversation_init_ext, undefined)
    assert.equal(body.ext.conversation_init_option, undefined)
    return new Response(frame('SSE_ACK', { ack_client_meta: { conversation_id: '123', section_id: 'section-1' } })
      + frame('FULL_MSG_NOTIFY', { message: { conversation_id: '123', section_id: 'section-1', index_in_conv: 3, content_block: [block('private prompt echo')] } })
      + frame('STREAM_MSG_NOTIFY', { meta: { conversation_id: '123', section_id: 'section-1', index_in_conv: 4 }, content: { content_block: [block('answer')] } })
      + frame('SSE_REPLY_END', { end_type: 3 }))
  } })
  const events = await collect(client.streamWorkChat('new tool result', { model, clearContext, conversation: { conversationId: '123', sectionId: 'section-1', messageIndex: 2 } }))
  assert.equal(requests, 1)
  assert.equal(events.map(event => event.text ?? '').join(''), 'answer')
  assert.deepEqual(events.filter(event => event.conversation).at(-1)?.conversation, { conversationId: '123', sectionId: 'section-1', messageIndex: 4 })
  assert.deepEqual(events.at(-1), { done: true })
})

test('ACKs and unsupported frames before the first content produce bounded numeric timeout diagnostics', async () => {
  vi.useFakeTimers()
  try {
    const streamText = frame('SSE_HEARTBEAT', {}) + frame('SSE_ACK', { ack_client_meta: { conversation_id: '123' } }) + frame('UNSUPPORTED_EVENT', { text: 'private response must never enter diagnostics' })
    let streaming: () => void = () => {}
    const started = new Promise<void>(resolve => { streaming = resolve })
    const client = new DoubaoClient({ session, timeoutMs: 100, requestForTests: async (url, init) => {
      if (new URL(String(url)).pathname !== PATHS.chat) return finished()
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(streamText))
        init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
        streaming()
      } }))
    } })
    const events: WorkStreamEvent[] = []
    const failed = assert.rejects((async () => { for await (const event of client.streamWorkChat('private prompt', { model })) events.push(event) })(), error => {
      assert.ok(error instanceof WorkTimeoutError)
      assert.equal(error.phase, 'first-response')
      assert.deepEqual(error.diagnostics, { receivedBytes: Buffer.byteLength(streamText), frameCount: 3, recognizedFrames: 1, ackPolls: 1, nativeCommands: 0 })
      assert.match(error.message, /等待首段响应时/)
      assert.doesNotMatch(error.message, /private|UNSUPPORTED_EVENT|sessionid/)
      const expected = error.message
      error.message = 'private upstream error overwritten later'
      assert.deepEqual(publicError(error), { status: 504, error: expected, code: 'TIMEOUT' })
      return true
    })
    await started
    await vi.advanceTimersByTimeAsync(100)
    await failed
    assert.ok(!events.some(event => event.done || event.handoff || event.toolCalls?.length))
  } finally { vi.useRealTimers() }
})

test('timeout diagnostics reject non-count values and render only fixed fields', () => {
  const error = new WorkTimeoutError('response', { receivedBytes: Number.NaN, frameCount: -1, recognizedFrames: Infinity, ackPolls: 1.5, nativeCommands: 2 })
  assert.deepEqual(error.diagnostics, { receivedBytes: 0, frameCount: 0, recognizedFrames: 0, ackPolls: 0, nativeCommands: 2 })
  assert.ok(Object.isFrozen(error.diagnostics))
  error.message = 'private prompt'
  assert.doesNotMatch(formatWorkTimeoutError(error), /private|NaN|Infinity/)
})

test('empty ACK polling waits a fresh one-to-three-second jitter and cancellation stops the wait', async () => {
  vi.useFakeTimers()
  try {
    const controller = new AbortController(), times: number[] = []
    const start = Date.now()
    let polling: () => void = () => {}
    const started = new Promise<void>(resolve => { polling = resolve })
    const samples = [0, 0.5, 1]
    const client = new DoubaoClient({ session, random: () => samples.shift() ?? 1, requestForTests: async (url, init) => {
      if (new URL(String(url)).pathname === PATHS.ack) { times.push(Date.now() - start); polling(); return Response.json({ code: 710010702 }) }
      return new Response(new ReadableStream<Uint8Array>({ start(stream) { init?.signal?.addEventListener('abort', () => stream.error(new DOMException('aborted', 'AbortError')), { once: true }) } }))
    } })
    const failed = assert.rejects(collect(client.streamWorkChat('private prompt', { model, signal: controller.signal })), { name: 'AbortError' })
    await started
    await vi.advanceTimersByTimeAsync(6000)
    assert.deepEqual(times, [0, 1000, 3000, 6000])
    controller.abort()
    await failed
    await vi.advanceTimersByTimeAsync(5000)
    assert.equal(times.length, 4)
  } finally { vi.useRealTimers() }
})

test('risk during jittered ACK polling stops all requests and blocks later calls on the client', async () => {
  vi.useFakeTimers()
  try {
    let polls = 0, requests = 0, sseAborted = false
    let polling: () => void = () => {}
    const started = new Promise<void>(resolve => { polling = resolve })
    const client = new DoubaoClient({ session, random: () => 0, requestForTests: async (url, init) => {
      requests++
      if (new URL(String(url)).pathname === PATHS.ack) { polling(); return Response.json(++polls === 3 ? { code: 710022004 } : { code: 710010702 }) }
      return new Response(new ReadableStream<Uint8Array>({ start(stream) { init?.signal?.addEventListener('abort', () => { sseAborted = true; stream.error(new DOMException('aborted', 'AbortError')) }, { once: true }) } }))
    } })
    const failed = assert.rejects(collect(client.streamWorkChat('private prompt', { model })), { code: 'REQUEST_RESTRICTED' })
    await started
    await vi.advanceTimersByTimeAsync(2000)
    await failed
    assert.equal(polls, 3)
    assert.equal(sseAborted, true)
    const before = requests
    await vi.advanceTimersByTimeAsync(5000)
    await assert.rejects(collect(client.streamWorkChat('do not resend', { model })), { code: 'REQUEST_RESTRICTED' })
    assert.equal(requests, before)
  } finally { vi.useRealTimers() }
})

test('ACK jitter stays within its bounds even for invalid injected random samples', () => {
  for (const sample of [-1, 0, 0.5, 1, 2, Number.NaN, Infinity]) {
    const delay = workAckPollDelay(() => sample)
    assert.ok(Number.isInteger(delay) && delay >= 1000 && delay <= 3000)
  }
  assert.equal(workAckPollDelay(() => 0), 1000)
  assert.equal(workAckPollDelay(() => 0.5), 2000)
  assert.equal(workAckPollDelay(() => 1), 3000)
})

test('an unavailable native operation is rejected once and never starts another ACK cycle', async () => {
  const paths: string[] = []
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    const path = new URL(String(url)).pathname; paths.push(path)
    if (path === PATHS.ack) return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'unknown-command', input: '{}' } } }] } })
    if (path === PATHS.upload || path === PATHS.complete) return Response.json({ code: 0 })
    return new Response(new ReadableStream<Uint8Array>({ start(stream) { init?.signal?.addEventListener('abort', () => stream.error(new DOMException('aborted', 'AbortError')), { once: true }) } }))
  } })
  await assert.rejects(collect(client.streamWorkChat('do not execute unsupported commands', { model })), { code: 'LOCAL_EXECUTION_UNAVAILABLE' })
  assert.deepEqual(paths, [PATHS.chat, PATHS.ack, PATHS.upload, PATHS.complete])
})
