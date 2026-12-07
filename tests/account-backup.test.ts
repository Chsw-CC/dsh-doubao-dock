import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import { DockStore } from '../src/store.js'
import { DockService, HttpError, ROUTE_PREFIX } from '../src/service.js'
import { handleHttp } from '../src/http.js'
import { DoubaoError, DoubaoClient } from '../src/doubao/client.js'
import { ACCOUNT_BACKUP_FORMAT, ACCOUNT_IMPORT_MAX_BYTES } from '../src/validation.js'
import type { BrowserLoginManager, BrowserLoginOptions, LoginStatus } from '../src/auth.js'
import type { Account, AccountBackup, DoubaoSessionSecret, SessionIdentity, VerifiedAccountImport } from '../src/types.js'

const session = (id: string): DoubaoSessionSecret => ({ cookie: `sessionid=test-backup-secret-${id}`, userAgent: `Test Backup Browser ${id}`, referer: 'https://www.doubao.com/chat/', secChUa: '"Chromium";v="147"', query: { aid: 'test-aid', device_id: id, runtime_version: 'test-runtime' }, capturedAt: '2026-11-29T01:00:00.000Z' })
const entry = (id: string, label = `账号 ${id}`) => ({ label, session: session(id) })
const backup = (ids: string[]): AccountBackup => ({ format: ACCOUNT_BACKUP_FORMAT, version: 1, exportedAt: '2026-11-29T02:00:00.000Z', accounts: ids.map(id => entry(id)) })
const verified = (id: string): VerifiedAccountImport => ({ ...entry(id), identity: { userId: id } })
function fixture(t: TestContext, verify: (account: Account) => Promise<SessionIdentity> = async account => ({ userId: account.session.query?.device_id })) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-backup-test-')), store = new DockStore(directory)
  let login: LoginStatus = { state: 'idle', message: 'test' }, persist: BrowserLoginOptions['onSession'] | undefined
  const service = new DockService({checkinStatusBrowser:async()=>({status:'pending'}), store, createClient: account => ({ getIdentity: () => verify(account) }) as DoubaoClient, createLogin: options => {
    persist = options.onSession
    return { status: () => login, start: () => { login = { state: 'waiting', message: 'test' }; return login }, cancel: async () => { login = { state: 'cancelled', message: 'test' }; return login } } as BrowserLoginManager
  } })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, store, service, setLogin: (value: LoginStatus) => { login = value }, persist: (secret: DoubaoSessionSecret, identity: SessionIdentity) => persist!(secret, identity) }
}
interface ImportReply { added: number; updated: number; failed: number; results: Array<{ index: number; label: string; ok: boolean; error?: string; code?: string }> }

test('account export contains only labels and complete sessions, for all accounts or one requested account', async t => {
  let reads = 0
  const { store, service } = fixture(t, async () => { reads++; return { userId: 'unused' } })
  const first = store.saveSession(session('one'), { userId: 'one', nickname: '上游昵称' }, '第一个账号', 'browser')
  store.saveSession(session('two'), { userId: 'two' }, '第二个账号', 'manual')
  store.mutate(d => { d.autoCheckin = true; d.health[first.id] = { state: 'available', checkedAt: new Date().toISOString() }; d.quota[first.id] = { available: 20, windows: [], updatedAt: new Date().toISOString() } })
  const before = store.snapshot(), disk = readFileSync(store.file, 'utf8')
  const result = await service.dispatch('POST', '/accounts/export', {}) as { backup: AccountBackup }
  assert.deepEqual(Object.keys(result.backup).sort(), ['accounts', 'exportedAt', 'format', 'version'])
  assert.equal(result.backup.format, ACCOUNT_BACKUP_FORMAT); assert.equal(result.backup.version, 1)
  assert.equal(new Date(result.backup.exportedAt).toISOString(), result.backup.exportedAt)
  assert.deepEqual(result.backup.accounts, [{ label: '第一个账号', session: session('one') }, { label: '第二个账号', session: session('two') }])
  const single = await service.dispatch('POST', '/accounts/export', { id: first.id }) as { backup: AccountBackup }
  assert.deepEqual(single.backup.accounts, [result.backup.accounts[0]])
  assert.equal(reads, 0); assert.deepEqual(store.snapshot(), before); assert.equal(readFileSync(store.file, 'utf8'), disk)
  assert.doesNotMatch(JSON.stringify(service.state()), /test-backup-secret|Test Backup Browser/)
  assert.doesNotMatch(JSON.stringify(service.diagnostics()), /test-backup-secret|Test Backup Browser/)
  await assert.rejects(service.dispatch('POST', '/accounts/export', { id: 'missing' }), /账号不存在/)
  await assert.rejects(service.dispatch('GET', '/accounts/export'), /方法不受支持/)
})

test('verified account imports merge atomically, preserve active settings and completed check-ins, and report failures safely', async t => {
  const { store, service } = fixture(t, async account => {
    if (account.session.query?.device_id === 'expired') throw new DoubaoError(`expired ${account.session.cookie}`, 'AUTH', 401)
    return { userId: account.session.query?.device_id, nickname: '在线验证昵称' }
  })
  const existing = store.saveSession(session('one'), { userId: 'one' }, '原账号', 'browser')
  const active = store.saveSession(session('two'), { userId: 'two' }, '当前账号', 'browser')
  const completed = { date: '2026-11-29', checkedAt: '2026-11-29T00:00:00.000Z', status: 'success' as const, reward: 20 }
  store.mutate(d => {
    d.autoCheckin = true; d.checkins[existing.id] = completed
    d.models = [{ id: 'preserved-model', name: '保留模型', modelItemKey: 'preserved', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'auto' }]
    d.activities = [{ id: 'preserved-activity', time: new Date().toISOString(), action: 'models.save', status: 'success' }]
    d.health[existing.id] = { state: 'available', checkedAt: new Date().toISOString() }; d.quota[existing.id] = { available: 10, windows: [], updatedAt: new Date().toISOString() }
  })
  const before = store.snapshot(), incoming = backup(['one', 'three', 'expired', 'one'])
  incoming.accounts[0].label = '先出现的名称'; incoming.accounts[3].label = '最后出现的名称'; incoming.accounts[3].session.cookie = 'sessionid=test-renewed-backup-secret'
  ;(incoming.accounts[1] as unknown as Record<string, unknown>).identity = { userId: 'two' }
  const result = await service.dispatch('POST', '/accounts/import-file', { backup: incoming }) as unknown as ImportReply
  assert.deepEqual([result.added, result.updated, result.failed], [1, 1, 1])
  assert.deepEqual(result.results.map(row => [row.index, row.label, row.ok]), [[0, '先出现的名称', true], [1, '账号 three', true], [2, '账号 expired', false], [3, '最后出现的名称', true]])
  assert.equal(result.results[2].code, 'SESSION_EXPIRED')
  const after = store.snapshot(), renewed = store.account(existing.id)
  assert.equal(after.accounts.length, 3); assert.equal(after.activeAccountId, active.id)
  assert.equal(renewed?.label, '最后出现的名称'); assert.equal(renewed?.session.cookie, incoming.accounts[3].session.cookie)
  assert.equal(renewed?.createdAt, before.accounts[0].createdAt); assert.equal(renewed?.source, 'manual')
  assert.equal(after.accounts.find(account => account.identity?.userId === 'three')?.label, '账号 three', 'file-provided identity cannot overwrite a different account')
  assert.deepEqual(after.models, before.models); assert.equal(after.autoCheckin, before.autoCheckin); assert.deepEqual(after.activities, before.activities)
  assert.deepEqual(after.checkins[existing.id], completed); assert.equal(after.health[existing.id], undefined); assert.equal(after.quota[existing.id], undefined)
  assert.doesNotMatch(JSON.stringify(result), /test-backup-secret|test-renewed-backup-secret|Test Backup Browser/)
})

test('a backup must validate in full before identity requests or writes begin', async t => {
  let calls = 0
  const { store, service } = fixture(t, async () => { calls++; return { userId: 'unused' } })
  store.saveSession(session('existing'), { userId: 'existing' }, '保留账号', 'browser')
  const before = store.snapshot(), disk = readFileSync(store.file, 'utf8')
  for (const invalid of [
    { ...backup(['one']), version: 2 }, { ...backup(['one']), format: 'other' }, { ...backup(['one']), exportedAt: 'invalid' },
    { ...backup(['one']), accounts: [] }, backup(Array.from({ length: 51 }, (_, index) => String(index))),
    { ...backup(['one']), accounts: [entry('one'), { label: '损坏条目', session: { ...session('bad'), cookie: 'not-a-cookie' } }] },
    { ...backup(['one']), accounts: [{ ...entry('one'), session: { ...session('one'), userAgent: 'bad\r\nheader' } }] },
    { ...backup(['one']), accounts: [{ ...entry('one'), session: { ...session('one'), referer: 'https://elsewhere.example/' } }] },
  ]) await assert.rejects(service.dispatch('POST', '/accounts/import-file', { backup: invalid }))
  assert.equal(calls, 0); assert.deepEqual(store.snapshot(), before); assert.equal(readFileSync(store.file, 'utf8'), disk)
})

test('imports reject unverified identities without creating state or trusting file identity', async t => {
  const { store, service } = fixture(t, async () => ({ nickname: '仅有昵称' }))
  const incoming = backup(['one'])
  ;(incoming.accounts[0] as unknown as Record<string, unknown>).identity = { userId: 'forged-file-user' }
  const result = await service.dispatch('POST', '/accounts/import-file', { backup: incoming }) as unknown as ImportReply
  assert.deepEqual([result.added, result.updated, result.failed], [0, 0, 1]); assert.equal(result.results[0].code, 'IDENTITY_UNCONFIRMED')
  assert.equal(store.snapshot().accounts.length, 0); assert.equal(existsSync(store.file), false)
})

test('numeric upstream user IDs merge imported sessions and survive later account checks', async t => {
  const { store, service } = fixture(t, account => new DoubaoClient({ session: account.session, requestForTests: async () => Response.json({ code: 0, data: { name: '在线昵称', user_id: 123 } }) }).getIdentity())
  const existing = store.saveSession(session('old'), { userId: '123' }, '已有账号', 'browser')
  const result = await service.dispatch('POST', '/accounts/import-file', { backup: backup(['renewed']) }) as unknown as ImportReply
  assert.deepEqual([result.added, result.updated, result.failed], [0, 1, 0])
  assert.equal(store.snapshot().accounts.length, 1)
  assert.equal(store.account()?.id, existing.id)
  assert.equal(store.account()?.session.cookie, session('renewed').cookie)
  await service.dispatch('POST', '/accounts/check', { id: existing.id })
  assert.deepEqual(store.account()?.identity, { userId: '123', nickname: '在线昵称' })
})

test('duplicate verified users create one account and imports do not auto-select an existing inactive store', async t => {
  const { store, service } = fixture(t, async () => ({ userId: 'same-user' }))
  const incoming = backup(['first', 'last'])
  const first = await service.dispatch('POST', '/accounts/import-file', { backup: incoming }) as unknown as ImportReply
  assert.deepEqual([first.added, first.updated, first.failed], [1, 0, 0]); assert.equal(store.snapshot().accounts.length, 1)
  assert.equal(store.account()?.session.cookie, session('last').cookie)
  store.mutate(d => { d.activeAccountId = null })
  const next = await service.dispatch('POST', '/accounts/import-file', { backup: backup(['renewed']) }) as unknown as ImportReply
  assert.deepEqual([next.added, next.updated, next.failed], [0, 1, 0]); assert.equal(store.snapshot().activeAccountId, null)
})

test('identity verification is bounded to four concurrent reads and results remain in file order', async t => {
  let active = 0, maximum = 0
  const seen: string[] = []
  const { service, store } = fixture(t, async account => {
    active++; maximum = Math.max(maximum, active); seen.push(account.label)
    await new Promise(resolve => setTimeout(resolve, 3 + Number(account.session.query?.device_id) % 3))
    active--; return { userId: account.session.query?.device_id }
  })
  const incoming = backup(Array.from({ length: 10 }, (_, index) => String(index)))
  const result = await service.dispatch('POST', '/accounts/import-file', { backup: incoming }) as unknown as ImportReply
  assert.equal(maximum, 4); assert.equal(seen.length, 10)
  assert.deepEqual(result.results.map(row => row.index), incoming.accounts.map((_, index) => index))
  assert.deepEqual([result.added, result.updated, result.failed], [10, 0, 0])
  assert.equal(store.account()?.identity?.userId, '0', 'an empty store activates the first imported account')
})

test('capacity and real file-write failures do not commit any part of an imported batch', async t => {
  const { store, service } = fixture(t)
  store.importAccounts(Array.from({ length: 50 }, (_, index) => verified(String(index))))
  const before = store.snapshot(), originalFile = store.file, disk = readFileSync(originalFile, 'utf8')
  const overCapacity = backup(['0', 'extra']); overCapacity.accounts[0].label = '不能留下的改名'
  await assert.rejects(service.dispatch('POST', '/accounts/import-file', { backup: overCapacity }), /50 个账号/)
  assert.deepEqual(store.snapshot(), before); assert.equal(readFileSync(originalFile, 'utf8'), disk)
  Object.defineProperty(store, 'file', { value: join(store.directory, 'missing-directory', 'state.json') })
  await assert.rejects(service.dispatch('POST', '/accounts/import-file', { backup: backup(['0']) }))
  assert.deepEqual(store.snapshot(), before); assert.equal(readFileSync(originalFile, 'utf8'), disk)
  assert.equal(readdirSync(store.directory).filter(name => name.startsWith('.state-')).length, 0)
  Object.defineProperty(store, 'file', { value: originalFile })
})

test('oversized local state mutations are rejected before any disk or memory change', t => {
  const { store } = fixture(t)
  store.saveSession(session('one'), { userId: 'one' }, '保留账号', 'browser')
  const before = store.snapshot(), disk = readFileSync(store.file, 'utf8')
  assert.throws(() => store.mutate(d => { d.activities.push({ id: 'large', time: new Date().toISOString(), action: 'system.test', status: 'error', detail: 'x'.repeat(4_000_000) }) }), /4 MB/)
  assert.deepEqual(store.snapshot(), before); assert.equal(readFileSync(store.file, 'utf8'), disk)
})

test('imports and logins exclude one another, and disposal prevents pending verification from committing', async t => {
  const finish: Array<(identity: SessionIdentity) => void> = []
  const { store, service, persist } = fixture(t, () => new Promise(resolve => { finish.push(resolve) }))
  const pending = service.dispatch('POST', '/accounts/import-file', { backup: backup(['one', 'two', 'three', 'four', 'five']) })
  assert.equal(finish.length, 4)
  await assert.rejects(service.dispatch('POST', '/accounts/import-file', { backup: backup(['another']) }), error => error instanceof HttpError && error.code === 'IMPORT_BUSY')
  await assert.rejects(service.dispatch('POST', '/login/start', {}), error => error instanceof HttpError && error.code === 'IMPORT_BUSY')
  await assert.rejects(service.dispatch('POST', '/accounts/import', { cookie: session('raw').cookie, userAgent: 'Test', query: { aid: 'a', device_id: 'd' } }), error => error instanceof HttpError && error.code === 'IMPORT_BUSY')
  assert.throws(() => persist(session('foreign'), { userId: 'foreign' }), error => error instanceof HttpError && error.code === 'IMPORT_BUSY')
  await service.dispose()
  finish.forEach((resolve, index) => resolve({ userId: String(index) }))
  await assert.rejects(pending, error => error instanceof HttpError && error.code === 'DISPOSED')
  assert.equal(finish.length, 4); assert.equal(store.snapshot().accounts.length, 0); assert.equal(existsSync(store.file), false)
})

test('an already-pending login rejects file imports before reading identities', async t => {
  let calls = 0
  const { service, setLogin } = fixture(t, async () => { calls++; return { userId: 'unused' } })
  setLogin({ state: 'waiting', message: 'test' })
  await assert.rejects(service.dispatch('POST', '/accounts/import-file', { backup: backup(['one']) }), error => error instanceof HttpError && error.code === 'LOGIN_BUSY')
  assert.equal(calls, 0)
})

test('large but supported backups round trip over HTTP while other routes retain the original body limit', async t => {
  const { store, service } = fixture(t)
  const server = createServer((req, res) => { void handleHttp(service, req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}${ROUTE_PREFIX}`
  const incoming = backup(['one', 'two'])
  for (const row of incoming.accounts) row.session.query = { ...row.session.query, ...Object.fromEntries(Array.from({ length: 55 }, (_, index) => [`field_${index}`, 'x'.repeat(2048)])) }
  const body = JSON.stringify({ backup: incoming }); assert.ok(Buffer.byteLength(body) > 128 * 1024)
  const imported = await fetch(base + '/accounts/import-file', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
  assert.equal(imported.status, 200); assert.equal((await imported.json()).added, 2)
  const exported = await fetch(base + '/accounts/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(exported.headers.get('cache-control'), 'no-store'); assert.equal(exported.headers.get('x-content-type-options'), 'nosniff')
  const restored = await exported.json() as { backup: AccountBackup }
  assert.deepEqual(restored.backup.accounts, incoming.accounts)
  assert.ok(Buffer.byteLength(JSON.stringify(restored.backup, null, 2) + '\n') <= ACCOUNT_IMPORT_MAX_BYTES)
  const oversizedOther = await fetch(base + '/accounts/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ padding: 'x'.repeat(150_000) }) })
  assert.equal(oversizedOther.status, 413)
  const crossSite = await fetch(base + '/accounts/import-file', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://elsewhere.example' }, body })
  assert.equal(crossSite.status, 403); assert.equal(store.snapshot().accounts.length, 2)
  const rebinding = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest(base + '/accounts/export', { method: 'POST', headers: { host: 'attacker.example', origin: 'http://attacker.example', 'content-type': 'application/json' } }, response => {
      let responseBody = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { responseBody += chunk })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: responseBody }))
    })
    request.on('error', reject)
    request.end('{}')
  })
  assert.equal(rebinding.status, 403)
  assert.doesNotMatch(rebinding.body, /test-backup-secret/)
  const reboundRead = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest(base + '/state', { headers: { host: 'attacker.example', 'sec-fetch-site': 'same-origin' } }, response => {
      let responseBody = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { responseBody += chunk })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: responseBody }))
    })
    request.on('error', reject)
    request.end()
  })
  assert.equal(reboundRead.status, 403)
  assert.doesNotMatch(reboundRead.body, /test-backup-secret/)
})

test('export refuses files that cannot be imported within the backup size limit', async t => {
  const { store, service } = fixture(t)
  const rows = Array.from({ length: 20 }, (_, index) => {
    const row = verified(String(index))
    row.session.query = { ...row.session.query, ...Object.fromEntries(Array.from({ length: 60 }, (_, key) => [`field_${key}`, 'x'.repeat(2048)])) }
    return row
  })
  store.importAccounts(rows)
  const disk = readFileSync(store.file, 'utf8')
  await assert.rejects(service.dispatch('POST', '/accounts/export', {}), error => error instanceof HttpError && error.status === 413 && error.code === 'BACKUP_TOO_LARGE')
  assert.equal(readFileSync(store.file, 'utf8'), disk)
  const single = await service.dispatch('POST', '/accounts/export', { id: store.account()!.id }) as { backup: AccountBackup }
  assert.equal(single.backup.accounts.length, 1)
  const overLimit = { ...backup(['one']), padding: 'x'.repeat(ACCOUNT_IMPORT_MAX_BYTES) }
  await assert.rejects(service.dispatch('POST', '/accounts/import-file', { backup: overLimit }), /2 MiB/)
})

test('export file byte limits include the trailing newline used by the browser download', async t => {
  const { store, service } = fixture(t)
  const rows = Array.from({ length: 20 }, (_, index) => {
    const row = verified(String(index))
    row.session.query = { ...row.session.query, ...Object.fromEntries(Array.from({ length: 60 }, (_, key) => [`field_${key}`, 'x'.repeat(2048)])) }
    return row
  })
  const asBackup = (): AccountBackup => ({ format: ACCOUNT_BACKUP_FORMAT, version: 1, exportedAt: '2026-11-29T02:00:00.000Z', accounts: rows.map(row => ({ label: row.label, session: row.session })) })
  let excess = Buffer.byteLength(JSON.stringify(asBackup(), null, 2) + '\n') - ACCOUNT_IMPORT_MAX_BYTES
  for (const row of rows) for (const [key, value] of Object.entries(row.session.query!)) {
    if (!key.startsWith('field_') || !excess) continue
    const removed = Math.min(excess, value.length - 1); row.session.query![key] = value.slice(removed); excess -= removed
  }
  assert.equal(excess, 0)
  store.importAccounts(rows)
  const exact = await service.dispatch('POST', '/accounts/export', {}) as { backup: AccountBackup }
  assert.equal(Buffer.byteLength(JSON.stringify(exact.backup, null, 2) + '\n'), ACCOUNT_IMPORT_MAX_BYTES)
  const changed = rows.find(row => Object.entries(row.session.query!).some(([key, value]) => key.startsWith('field_') && value.length < 2048))!
  const key = Object.keys(changed.session.query!).find(key => key.startsWith('field_') && changed.session.query![key].length < 2048)!
  changed.session.query![key] += 'x'; store.importAccounts(rows)
  await assert.rejects(service.dispatch('POST', '/accounts/export', {}), error => error instanceof HttpError && error.status === 413)
})

test('the original raw cookie import route still delegates to the login manager and stores its verified identity', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-raw-import-test-')), store = new DockStore(directory)
  let received: unknown
  const service = new DockService({checkinStatusBrowser:async()=>({status:'pending'}), store, createLogin: options => ({
    status: () => ({ state: 'idle', message: 'test' }), cancel: async () => ({ state: 'cancelled', message: 'test' }),
    importCookie: async (cookie: string, identity: Omit<DoubaoSessionSecret, 'cookie' | 'capturedAt'>) => {
      received = { cookie, ...identity }; await options.onSession({ cookie, ...identity, capturedAt: new Date().toISOString() }, { userId: 'raw-verified' })
      return { state: 'success', message: 'test' }
    },
  }) as unknown as BrowserLoginManager, createClient: () => ({ listModels: async () => [] }) as unknown as DoubaoClient })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  const secret = session('raw')
  const result = await service.dispatch('POST', '/accounts/import', { label: '原始导入', cookie: secret.cookie, userAgent: secret.userAgent, query: secret.query })
  assert.equal((result.login as LoginStatus).state, 'success')
  assert.deepEqual(received, { cookie: secret.cookie, userAgent: secret.userAgent, query: secret.query })
  assert.equal(store.account()?.identity?.userId, 'raw-verified'); assert.equal(store.account()?.source, 'manual'); assert.equal(store.account()?.label, '原始导入')
})
