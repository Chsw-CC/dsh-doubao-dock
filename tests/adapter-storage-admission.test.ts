import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDoubaoAdapter, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore, type WorkConversation } from '../src/conversations.js'
import { DoubaoClient, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'
import { filledCursorRows } from './fixtures/conversation-capacity.js'

const session = { cookie: 'sessionid=storage-admission-fixture', userAgent: 'Offline', capturedAt: '2026-12-07' }
const account: Account = { id: 'storage-admission-account', label: 'Offline', source: 'manual', createdAt: session.capturedAt, session }
const model: ModelConfig = { id: 'admission-model', name: 'Offline', modelItemKey: '9', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, tools: true, reasoning: false, thinking: 'disabled' }
const collect = async (stream: AsyncIterable<HostChunk>) => { const rows: HostChunk[] = []; for await (const row of stream) rows.push(row); return rows }
function fixture(store = new MemoryConversationStore(), respond?: () => AsyncGenerator<WorkStreamEvent>) {
  let calls = 0
  const requests: WorkChatOptions[] = []
  const client = new DoubaoClient({ session })
  client.streamWorkChat = async function* (_prompt, options) {
    calls++
    requests.push(options)
    if (respond) { yield* respond(); return }
    yield { conversation: { conversationId: options.conversation?.conversationId ?? `cloud-${calls}`, sectionId: 'section', messageIndex: calls } }
    yield { text: 'Completed.' }; yield { done: true }
  }
  return { store, requests, calls: () => calls, adapter: createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], conversations: store, createClient: () => client }) }
}

function filledBytes(freeBytes: number): MemoryConversationStore {
  const rows = filledCursorRows(account, 4_000_000 - freeBytes)
  const store = new MemoryConversationStore()
  for (const row of rows) store.set(row.sessionId, account, row.conversation)
  return store
}

test('a full binding store rejects repeated new requests before dispatching any cloud generation', async () => {
  const f = fixture()
  for (let i = 0; i < 4096; i++) f.store.set(`old-${i}`, account, { conversationId: `cloud-old-${i}`, requestMode: 'chat' })
  const options = { model: model.id, sessionId: 'new-host', messages: [{ role: 'user', content: 'hello' }] }
  for (let i = 0; i < 2; i++) {
    const rows = await collect(f.adapter.stream(options))
    const finish = rows.at(-1)
    assert.ok(finish?.type === 'finish')
    assert.match(finish.reason.failure?.message ?? '', /保存上限/)
  }
  assert.equal(f.calls(), 0)
  assert.equal(f.store.get('new-host', account), undefined)
})

test.each([4095, 4096, 4097])('%s short history messages complete successfully and preserve the accepted cursor', async count => {
  const f = fixture()
  const messages: NonNullable<GenerateOptions['messages']> = Array.from({ length: count }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' }))
  const rows = await collect(f.adapter.stream({ model: model.id, sessionId: 'long-host', messages }))
  assert.equal(f.calls(), 1)
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  const cursor = f.store.get('long-host', account)
  assert.equal(cursor?.conversationId, 'cloud-1')
  assert.equal(cursor?.context?.messageHashes.length, count < 4096 ? count + 1 : undefined)
})

test('a history exceeding the hash cache resumes its accepted cloud thread using a full context reset', async () => {
  const f = fixture()
  const messages: NonNullable<GenerateOptions['messages']> = Array.from({ length: 4096 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: 'x' }))
  await collect(f.adapter.stream({ model: model.id, sessionId: 'long-host', messages }))
  const rows = await collect(f.adapter.stream({ model: model.id, sessionId: 'long-host', messages: [...messages, { role: 'assistant', content: 'Completed.' }, { role: 'user', content: 'next' }] }))
  assert.equal(f.requests[1].conversation?.conversationId, 'cloud-1')
  assert.equal(f.requests[1].clearContext, true)
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('ordinary JSON examples remain visible prose and never become host tool calls', async () => {
  const text = '下面仅为示例，不要执行：\n```json\n{"name":"bash","arguments":{"command":"echo example"}}\n```\n以上只是格式说明。'
  const f = fixture(undefined, async function* () { yield { text }; yield { done: true } })
  const rows = await collect(f.adapter.stream({ model: model.id, messages: [{ role: 'user', content: '只展示格式，不要执行。' }], tools: [{ name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }] }))
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(rows.filter(row => row.type === 'tool-call-delta').length, 0)
  assert.equal(rows.flatMap(row => row.type === 'text-delta' ? row.text : []).join(''), text)
})

test('byte capacity is checked before a new cloud request, independently of the binding count', async () => {
  const f = fixture(filledBytes(0))
  const rows = await collect(f.adapter.stream({ model: model.id, sessionId: 'no-byte-room', messages: [{ role: 'user', content: 'hello' }] }))
  const finish = rows.at(-1)
  assert.ok(finish?.type === 'finish')
  assert.match(finish.reason.failure?.message ?? '', /保存上限/)
  assert.equal(f.calls(), 0)
})

test('optional prefix hashes cannot consume the capacity reserved for a successful cursor', async () => {
  const f = fixture(filledBytes(1500))
  const messages = Array.from({ length: 100 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: 'x' }))
  const rows = await collect(f.adapter.stream({ model: model.id, sessionId: 'small-room', messages }))
  assert.equal(f.calls(), 1)
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(f.store.get('small-room', account)?.conversationId, 'cloud-1')
  assert.equal(f.store.get('small-room', account)?.context, undefined)
})

test('concurrent reservations protect the final binding slot and release idempotently', () => {
  const store = new MemoryConversationStore()
  for (let index = 0; index < 4095; index++) store.set(`old-${index}`, account, { conversationId: `thread-${index}` })
  const release = store.reserve('first', account)
  assert.throws(() => store.reserve('second', account), /保存上限/)
  assert.throws(() => store.set('unreserved', account, { conversationId: 'other' }), /保存上限/)
  release(); release()
  const next = store.reserve('second', account)
  store.set('second', account, { conversationId: 'accepted' })
  next()
  assert.equal(store.get('second', account)?.conversationId, 'accepted')
})

test('concurrent byte reservations cannot steal another accepted request\'s largest cursor space', () => {
  const store = filledBytes(1500)
  const maximum: WorkConversation = { conversationId: 'x'.repeat(256), sectionId: 'x'.repeat(256), localConversationId: 'x'.repeat(256), messageIndex: Number.MAX_SAFE_INTEGER, requestMode: 'chat' }
  const release = store.reserve('first', account)
  assert.throws(() => store.reserve('second', account), /保存上限/)
  assert.throws(() => store.set('unreserved', account, maximum), /保存上限/)
  release(); release()
  const next = store.reserve('second', account)
  store.set('second', account, maximum)
  next()
  assert.deepEqual(store.get('second', account), maximum)
})

test('a request failing before ACK releases its capacity reservation for a later retry', async () => {
  let attempt = 0
  const f = fixture(undefined, async function* () {
    if (++attempt === 1) throw new Error('offline request failed before ACK')
    yield { conversation: { conversationId: 'accepted' } }; yield { text: 'Completed.' }; yield { done: true }
  })
  const options = { model: model.id, sessionId: 'retry-host', messages: [{ role: 'user', content: 'hello' }] }
  const failed = await collect(f.adapter.stream(options))
  assert.ok(failed.at(-1)?.type === 'finish')
  const completed = await collect(f.adapter.stream(options))
  assert.equal(f.calls(), 2)
  assert.deepEqual(completed.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(f.store.get('retry-host', account)?.conversationId, 'accepted')
})
