import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { createDoubaoAdapter, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore } from '../src/conversations.js'
import { DoubaoClient, DoubaoError, WorkRequestError, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { Account, ModelConfig } from '../src/types.js'

const model: ModelConfig = { id: 'project-account-model', modelItemKey: '9', name: 'Offline project', enabled: true, mode: 'work', source: 'manual', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const projectId = (account: Account): string => account.label === 'A' ? '101' : '202'
const project = (account: Account) => ({ projectId: projectId(account), name: 'Alpha', conversationCount: 0 })
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => {
  const chunks: HostChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
function setup(t: TestContext, resolve: (account: Account, signal: AbortSignal) => Promise<ReturnType<typeof project>> = async account => project(account), prewarm = false) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-project-adapter-'))
  const store = new DockStore(directory)
  const saveAccounts = (): Account[] => {
    const accounts = ['A', 'B'].map(label => {
      const { id } = store.saveSession({ cookie: `sessionid=project-${label}`, userAgent: 'Offline project test', capturedAt: '2026-12-07T00:00:00Z' }, { userId: `project-${label}` }, label, 'manual')
      return store.account(id)!
    })
    store.mutate(state => { state.activeAccountId = accounts[0].id })
    return accounts
  }
  let accounts = prewarm ? saveAccounts() : []
  const service = new DockService({ store, accountSwitchSupported: true, projectName: 'Alpha', createClient: account => ({ resolveProjectByName: (_name: string, signal: AbortSignal) => resolve(account, signal) }) as unknown as DoubaoClient })
  if (!prewarm) accounts = saveAccounts()
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  const adapter = (stream: (account: Account, options: WorkChatOptions) => AsyncGenerator<WorkStreamEvent>, conversations = new MemoryConversationStore()) => createDoubaoAdapter({
    getAccount: service.getAccount, getModels: () => [model], isAccountCurrent: service.isAccountCurrent,
    bindAccountPool: service.bindAccountPool, resolveProject: service.resolveProject, project: service.project, conversations,
    createClient: account => ({ streamWorkChat: (_prompt: string, options: WorkChatOptions) => stream(account, options) }) as unknown as DoubaoClient,
  })
  return { store, service, accounts, adapter }
}

test('a pool-selected backup resolves its own project while the UI keeps account A selected', async t => {
  const resolutions: string[] = []
  const f = setup(t, async account => { resolutions.push(account.label); return project(account) })
  const [a, b] = f.accounts
  await f.service.dispatch('POST', '/accounts/auto-switch', { enabled: true, accountIds: [b.id] })
  const calls: Array<{ account: string; options: WorkChatOptions }> = []
  const adapter = f.adapter(async function* (account, options) { calls.push({ account: account.id, options }); yield { done: true } })
  const controller = new AbortController()
  const chunks = await collect(adapter.stream({ model: model.id, signal: controller.signal, messages: [{ role: 'user', content: 'hello' }] }))
  assert.deepEqual(resolutions, ['B'])
  assert.equal(calls[0].account, b.id)
  assert.deepEqual(calls[0].options.project, { projectId: '202', projectName: 'Alpha' })
  assert.equal(f.store.snapshot().activeAccountId, a.id)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('quota failover resolves the project again for the replacement account', async t => {
  const resolutions: string[] = []
  const f = setup(t, async account => { resolutions.push(account.label); return project(account) })
  const [a, b] = f.accounts
  await f.service.dispatch('POST', '/accounts/auto-switch', { enabled: true, accountIds: [a.id, b.id] })
  const calls: Array<{ account: string; projectId?: string }> = []
  const adapter = f.adapter(async function* (account, options) {
    calls.push({ account: account.label, projectId: options.project?.projectId })
    if (account.id === a.id) throw new DoubaoError('Offline quota exhausted', 'QUOTA_EXHAUSTED', 429)
    yield { done: true }
  })
  const chunks = await collect(adapter.stream({ model: model.id, messages: [{ role: 'user', content: 'hello' }] }))
  assert.deepEqual(resolutions, ['A', 'B'])
  assert.deepEqual(calls, [{ account: 'A', projectId: '101' }, { account: 'B', projectId: '202' }])
  assert.equal(f.store.snapshot().activeAccountId, a.id)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('a rejected backup-account continuation resolves that same account before its fresh retry', async t => {
  const resolutions: string[] = []
  const f = setup(t, async account => { resolutions.push(account.label); return project(account) })
  const [a, b] = f.accounts
  await f.service.dispatch('POST', '/accounts/auto-switch', { enabled: true, accountIds: [b.id] })
  const conversations = new MemoryConversationStore()
  conversations.set('host', b, { conversationId: 'old-thread', requestMode: 'chat' })
  const calls: WorkChatOptions[] = []
  const adapter = f.adapter(async function* (account, options) {
    assert.equal(account.id, b.id)
    calls.push(options)
    if (calls.length === 1) throw new WorkRequestError(new DoubaoError('Offline stale thread', 'INVALID_REQUEST', 400, 710020202), { promptBytes: 100, toolCount: 0 })
    yield { done: true }
  }, conversations)
  const chunks = await collect(adapter.stream({ model: model.id, sessionId: 'host', messages: [{ role: 'user', content: 'continue' }] }))
  assert.equal(calls.length, 2)
  assert.deepEqual(resolutions, ['B'])
  assert.equal(calls[0].conversation?.conversationId, 'old-thread')
  assert.equal(calls[1].conversation, undefined)
  assert.deepEqual(calls[1].project, { projectId: '202', projectName: 'Alpha' })
  assert.equal(f.store.snapshot().activeAccountId, a.id)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('startup A prewarming survives B then A adapter calls without duplicate account resolution', async t => {
  const aStarted = deferred(), bStarted = deferred(), release = deferred()
  const resolutions: string[] = []
  const f = setup(t, async account => {
    resolutions.push(account.label)
    if (account.label === 'A') aStarted.resolve()
    else bStarted.resolve()
    await release.promise
    return project(account)
  }, true)
  const [a, b] = f.accounts
  t.onTestFinished(() => release.resolve())
  await aStarted.promise
  const calls: Array<{ account: string; projectId?: string }> = []
  const adapter = f.adapter(async function* (account, options) { calls.push({ account: account.label, projectId: options.project?.projectId }); yield { done: true } })
  await f.service.dispatch('POST', '/accounts/activate', { id: b.id })
  const bTurn = collect(adapter.stream({ model: model.id, messages: [{ role: 'user', content: 'B' }] }))
  await bStarted.promise
  await f.service.dispatch('POST', '/accounts/activate', { id: a.id })
  const aTurn = collect(adapter.stream({ model: model.id, messages: [{ role: 'user', content: 'A' }] }))
  // A reaches project resolution synchronously because its generation lease is free.
  await Promise.resolve()
  release.resolve()
  const turns = await Promise.all([aTurn, bTurn])
  assert.deepEqual(resolutions, ['A', 'B'])
  assert.deepEqual(calls.sort((one, two) => one.account.localeCompare(two.account)), [{ account: 'A', projectId: '101' }, { account: 'B', projectId: '202' }])
  for (const chunks of turns) assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})
