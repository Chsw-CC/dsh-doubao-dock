import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDoubaoAdapter, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore } from '../src/conversations.js'
import { DoubaoClient, DoubaoError, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import { conversationMetadata } from '../src/doubao/conversation-meta.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-request-mode', userAgent: 'Offline Browser', capturedAt: '2026-12-04' }
const account: Account = { id: 'offline-mode-account', label: 'Offline', session, source: 'manual', createdAt: '2026-12-04' }
const model: ModelConfig = { id: 'work-model', modelItemKey: 'work-model', name: 'Offline model', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
const tools = [{ name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
const base: GenerateOptions = { model: model.id, sessionId: 'host-mode-session', system: 'mode policy', messages: [{ role: 'user', content: 'first question' }] }
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => { const result: HostChunk[] = []; for await (const chunk of stream) result.push(chunk); return result }
const reply = (chunks: HostChunk[]): NonNullable<GenerateOptions['messages']>[number] => ({ role: 'assistant', content: chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : []) })

function setup(respond?: (options: WorkChatOptions, index: number) => AsyncGenerator<WorkStreamEvent>) {
  const store = new MemoryConversationStore(), calls: Array<{ prompt: string; options: WorkChatOptions }> = []
  const instance = new DoubaoClient({ session })
  instance.streamWorkChat = async function* (prompt, options) {
    const index = calls.length
    calls.push({ prompt, options: structuredClone({ ...options, signal: undefined, onProgress: undefined }) })
    if (respond) { yield* respond(options, index); return }
    // A remote or injected client cannot override the local protocol choice.
    yield { conversation: { conversationId: options.conversation?.conversationId ?? `mode-cloud-${index}`, requestMode: options.requestMode === 'chat' ? 'task' : 'chat' } }
    yield { text: `answer-${index}` }; yield { done: true }
  }
  return { store, calls, adapter: createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => instance, conversations: store }) }
}

test.each([false, true])('new requests select chat or task from declared executable tools (%s)', async declared => {
  const { adapter, calls, store } = setup()
  await collect(adapter.stream({ ...base, ...(declared ? { tools } : {}) }))
  const expected = declared ? 'task' : 'chat'
  assert.equal(calls[0].options.requestMode, expected)
  assert.equal(calls[0].options.conversation, undefined)
  assert.equal(store.get(base.sessionId!, account)?.requestMode, expected)
})

test('a chat binding resumes with only the new suffix and retains its local mode', async () => {
  const { adapter, calls, store } = setup()
  const first = await collect(adapter.stream(base))
  await collect(adapter.stream({ ...base, messages: [...base.messages!, reply(first), { role: 'user', content: 'next question' }] }))
  assert.equal(calls[1].options.requestMode, 'chat')
  assert.equal(calls[1].options.conversation?.conversationId, 'mode-cloud-0')
  assert.equal(calls[1].options.clearContext, false)
  assert.equal(calls[1].prompt, '[user] next question')
  assert.equal(store.get(base.sessionId!, account)?.requestMode, 'chat')
})

test.each(['chat', 'task'] as const)('switching from %s starts a new cloud thread with complete Harness history', async firstMode => {
  const { adapter, calls, store } = setup()
  const first = await collect(adapter.stream({ ...base, tools: firstMode === 'task' ? tools : [] }))
  await collect(adapter.stream({ ...base, tools: firstMode === 'chat' ? tools : [], messages: [...base.messages!, reply(first), { role: 'user', content: 'next question' }] }))
  assert.equal(calls[1].options.requestMode, firstMode === 'chat' ? 'task' : 'chat')
  assert.equal(calls[1].options.conversation, undefined)
  assert.equal(calls[1].options.clearContext, undefined)
  assert.match(calls[1].prompt, /\[system\] mode policy/)
  assert.match(calls[1].prompt, /first question/)
  assert.match(calls[1].prompt, /answer-0/)
  assert.match(calls[1].prompt, /next question/)
  assert.equal(store.get(base.sessionId!, account)?.conversationId, 'mode-cloud-1')
})

test('a mode switch rejected before metadata leaves the original cloud binding intact', async () => {
  const { adapter, store } = setup(async function* (options, index) {
    if (index) throw new DoubaoError('offline rejection', 'REQUEST_RESTRICTED', 429)
    yield { conversation: { conversationId: 'accepted-chat' } }; yield { text: 'answer-0' }; yield { done: true }
  })
  const first = await collect(adapter.stream(base)), saved = store.get(base.sessionId!, account)
  const failed = await collect(adapter.stream({ ...base, tools, messages: [...base.messages!, reply(first), { role: 'user', content: 'read now' }] }))
  assert.ok(failed.at(-1)?.type === 'finish')
  assert.deepEqual(store.get(base.sessionId!, account), saved)
})

test('legacy bindings resume their native task protocol and are marked locally after metadata', async () => {
  const { adapter, calls, store } = setup()
  store.set(base.sessionId!, account, { conversationId: 'legacy-task', sectionId: 'previous-section' })
  await collect(adapter.stream(base))
  assert.equal(calls[0].options.requestMode, 'task')
  assert.equal(calls[0].options.conversation?.conversationId, 'legacy-task')
  assert.equal(calls[0].options.clearContext, true)
  assert.equal(store.get(base.sessionId!, account)?.requestMode, 'task')
})

test('conversation frames preserve a local mode across cursor changes and cannot introduce one', () => {
  assert.deepEqual(conversationMetadata({ conversationId: 'old', requestMode: 'chat' }, { ack_client_meta: { conversation_id: 'new', requestMode: 'task' }, requestMode: 'task' }), { conversationId: 'new', requestMode: 'chat' })
  assert.deepEqual(conversationMetadata(undefined, { ack_client_meta: { conversation_id: 'new', requestMode: 'task' }, requestMode: 'task' }), { conversationId: 'new' })
})
