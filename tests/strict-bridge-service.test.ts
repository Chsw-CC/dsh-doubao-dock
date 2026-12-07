import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import * as auth from '../src/auth.js'
import { DockService, publicError, type ServiceOptions } from '../src/service.js'
import { DockStore } from '../src/store.js'
import { DoubaoError, type DoubaoClient } from '../src/doubao/client.js'
import { liveBridge, type BridgeTransport } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'
import { resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import { ACCOUNT_BACKUP_FORMAT } from '../src/validation.js'
import type { AccountBackup, DoubaoSessionSecret } from '../src/types.js'

const secret = (user: string): DoubaoSessionSecret => ({ cookie: `sessionid=private-strict-service-${user}`, userAgent: 'Offline service fixture', query: { aid: 'fixture-app', device_id: `fixture-device-${user}` }, capturedAt: '2026-12-07T00:00:00.000Z' })
const quota = { code: 0, data: { window_limit_section: { window_limit_groups: [{ window_limits: [{ window_type: 4, total_amount: '100', used_amount: '3' }] }] } } }
const jsonResult = (payload: unknown) => ({ status: 200, text: JSON.stringify(payload) })
const incoming = (users: string[]): AccountBackup => ({ format: ACCOUNT_BACKUP_FORMAT, version: 1, exportedAt: '2026-12-07T00:00:00.000Z', accounts: users.map(user => ({ label: `账号 ${user}`, session: secret(user) })) })

function setup(t: TestContext, options: Omit<ServiceOptions, 'store'> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-strict-service-')), store = new DockStore(directory)
  const service = new DockService({ checkinStatusBrowser: async () => ({ status: 'pending' }), ...options, store })
  t.onTestFinished(async () => {
    await service.dispose()
    for (const account of store.snapshot('accounts').accounts) resetAccountScheduler(account.id)
    vi.restoreAllMocks()
    rmSync(directory, { recursive: true, force: true })
  })
  return { directory, store, service }
}

test('strict service batch checks use only the matching desktop account and never start a background restart dialog', async t => {
  vi.useFakeTimers()
  t.onTestFinished(() => { vi.useRealTimers() })
  const direct = vi.fn(async () => { throw new Error('unsigned account request is forbidden') })
  const ensured = vi.fn(async () => true)
  const paths: string[] = [], observed: string[] = []
  const transport: BridgeTransport = {
    available: async () => true,
    ensure: ensured,
    json: async url => {
      const path = new URL(url).pathname
      paths.push(path)
      if (path === PATHS.identity) return jsonResult({ code: 0, data: { user_id_str: 'A', name: '官方账号 A' } })
      assert.equal(path, PATHS.quota)
      return jsonResult(quota)
    },
    stream: async function* () { throw new Error('read-only checks must not generate') },
  }
  const { store, service } = setup(t, { clientOptions: { bridge: true, bridgeTransport: transport, fetch: direct },
    checkinStatusBrowser: async options => { observed.push(options.expectedUserId!); return { status: 'pending' } },
  })
  const a = store.saveSession(secret('A'), { userId: 'A' }, '账号 A', 'manual')
  const b = store.saveSession(secret('B'), { userId: 'B' }, '账号 B', 'manual')
  const pending = service.dispatch('POST', '/accounts/check', {})
  await vi.advanceTimersByTimeAsync(1000)
  const result = await pending as { checks: Array<{ id: string; health: { state: string }; checkinCheck: { code?: string } }> }
  assert.equal(result.checks.find(check => check.id === a.id)?.health.state, 'available')
  const rejected = result.checks.find(check => check.id === b.id)!
  assert.equal(rejected.health.state, 'error')
  assert.equal(rejected.checkinCheck.code, 'BRIDGE_ACCOUNT_MISMATCH')
  assert.equal(store.account(b.id)?.identity?.userId, 'B', 'a mismatched desktop account must not relabel the saved account')
  assert.deepEqual(paths, [PATHS.identity, PATHS.identity, PATHS.quota, PATHS.identity])
  assert.deepEqual(observed, ['A'])
  assert.equal(direct.mock.calls.length, 0)
  assert.equal(ensured.mock.calls.length, 0)
  const failure = store.snapshot('activities').activities.find(activity => activity.accountId === b.id)
  assert.equal(failure?.errorCode, 'BRIDGE_ACCOUNT_MISMATCH')
  assert.doesNotMatch(JSON.stringify(result), /private-strict-service|sessionid=/)
})

test.for(['BRIDGE_UNAVAILABLE', 'BRIDGE_ACCOUNT_MISMATCH', 'BRIDGE_IDENTITY_UNCONFIRMED', 'BRIDGE_TRANSPORT', 'RISK_CHALLENGE', 'REQUEST_RESTRICTED', 'REQUEST_RATE_LIMITED'])(
  'project resolution preserves %s as a blocking failure instead of continuing without a project', async (code, t) => {
    let calls = 0
    const failure = new DoubaoError('fixed diagnostic', code, code.startsWith('BRIDGE_') ? 409 : 429, undefined, code.startsWith('BRIDGE_'))
    const { store, service } = setup(t, { projectName: 'Alpha', createClient: () => ({ resolveProjectByName: async () => { calls++; throw failure } }) as unknown as DoubaoClient })
    const saved = store.saveSession(secret('A'), { userId: 'A' }, '账号 A', 'manual')
    const account = store.account(saved.id)!
    await assert.rejects(service.resolveProject(account), error => error === failure)
    await assert.rejects(service.resolveProject(account), error => error === failure)
    assert.equal(calls, 2, 'a failed lookup cannot be cached as a successful missing binding')
  },
)

test.each([
  ['BRIDGE_UNAVAILABLE', 503], ['BRIDGE_ACCOUNT_MISMATCH', 409],
  ['BRIDGE_IDENTITY_UNCONFIRMED', 409], ['BRIDGE_TRANSPORT', 502],
] as const)('public %s errors use fixed redacted messages and statuses', (code, status) => {
  const sensitive = 'Cookie=sessionid=private-service-secret https://private.example/identity device_id=private-user'
  const failure = new DoubaoError(sensitive, code, 418, undefined, true)
  const safe = publicError(failure)
  assert.equal(safe.code, code)
  assert.equal(safe.status, status)
  assert.doesNotMatch(safe.error, /private|sessionid|Cookie|https:|device_id/)
  assert.equal(safe.error, publicError(new DoubaoError('another arbitrary explanation', code)).error)
  assert.match(safe.error, /直连/)
})

test('strict backup import verifies the imported cookie in its own browser rather than borrowing the desktop account identity', async t => {
  const desktopReads = vi.spyOn(liveBridge, 'json').mockResolvedValue(jsonResult({ code: 0, data: { user_id_str: 'A', name: '官方账号 A' } }))
  vi.spyOn(liveBridge, 'available').mockResolvedValue(false)
  const ensured = vi.spyOn(liveBridge, 'ensure').mockRejectedValue(new Error('background work must not launch a browser'))
  const verified = vi.spyOn(auth, 'verifySessionInBrowser').mockImplementation(async (session, options) => {
    assert.equal(session.cookie, secret('B').cookie)
    assert.ok(options.signal instanceof AbortSignal)
    assert.equal(options.signal.aborted, false)
    return { userId: 'B', nickname: '独立页面账号 B' }
  })
  const direct = vi.fn(async () => { throw new Error('strict import must not use raw HTTP') })
  const { store, service, directory } = setup(t, { clientOptions: { bridge: true, fetch: direct } })
  const a = store.saveSession(secret('A'), { userId: 'A' }, '账号 A', 'manual')
  const incomingBackup = incoming(['B'])
  ;(incomingBackup.accounts[0] as unknown as Record<string, unknown>).identity = { userId: 'A' }
  const result = await service.dispatch('POST', '/accounts/import-file', { backup: incomingBackup })
  await vi.waitFor(() => assert.deepEqual(service.state().accountCheckingIds, []))
  assert.equal(result.added, 1)
  assert.equal(result.updated, 0)
  assert.equal(result.failed, 0)
  assert.equal(verified.mock.calls.length, 1)
  assert.equal(verified.mock.calls[0][1].directory, directory)
  const imported = store.snapshot('accounts').accounts.find(account => account.identity?.userId === 'B')!
  assert.ok(imported)
  assert.equal(imported.session.cookie, secret('B').cookie)
  assert.equal(imported.identity?.nickname, '独立页面账号 B')
  assert.equal(store.account(a.id)?.session.cookie, secret('A').cookie)
  assert.equal(desktopReads.mock.calls.length, 0, 'the importer may not trust a desktop identity for an unknown cookie')
  assert.equal(ensured.mock.calls.length, 0)
  assert.equal(direct.mock.calls.length, 0)
  assert.doesNotMatch(JSON.stringify(result), /private-strict-service/)
})

test('disposing a pending strict browser import aborts verification and preserves the saved accounts', async t => {
  let started!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  let browserSignal: AbortSignal | undefined
  let closed = false
  const verified = vi.spyOn(auth, 'verifySessionInBrowser').mockImplementation(async (_session, options) => {
    browserSignal = options.signal
    started()
    try {
      return await new Promise<never>((_resolve, reject) => {
        const abort = () => reject(options.signal?.reason ?? new DOMException('cancelled', 'AbortError'))
        if (options.signal?.aborted) abort(); else options.signal?.addEventListener('abort', abort, { once: true })
      })
    } finally { closed = true }
  })
  vi.spyOn(liveBridge, 'available').mockResolvedValue(false)
  const direct = vi.fn(async () => { throw new Error('strict import must not use raw HTTP') })
  const { store, service } = setup(t, { clientOptions: { bridge: true, fetch: direct } })
  store.saveSession(secret('A'), { userId: 'A' }, '账号 A', 'manual')
  const before = store.snapshot(), beforeDisk = readFileSync(store.file, 'utf8')
  const pending = service.dispatch('POST', '/accounts/import-file', { backup: incoming(['B', 'C']) })
  const rejected = assert.rejects(pending, { code: 'DISPOSED' })
  await entered
  await service.dispose()
  assert.equal(browserSignal?.aborted, true)
  await rejected
  assert.equal(closed, true)
  assert.equal(verified.mock.calls.length, 1, 'disposal prevents starting verification for the next imported account')
  assert.deepEqual(store.snapshot(), before)
  assert.equal(readFileSync(store.file, 'utf8'), beforeDisk)
  assert.equal(direct.mock.calls.length, 0)
})

test('disposing a strict browser import into an empty store creates no credential file', async t => {
  let started!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  vi.spyOn(auth, 'verifySessionInBrowser').mockImplementation(async (_session, options) => {
    started()
    return new Promise<never>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
    })
  })
  const { store, service } = setup(t, { clientOptions: { bridge: true } })
  const pending = service.dispatch('POST', '/accounts/import-file', { backup: incoming(['B']) })
  const rejected = assert.rejects(pending, { code: 'DISPOSED' })
  await entered
  await service.dispose()
  await rejected
  assert.equal(store.snapshot('accounts').accounts.length, 0)
  assert.equal(existsSync(store.file), false)
})
