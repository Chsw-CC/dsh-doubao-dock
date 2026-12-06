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

test.each([false, true])('new Harness requests keep ordinary chat with executable tools declared: %s', async declared => {
  const { adapter, calls, store } = setup()
  await collect(adapter.stream({ ...base, ...(declared ? { tools } : {}) }))
  assert.equal(calls[0].options.requestMode, 'chat')
  assert.equal(calls[0].options.declaredTools?.length, declared ? 1 : 0)
  assert.equal(calls[0].options.conversation, undefined)
  assert.equal(store.get(base.sessionId!, account)?.requestMode, 'chat')
})

test.each([false, true])('a chat binding resumes with only the new suffix and retains its local mode with tools: %s', async declared => {
  const { adapter, calls, store } = setup()
  const options = { ...base, ...(declared ? { tools } : {}) }
  const first = await collect(adapter.stream(options))
  await collect(adapter.stream({ ...options, messages: [...base.messages!, reply(first), { role: 'user', content: 'next question' }] }))
  assert.equal(calls[1].options.requestMode, 'chat')
  assert.equal(calls[1].options.conversation?.conversationId, 'mode-cloud-0')
  assert.equal(calls[1].options.clearContext, false)
  assert.equal(calls[1].prompt, '[user] next question')
  assert.equal(store.get(base.sessionId!, account)?.requestMode, 'chat')
})

test.each([false, true])('adding or removing tools keeps chat and rebuilds the existing thread context (previous tools: %s)', async previouslyDeclared => {
  const { adapter, calls, store } = setup()
  const first = await collect(adapter.stream({ ...base, tools: previouslyDeclared ? tools : [] }))
  await collect(adapter.stream({ ...base, tools: previouslyDeclared ? [] : tools, messages: [...base.messages!, reply(first), { role: 'user', content: 'next question' }] }))
  assert.equal(calls[1].options.requestMode, 'chat')
  assert.equal(calls[1].options.conversation?.conversationId, 'mode-cloud-0')
  assert.equal(calls[1].options.clearContext, true)
  assert.match(calls[1].prompt, /\[system\] mode policy/)
  assert.match(calls[1].prompt, /first question/)
  assert.match(calls[1].prompt, /answer-0/)
  assert.match(calls[1].prompt, /next question/)
  assert.equal(store.get(base.sessionId!, account)?.conversationId, 'mode-cloud-0')
  assert.equal(store.get(base.sessionId!, account)?.requestMode, 'chat')
})

test.each([undefined, 'task'] as const)('migration from a %s binding rejected before metadata retains the original binding', async requestMode => {
  const { adapter, calls, store } = setup(async function* () {
    throw new DoubaoError('offline rejection', 'REQUEST_RESTRICTED', 429)
  })
  store.set(base.sessionId!, account, { conversationId: 'accepted-task', sectionId: 'old-section', messageIndex: 8, ...(requestMode ? { requestMode } : {}) })
  const saved = store.get(base.sessionId!, account)
  const failed = await collect(adapter.stream({ ...base, tools }))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.requestMode, 'chat')
  assert.equal(calls[0].options.conversation, undefined)
  const last = failed.at(-1)
  assert.ok(last?.type === 'finish' && last.reason.failure?.code === 'REQUEST_RESTRICTED')
  assert.deepEqual(store.get(base.sessionId!, account), saved)
})

test.each([undefined, 'task'] as const)('a %s binding starts a new ordinary thread with complete Harness history', async requestMode => {
  const { adapter, calls, store } = setup()
  store.set(base.sessionId!, account, { conversationId: 'legacy-task', sectionId: 'previous-section', ...(requestMode ? { requestMode } : {}) })
  await collect(adapter.stream({ ...base, tools, messages: [...base.messages!, { role: 'assistant', content: 'earlier answer' }, { role: 'user', content: 'read next' }] }))
  assert.equal(calls[0].options.requestMode, 'chat')
  assert.equal(calls[0].options.conversation, undefined)
  assert.equal(calls[0].options.clearContext, undefined)
  assert.match(calls[0].prompt, /\[system\] mode policy/)
  assert.match(calls[0].prompt, /first question/)
  assert.match(calls[0].prompt, /earlier answer/)
  assert.match(calls[0].prompt, /read next/)
  assert.match(calls[0].prompt, /可用工具：/)
  assert.equal(store.get(base.sessionId!, account)?.conversationId, 'mode-cloud-0')
  assert.equal(store.get(base.sessionId!, account)?.requestMode, 'chat')
})

test('conversation frames preserve a local mode across cursor changes and cannot introduce one', () => {
  assert.deepEqual(conversationMetadata({ conversationId: 'old', requestMode: 'chat' }, { ack_client_meta: { conversation_id: 'new', requestMode: 'task' }, requestMode: 'task' }), { conversationId: 'new', requestMode: 'chat' })
  assert.deepEqual(conversationMetadata(undefined, { ack_client_meta: { conversation_id: 'new', requestMode: 'task' }, requestMode: 'task' }), { conversationId: 'new' })
})
