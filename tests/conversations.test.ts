import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test, type TestContext } from 'vitest'
import { FileConversationStore, MemoryConversationStore, type WorkConversation } from '../src/conversations.js'
import type { Account } from '../src/types.js'

const account: Account = {
  id: 'account-one', label: 'private account label', identity: { userId: 'user-one' }, source: 'browser', createdAt: '2026-12-03',
  session: { cookie: 'sessionid=private-cookie', userAgent: 'private browser identity', capturedAt: '2026-12-03' },
}
const context = { systemHash: 'a'.repeat(64), toolsHash: 'b'.repeat(64), messageHashes: ['c'.repeat(64)] }
const value: WorkConversation = { conversationId: 'conversation-123', sectionId: 'section-2', messageIndex: 4, localConversationId: 'local-123', context }
function scratch(t?: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-conversations-'))
  const cleanup = (): void => { rmSync(directory, { recursive: true, force: true }) }
  if (t) t.onTestFinished(cleanup); else onTestFinished(cleanup)
  return directory
}

test('conversation ownership survives credential and label renewal but isolates sessions and account identities', () => {
  const store = new MemoryConversationStore()
  store.set('session-one', account, value)
  const renewed = { ...account, label: 'new label', session: { ...account.session, cookie: 'sessionid=renewed-cookie' } }
  assert.deepEqual(store.get('session-one', renewed), value)
  assert.equal(store.get('session-two', account), undefined)
  assert.equal(store.get('session-one', { ...account, id: 'account-two' }), undefined)
  assert.equal(store.get('session-one', { ...account, identity: { userId: 'user-two' } }), undefined)
  assert.equal(store.get('session-one', { ...account, identity: undefined }), undefined)
  const unverified = { ...account, id: 'unverified-account', identity: undefined }
  store.set('session-one', unverified, { conversationId: '456' })
  assert.deepEqual(store.get('session-one', { ...unverified, session: renewed.session }), { conversationId: '456' })
  assert.equal(store.get('session-one', { ...unverified, identity: { userId: 'newly-verified' } }), undefined)
})

test('tuple ownership keys do not alias when opaque identifiers contain separators', () => {
  const store = new MemoryConversationStore()
  const first = { ...account, id: 'account:one', identity: { userId: 'user' } }
  const second = { ...account, id: 'one', identity: { userId: 'user' } }
  store.set('session', first, { conversationId: 'first' })
  store.set('session:account', second, { conversationId: 'second' })
  assert.equal(store.get('session', first)?.conversationId, 'first')
  assert.equal(store.get('session:account', second)?.conversationId, 'second')
})

test.each(['memory', 'file'] as const)('%s conversation values and context hashes are isolated from caller mutations', kind => {
  const store = kind === 'file' ? new FileConversationStore(scratch()) : new MemoryConversationStore()
  const input = structuredClone(value)
  store.set('session-one', account, input)
  input.conversationId = 'mutated-input'
  input.context!.messageHashes.push('d'.repeat(64))
  const returned = store.get('session-one', account)!
  returned.sectionId = 'mutated-output'
  returned.context!.messageHashes[0] = 'e'.repeat(64)
  assert.deepEqual(store.get('session-one', account), value)
})

test('file bindings survive reload with private permissions and never include credentials, labels or state data', t => {
  const parent = scratch(t), directory = join(parent, 'bindings'), stateFile = join(parent, 'state.json')
  writeFileSync(stateFile, 'existing account state must remain untouched')
  const store = new FileConversationStore(directory)
  assert.deepEqual(readdirSync(parent), ['state.json'])
  store.set('session-one', account, value)
  const serialized = readFileSync(store.file, 'utf8')
  assert.ok(!serialized.includes(account.session.cookie))
  assert.ok(!serialized.includes(account.session.userAgent))
  assert.ok(!serialized.includes(account.label))
  assert.equal(statSync(directory).mode & 0o777, 0o700)
  assert.equal(statSync(store.file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(directory), ['conversation-bindings.json'])
  assert.deepEqual(new FileConversationStore(directory).get('session-one', account), value)
  assert.equal(readFileSync(stateFile, 'utf8'), 'existing account state must remain untouched')
  store.set('session-one', account, { ...value, messageIndex: 5 })
  assert.equal(new FileConversationStore(directory).get('session-one', account)?.messageIndex, 5)
})

test('request modes survive memory and file reload without rewriting legacy bindings', () => {
  const directory = scratch(), file = new FileConversationStore(directory)
  for (const requestMode of ['chat', 'task'] as const) file.set(requestMode, account, { ...value, requestMode })
  file.set('legacy', account, value)
  const restored = new FileConversationStore(directory)
  for (const requestMode of ['chat', 'task'] as const) assert.deepEqual(restored.get(requestMode, account), { ...value, requestMode })
  assert.deepEqual(restored.get('legacy', account), value)
  assert.ok(!Object.hasOwn(restored.get('legacy', account)!, 'requestMode'))
})

test.each([
  { conversationId: '' }, { conversationId: '0' }, { conversationId: ' private-cookie ' }, { conversationId: 'line\nbreak' },
  { conversationId: 'x'.repeat(257) }, { conversationId: 123 }, { conversationId: 'valid', sectionId: '' },
  { conversationId: 'valid', localConversationId: '../bad' }, { conversationId: 'valid', messageIndex: -1 },
  { conversationId: 'valid', messageIndex: 1.5 }, { conversationId: 'valid', messageIndex: Number.POSITIVE_INFINITY },
  { conversationId: 'valid', messageIndex: Number.NaN }, { conversationId: 'valid', messageIndex: Number.MAX_SAFE_INTEGER + 1 },
  { conversationId: 'valid', cookie: 'private-cookie' },
  ...['unknown', '', 'CHAT', false, null, 1].map(requestMode => ({ conversationId: 'valid', requestMode })),
  { conversationId: 'valid', context: { ...context, systemHash: 'not-a-hash' } },
  { conversationId: 'valid', context: { ...context, toolsHash: 'f'.repeat(63) } },
  { conversationId: 'valid', context: { ...context, messageHashes: [123] } },
  { conversationId: 'valid', context: { ...context, messageHashes: ['a'.repeat(64)], text: 'never persist body' } },
  { conversationId: 'valid', context: { ...context, messageHashes: Array(4097).fill('a'.repeat(64)) } },
])('invalid conversation metadata is rejected without replacing a saved binding: %#', invalid => {
  const store = new MemoryConversationStore()
  store.set('session-one', account, value)
  assert.throws(() => { store.set('session-one', account, invalid as unknown as WorkConversation) }, error => error instanceof Error && !error.message.includes('private-cookie'))
  assert.deepEqual(store.get('session-one', account), value)
})

test('opaque owner keys are bounded and cursors accept zero and safe integer boundaries', () => {
  const store = new MemoryConversationStore()
  for (const sessionId of ['', 'x'.repeat(257), 'invalid\nowner', 'invalid owner']) assert.throws(() => { store.set(sessionId, account, value) })
  assert.throws(() => { store.set('session', { ...account, id: '' }, value) })
  assert.throws(() => { store.set('session', { ...account, identity: { userId: 'x'.repeat(201) } }, value) })
  store.set('x'.repeat(256), account, { conversationId: '123456789', sectionId: '0', messageIndex: 0 })
  assert.equal(store.get('x'.repeat(256), account)?.messageIndex, 0)
  store.set('max-cursor', account, { conversationId: 'a:b.c_1-2', messageIndex: Number.MAX_SAFE_INTEGER })
  assert.equal(store.get('max-cursor', account)?.messageIndex, Number.MAX_SAFE_INTEGER)
})

test.each([
  '{',
  JSON.stringify({ version: 2, bindings: [] }),
  JSON.stringify({ version: 1, bindings: {} }),
  JSON.stringify({ version: 1, bindings: [{ sessionId: 'session', accountId: account.id, conversation: { conversationId: '0' } }] }),
  JSON.stringify({ version: 1, bindings: [{ sessionId: 'session', accountId: account.id, userId: 123, conversation: { conversationId: 'valid' } }] }),
  JSON.stringify({ version: 1, bindings: [{ sessionId: 'session', accountId: account.id, conversation: { conversationId: 'valid', requestMode: 'unknown' } }] }),
  JSON.stringify({ version: 1, bindings: Array(2).fill({ sessionId: 'session', accountId: account.id, conversation: { conversationId: 'valid' } }) }),
])('damaged or unsupported binding files stop loading and remain untouched: %#', contents => {
  const directory = scratch(), file = join(directory, 'conversation-bindings.json')
  writeFileSync(file, contents)
  assert.throws(() => { new FileConversationStore(directory) }, /避免重复创建云端会话/)
  assert.equal(readFileSync(file, 'utf8'), contents)
})

test('oversized files and row counts fail clearly without clearing the persisted bindings', t => {
  const directory = scratch(t), file = join(directory, 'conversation-bindings.json')
  const oversized = ' '.repeat(4_000_001)
  writeFileSync(file, oversized)
  assert.throws(() => { new FileConversationStore(directory) }, /无法读取/)
  assert.equal(statSync(file).size, oversized.length)
  const contents = JSON.stringify({ version: 1, bindings: Array.from({ length: 4097 }, (_, index) => ({ sessionId: `session-${index}`, accountId: account.id, conversation: { conversationId: 'valid' } })) })
  writeFileSync(file, contents)
  assert.throws(() => { new FileConversationStore(directory) }, /无法读取/)
  assert.equal(readFileSync(file, 'utf8'), contents)
})

test('capacity errors preserve every mapping and still permit updating an existing binding', t => {
  const directory = scratch(t), file = join(directory, 'conversation-bindings.json')
  writeFileSync(file, JSON.stringify({ version: 1, bindings: Array.from({ length: 4096 }, (_, index) => ({ sessionId: `session-${index}`, accountId: account.id, userId: account.identity!.userId, conversation: { conversationId: `upstream-${index}` } })) }))
  const store = new FileConversationStore(directory)
  const before = readFileSync(file, 'utf8')
  assert.throws(() => { store.set('extra-session', account, value) }, /已有绑定已保留/)
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.equal(store.get('session-0', account)?.conversationId, 'upstream-0')
  assert.equal(store.get('session-4095', account)?.conversationId, 'upstream-4095')
  assert.equal(store.get('extra-session', account), undefined)
  store.set('session-0', account, { conversationId: 'updated' })
  const restored = new FileConversationStore(directory)
  assert.equal(restored.get('session-0', account)?.conversationId, 'updated')
  assert.equal(restored.get('session-4095', account)?.conversationId, 'upstream-4095')
})

test('hash metadata is bounded by the complete file budget without evicting earlier mappings', t => {
  const store = new FileConversationStore(scratch(t))
  const large: WorkConversation = { conversationId: 'large', context: { ...context, messageHashes: Array(4096).fill('d'.repeat(64)) } }
  let count = 0
  for (;;) {
    const before = count ? readFileSync(store.file, 'utf8') : undefined
    try { store.set(`session-${count}`, account, large) }
    catch (error) {
      assert.match((error as Error).message, /已有绑定已保留/)
      assert.equal(readFileSync(store.file, 'utf8'), before)
      assert.equal(store.get(`session-${count}`, account), undefined)
      break
    }
    count++
    assert.ok(count < 20)
  }
  assert.ok(count > 0)
  assert.deepEqual(new FileConversationStore(store.directory).get('session-0', account), large)
})

test('a failed atomic replacement keeps the last in-memory conversation intact and removes its temporary file', t => {
  const directory = scratch(t), store = new FileConversationStore(directory)
  store.set('session-one', account, value)
  rmSync(store.file)
  mkdirSync(store.file)
  assert.throws(() => { store.set('session-one', account, { conversationId: 'not-committed' }) })
  assert.deepEqual(store.get('session-one', account), value)
  assert.deepEqual(readdirSync(directory), ['conversation-bindings.json'])
  rmSync(store.file, { recursive: true })
  store.set('session-one', account, { conversationId: 'committed-after-failure' })
  assert.deepEqual(new FileConversationStore(directory).get('session-one', account), { conversationId: 'committed-after-failure' })
})

test('identical cursor updates do not replace a persisted file while changed context still commits', t => {
  const directory = scratch(t), store = new FileConversationStore(directory)
  store.set('session-one', account, value)
  const originalInode = statSync(store.file).ino
  store.set('session-one', account, structuredClone(value))
  assert.equal(statSync(store.file).ino, originalInode)
  const changed = { ...value, context: { ...context, messageHashes: ['d'.repeat(64)] } }
  store.set('session-one', account, changed)
  assert.notEqual(statSync(store.file).ino, originalInode)
  assert.deepEqual(new FileConversationStore(directory).get('session-one', account), changed)
})

test.each(['memory', 'file'] as const)('%s capacity accounting matches exact UTF-8 file bytes through replacements and failed writes', kind => {
  const directory = scratch(), unicodeAccount = { ...account, id: '账号', identity: { userId: '用户' } }
  const rows: Array<{ sessionId: string; accountId: string; userId: string; conversation: WorkConversation }> = []
  const row = (sessionId: string, conversation: WorkConversation) => ({ sessionId, accountId: unicodeAccount.id, userId: unicodeAccount.identity.userId, conversation })
  const large: WorkConversation = { conversationId: 'large', context: { ...context, messageHashes: Array(4096).fill('d'.repeat(64)) } }
  for (let index = 0; index < 12; index++) rows.push(row(`会话-${index}`, large))
  const serialize = () => JSON.stringify({ version: 1, bindings: rows }, null, 2) + '\n'
  const tail = row('最后会话', { conversationId: 'tail', context: { ...context, messageHashes: [] } })
  rows.push(tail)
  let low = 0, high = 4096
  while (low < high) {
    const count = Math.ceil((low + high) / 2)
    tail.conversation.context!.messageHashes = Array(count).fill('e'.repeat(64))
    if (Buffer.byteLength(serialize(), 'utf8') <= 4_000_000) low = count
    else high = count - 1
  }
  tail.conversation.context!.messageHashes = Array(low).fill('e'.repeat(64))
  const padding = 4_000_000 - Buffer.byteLength(serialize(), 'utf8')
  assert.ok(padding >= 0 && padding < 80)
  tail.conversation.conversationId += 'x'.repeat(padding)
  assert.equal(Buffer.byteLength(serialize(), 'utf8'), 4_000_000)
  if (kind === 'file') writeFileSync(join(directory, 'conversation-bindings.json'), serialize())
  const store = kind === 'file' ? new FileConversationStore(directory) : new MemoryConversationStore()
  if (kind === 'memory') for (const entry of rows) store.set(entry.sessionId, unicodeAccount, entry.conversation)
  const oversized = { ...tail.conversation, conversationId: tail.conversation.conversationId + 'x' }
  assert.throws(() => store.set(tail.sessionId, unicodeAccount, oversized), /已有绑定已保留/)
  assert.deepEqual(store.get(tail.sessionId, unicodeAccount), tail.conversation)
  // Shrinking and restoring must release and reclaim exactly the same number of bytes.
  store.set(tail.sessionId, unicodeAccount, { ...tail.conversation, conversationId: 'small' })
  store.set(tail.sessionId, unicodeAccount, tail.conversation)
  assert.throws(() => store.set('extra', unicodeAccount, { conversationId: 'extra' }), /已有绑定已保留/)
  assert.equal(store.get('extra', unicodeAccount), undefined)
  assert.deepEqual(store.get('会话-0', unicodeAccount), large)
  if (kind === 'file') assert.equal(readFileSync(join(directory, 'conversation-bindings.json'), 'utf8'), serialize())
})


test.each(['memory', 'file'] as const)('%s forget removes only the requested session and account binding', kind => {
  const store = kind === 'file' ? new FileConversationStore(scratch()) : new MemoryConversationStore()
  const otherAccount = { ...account, id: 'other-account' }
  store.set('session-one', account, value)
  store.set('session-two', account, { conversationId: 'other-session' })
  store.set('session-one', otherAccount, { conversationId: 'other-account' })
  store.forget('session-one', account)
  assert.equal(store.get('session-one', account), undefined)
  assert.equal(store.get('session-two', account)?.conversationId, 'other-session')
  assert.equal(store.get('session-one', otherAccount)?.conversationId, 'other-account')
  if (store instanceof FileConversationStore) {
    const restored = new FileConversationStore(store.directory)
    assert.equal(restored.get('session-one', account), undefined)
    assert.equal(restored.get('session-two', account)?.conversationId, 'other-session')
    const inode = statSync(store.file).ino
    store.forget('session-one', account)
    assert.equal(statSync(store.file).ino, inode, 'forget of a missing binding must not rewrite the file')
  }
  store.set('session-one', account, value)
  assert.deepEqual(store.get('session-one', account), value)
})

test('a failed atomic forget retains the in-memory binding and capacity accounting', t => {
  const directory = scratch(t), store = new FileConversationStore(directory)
  store.set('session-one', account, value)
  const serialized = readFileSync(store.file, 'utf8')
  rmSync(store.file)
  mkdirSync(store.file)
  assert.throws(() => { store.forget('session-one', account) })
  assert.deepEqual(store.get('session-one', account), value)
  assert.deepEqual(readdirSync(directory), ['conversation-bindings.json'])
  rmSync(store.file, { recursive: true })
  writeFileSync(store.file, serialized)
  store.set('session-two', account, { conversationId: 'new-thread' })
  assert.deepEqual(new FileConversationStore(directory).get('session-one', account), value)
  store.forget('session-one', account)
  const restored = new FileConversationStore(directory)
  assert.equal(restored.get('session-one', account), undefined)
  assert.equal(restored.get('session-two', account)?.conversationId, 'new-thread')
})
