import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test, vi, type TestContext } from 'vitest'
import { FileConversationStore, MAX_CONTEXT_CACHE_BYTES, MemoryConversationStore, type WorkConversation } from '../src/conversations.js'
import * as fileIo from '../src/file-io.js'
import type { Account } from '../src/types.js'
import { filledCursorRows } from './fixtures/conversation-capacity.js'

const account: Account = { id: 'cache-owner', label: 'Offline', source: 'manual', createdAt: '2026-12-07', session: { cookie: 'sessionid=offline-cache', userAgent: 'Offline', capturedAt: '2026-12-07' } }
const large = (id: string): WorkConversation => ({ conversationId: id, requestMode: 'chat', context: { systemHash: 'a'.repeat(64), toolsHash: 'b'.repeat(64), messageHashes: Array(4096).fill('c'.repeat(64)) } })
function scratch(t?: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-cache-eviction-'))
  const cleanup = () => { vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) }
  if (t) t.onTestFinished(cleanup); else onTestFinished(cleanup)
  return directory
}
function legacyFullFile(directory: string): string {
  const rows = Array.from({ length: 12 }, (_, index) => ({ sessionId: `legacy-${index}`, accountId: account.id, conversation: large(`cloud-${index}`) }))
  const tail = { sessionId: 'tail', accountId: account.id, conversation: large('tail') }
  rows.push(tail)
  const serialize = () => JSON.stringify({ version: 1, bindings: rows }, null, 2) + '\n'
  let low = 0, high = 4096
  while (low < high) {
    const count = Math.ceil((low + high) / 2)
    tail.conversation.context!.messageHashes = Array(count).fill('d'.repeat(64))
    if (Buffer.byteLength(serialize()) <= 4_000_000) low = count; else high = count - 1
  }
  tail.conversation.context!.messageHashes = Array(low).fill('d'.repeat(64))
  tail.conversation.conversationId += 'x'.repeat(4_000_000 - Buffer.byteLength(serialize()))
  const contents = serialize()
  assert.equal(Buffer.byteLength(contents), 4_000_000)
  writeFileSync(join(directory, 'conversation-bindings.json'), contents)
  return contents
}
function cacheByteSize(file: string): number {
  const rows = JSON.parse(readFileSync(file, 'utf8')).bindings
  const cursors = rows.map((row: { conversation: WorkConversation }) => { const { context: _context, ...cursor } = row.conversation; return { ...row, conversation: cursor } })
  // Serialization in the real envelope has two additional indentation levels.
  const bytes = (bindings: unknown[]) => Buffer.byteLength(JSON.stringify({ version: 1, bindings }, null, 2) + '\n')
  return bytes(rows) - bytes(cursors)
}

test.each(['memory', 'file'] as const)('%s uses recent cache access to evict prefixes while preserving every cloud cursor', kind => {
  const store = kind === 'file' ? new FileConversationStore(scratch()) : new MemoryConversationStore()
  for (let index = 0; index < 3; index++) store.set(`session-${index}`, account, large(`cloud-${index}`))
  assert.ok(store.get('session-0', account)?.context)
  store.set('session-3', account, large('cloud-3'))
  assert.equal(store.get('session-1', account)?.context, undefined, 'the least recently used prefix is disposable')
  for (const index of [0, 2, 3]) assert.ok(store.get(`session-${index}`, account)?.context)
  for (let index = 0; index < 4; index++) assert.equal(store.get(`session-${index}`, account)?.conversationId, `cloud-${index}`)
  if (store instanceof FileConversationStore) {
    assert.ok(cacheByteSize(store.file) <= MAX_CONTEXT_CACHE_BYTES)
    const restored = new FileConversationStore(store.directory)
    for (let index = 0; index < 4; index++) assert.deepEqual(restored.get(`session-${index}`, account), store.get(`session-${index}`, account))
  }
})

test('a full legacy hash file admits a new request by atomically dropping only optional prefixes', t => {
  const directory = scratch(t)
  legacyFullFile(directory)
  const store = new FileConversationStore(directory)
  const release = store.reserve('new-host-session', account)
  assert.ok(statSync(store.file).size < 4_000_000)
  assert.ok(cacheByteSize(store.file) <= MAX_CONTEXT_CACHE_BYTES)
  assert.equal(store.get('new-host-session', account), undefined, 'capacity reservations never persist invented cursors')
  for (let index = 0; index < 12; index++) assert.equal(store.get(`legacy-${index}`, account)?.conversationId, `cloud-${index}`)
  store.set('new-host-session', account, { conversationId: 'accepted-cloud-thread', requestMode: 'chat' })
  release(); release()
  const restored = new FileConversationStore(directory)
  assert.equal(restored.get('new-host-session', account)?.conversationId, 'accepted-cloud-thread')
  for (let index = 0; index < 12; index++) assert.equal(restored.get(`legacy-${index}`, account)?.conversationId, `cloud-${index}`)
  assert.ok(restored.get('tail', account)?.conversationId.startsWith('tail'))
})

test('failed cache eviction keeps all in-memory prefixes and releases the failed reservation', t => {
  const directory = scratch(t), original = legacyFullFile(directory)
  const store = new FileConversationStore(directory)
  rmSync(store.file); mkdirSync(store.file)
  assert.throws(() => store.reserve('new-host-session', account))
  for (let index = 0; index < 12; index++) assert.ok(store.get(`legacy-${index}`, account)?.context)
  rmSync(store.file, { recursive: true }); writeFileSync(store.file, original)
  const release = store.reserve('new-host-session', account)
  release()
  assert.equal(store.get('legacy-0', account)?.context, undefined)
})

test('a post-rename durability error keeps visible disk and memory aligned and frees the failed reservation', t => {
  const directory = scratch(t)
  legacyFullFile(directory)
  const store = new FileConversationStore(directory), atomic = fileIo.atomicReplaceUtf8File
  vi.spyOn(fileIo, 'atomicReplaceUtf8File').mockImplementationOnce((path, text) => { atomic(path, text); throw new fileIo.AtomicReplaceCommittedError(new Error('offline directory sync failure')) })
  assert.throws(() => store.reserve('new-host-session', account), fileIo.AtomicReplaceCommittedError)
  assert.equal(store.get('legacy-0', account)?.context, undefined)
  assert.deepEqual(new FileConversationStore(directory).get('legacy-0', account), store.get('legacy-0', account))
  const release = store.reserve('new-host-session', account)
  release()
})

test('a new optional prefix cannot consume another request\'s reserved largest cursor', () => {
  const store = new MemoryConversationStore(), rows = filledCursorRows(account, 4_000_000 - 1500)
  for (const row of rows) store.set(row.sessionId, account, row.conversation)
  const release = store.reserve('accepted-later', account), first = rows[0]!
  store.set(first.sessionId, account, { ...first.conversation, context: large('unused').context })
  assert.deepEqual(store.get(first.sessionId, account), first.conversation)
  const maximum: WorkConversation = { conversationId: 'x'.repeat(256), sectionId: 'x'.repeat(256), localConversationId: 'x'.repeat(256), messageIndex: Number.MAX_SAFE_INTEGER, requestMode: 'chat' }
  store.set('accepted-later', account, maximum)
  release()
  assert.deepEqual(store.get('accepted-later', account), maximum)
})

test.each(['memory', 'file'] as const)('%s explicit cache clearing and account retirement preserve unrelated ownership', kind => {
  const store = kind === 'file' ? new FileConversationStore(scratch()) : new MemoryConversationStore(), other = { ...account, id: 'other-cache-owner' }
  store.set('session', account, large('first'))
  store.set('another-session', account, large('second'))
  store.set('session', other, large('other'))
  store.clearContextCache(account.id)
  assert.deepEqual(store.get('session', account), { conversationId: 'first', requestMode: 'chat' })
  assert.equal(store.get('another-session', account)?.conversationId, 'second')
  assert.ok(store.get('session', other)?.context)
  store.forgetAccount(account.id)
  assert.equal(store.get('session', account), undefined)
  assert.equal(store.get('another-session', account), undefined)
  assert.equal(store.get('session', other)?.conversationId, 'other')
  if (store instanceof FileConversationStore) {
    const restored = new FileConversationStore(store.directory)
    assert.equal(restored.get('session', account), undefined)
    assert.equal(restored.get('session', other)?.conversationId, 'other')
  }
})
