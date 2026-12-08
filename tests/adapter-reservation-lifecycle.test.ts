import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { createDoubaoAdapter, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { FileConversationStore, MemoryConversationStore, type WorkConversation } from '../src/conversations.js'
import { DoubaoClient, DoubaoError, WorkRequestError, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=reservation-lifecycle', userAgent: 'Offline', capturedAt: '2026-12-07' }
const account: Account = { id: 'reservation-lifecycle-account', label: 'Offline', source: 'manual', createdAt: session.capturedAt, session }
const model: ModelConfig = { id: 'lifecycle', name: 'Offline', modelItemKey: '9', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, tools: true, reasoning: false, thinking: 'disabled' }
const collect = async (stream: AsyncIterable<HostChunk>) => { const rows: HostChunk[] = []; for await (const row of stream) rows.push(row); return rows }
const request: GenerateOptions = { model: model.id, sessionId: 'first', messages: [{ role: 'user', content: 'hello' }] }
function lastSlotStore() {
  const store = new MemoryConversationStore()
  for (let index = 0; index < 4095; index++) store.set(`old-${index}`, account, { conversationId: `cloud-${index}`, requestMode: 'chat' })
  return store
}
function fixture(store: MemoryConversationStore, respond: (options: WorkChatOptions, index: number) => AsyncGenerator<WorkStreamEvent>) {
  let calls = 0
  const client = new DoubaoClient({ session })
  client.streamWorkChat = async function* (_prompt, options) { yield* respond(options, calls++) }
  return { calls: () => calls, adapter: createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], conversations: store, createClient: () => client }) }
}

test.each(['aborted', 'error', 'returned'] as const)('a request %s before ACK releases the final reserved binding slot', async ending => {
  const store = lastSlotStore(), controller = new AbortController()
  const f = fixture(store, async function* (_options, index) {
    if (index === 0) {
      if (ending === 'aborted') { controller.abort(); throw controller.signal.reason }
      if (ending === 'error') throw new Error('offline failure before acceptance')
      yield { text: 'Not yet acknowledged' }
      assert.fail('a returned consumer must stop the first generator')
    }
    yield { conversation: { conversationId: 'accepted-after-release' } }
    yield { text: 'Done.' }; yield { done: true }
  })
  const stream = f.adapter.stream({ ...request, signal: controller.signal })
  if (ending === 'returned') { assert.equal((await stream.next()).value?.type, 'block-start'); await stream.return(undefined) }
  else {
    const rows = await collect(stream), finish = rows.at(-1)
    assert.ok(finish?.type === 'finish')
    assert.equal(finish.reason.kind, ending === 'aborted' ? 'aborted' : 'error')
  }
  assert.equal(store.get('first', account), undefined)
  const rows = await collect(f.adapter.stream({ ...request, sessionId: 'second' }))
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(store.get('second', account)?.conversationId, 'accepted-after-release')
  assert.equal(f.calls(), 2)
})

test('cancellation after ACK retains the cursor and releases its reservation for a later continuation', async () => {
  const store = lastSlotStore(), controller = new AbortController()
  const f = fixture(store, async function* (options, index) {
    if (index === 0) {
      yield { conversation: { conversationId: 'accepted-before-abort', sectionId: 'first-section' } }
      controller.abort(); throw controller.signal.reason
    }
    assert.equal(options.conversation?.conversationId, 'accepted-before-abort')
    assert.equal(options.clearContext, true)
    yield { conversation: { conversationId: 'accepted-before-abort', sectionId: 'second-section' } }
    yield { text: 'Resumed.' }; yield { done: true }
  })
  const rows = await collect(f.adapter.stream({ ...request, signal: controller.signal }))
  const finish = rows.at(-1)
  assert.ok(finish?.type === 'finish' && finish.reason.kind === 'aborted')
  assert.equal(store.get('first', account)?.conversationId, 'accepted-before-abort')
  assert.equal(store.get('first', account)?.context, undefined)
  const resumed = await collect(f.adapter.stream(request))
  assert.deepEqual(resumed.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(store.get('first', account)?.sectionId, 'second-section')
  assert.equal(f.calls(), 2)
})

test('a rejected final-slot continuation keeps its capacity through forget and fresh retry', async () => {
  const store = lastSlotStore()
  store.set('first', account, { conversationId: 'rejected-thread', requestMode: 'chat' })
  const f = fixture(store, async function* (options, index) {
    if (index === 0) {
      assert.equal(options.conversation?.conversationId, 'rejected-thread')
      throw new WorkRequestError(new DoubaoError('stale cursor', 'INVALID_REQUEST', 400, 710020202), { promptBytes: 100, toolCount: 0 })
    }
    assert.equal(options.conversation, undefined)
    assert.equal(store.get('first', account), undefined)
    assert.throws(() => store.set('steal-slot', account, { conversationId: 'unrelated' }), /保存上限/)
    yield { conversation: { conversationId: 'fresh-thread' } }
    yield { text: 'Recovered.' }; yield { done: true }
  })
  const rows = await collect(f.adapter.stream(request))
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(store.get('first', account)?.conversationId, 'fresh-thread')
  assert.equal(f.calls(), 2)
})

test('file reservations never persist placeholders and retain capacity after a shorter ACK', t => {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-reservation-file-'))
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const empty = new FileConversationStore(directory), releaseEmpty = empty.reserve('not-accepted', account)
  assert.equal(existsSync(empty.file), false)
  releaseEmpty()
  const rows = Array.from({ length: 4095 }, (_, index) => ({ sessionId: `old-${index}`, accountId: account.id, conversation: { conversationId: `cloud-${index}`, requestMode: 'chat' } }))
  writeFileSync(empty.file, JSON.stringify({ version: 1, bindings: rows }, null, 2) + '\n')
  const store = new FileConversationStore(directory), inode = statSync(store.file).ino
  const release = store.reserve('last', account)
  assert.equal(statSync(store.file).ino, inode)
  store.set('last', account, { conversationId: 'short-ack', requestMode: 'chat' })
  assert.throws(() => store.reserve('steal-slot', account), /保存上限/)
  const maximum: WorkConversation = { conversationId: 'x'.repeat(256), sectionId: 'x'.repeat(256), localConversationId: 'x'.repeat(256), messageIndex: Number.MAX_SAFE_INTEGER, requestMode: 'chat' }
  store.set('last', account, maximum)
  release(); release()
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).bindings.length, 4096)
  assert.deepEqual(new FileConversationStore(directory).get('last', account), maximum)
})

test('parallel accounts cannot start two new cloud threads for the final binding slot', async () => {
  const store = lastSlotStore(), secondAccount = { ...account, id: 'other-reservation-account' }
  let selected = account, calls = 0
  const adapter = createDoubaoAdapter({ getAccount: () => selected, getModels: () => [model], conversations: store, createClient: bound => {
    const client = new DoubaoClient({ session: bound.session })
    client.streamWorkChat = async function* () {
      calls++
      if (bound.id === account.id) { yield { text: 'Awaiting ACK' }; assert.fail('first consumer returns before ACK') }
      yield { conversation: { conversationId: 'second-account-thread' } }
      yield { text: 'Done.' }; yield { done: true }
    }
    return client
  } })
  const first = adapter.stream(request)
  assert.equal((await first.next()).value?.type, 'block-start')
  selected = secondAccount
  const denied = await collect(adapter.stream({ ...request, sessionId: 'second' }))
  const finish = denied.at(-1)
  assert.ok(finish?.type === 'finish')
  assert.match(finish.reason.failure?.message ?? '', /保存上限/)
  assert.equal(calls, 1)
  await first.return(undefined)
  const accepted = await collect(adapter.stream({ ...request, sessionId: 'second' }))
  assert.deepEqual(accepted.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(store.get('second', secondAccount)?.conversationId, 'second-account-thread')
  assert.equal(calls, 2)
})

test('history beyond the hash limit still completes tool handoff and safely resets the next continuation', async () => {
  const store = new MemoryConversationStore(), messages: NonNullable<GenerateOptions['messages']> = Array.from({ length: 4096 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: 'x' }))
  const tool = { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
  const f = fixture(store, async function* (options, index) {
    if (index === 0) {
      yield { conversation: { conversationId: 'long-tool-thread' } }
      yield { text: '```doubao-tool\n{"name":"read_file","arguments":{"path":"README.md"}}\n```' }
    } else {
      assert.equal(options.conversation?.conversationId, 'long-tool-thread')
      assert.equal(options.clearContext, true)
      yield { text: 'Reviewed the result.' }
    }
    yield { done: true }
  })
  const rows = await collect(f.adapter.stream({ ...request, messages, tools: [tool] }))
  assert.deepEqual(rows.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  assert.equal(store.get('first', account)?.context, undefined)
  const call = rows.find(row => row.type === 'block-end' && row.block.type === 'tool-call')
  assert.ok(call?.type === 'block-end')
  const resumed = await collect(f.adapter.stream({ ...request, tools: [tool], messages: [...messages, { role: 'assistant', content: [call.block] }, { role: 'tool', toolCallId: call.block.id, content: 'file contents' }] }))
  assert.deepEqual(resumed.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(store.get('first', account)?.conversationId, 'long-tool-thread')
  assert.equal(store.get('first', account)?.context, undefined)
})
