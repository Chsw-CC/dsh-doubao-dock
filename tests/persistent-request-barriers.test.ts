import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, vi, type TestContext } from 'vitest'
import { DockStore, requestBarrierKey } from '../src/store.js'
import { DockService } from '../src/service.js'
import { DoubaoClient, DoubaoError } from '../src/doubao/client.js'
import { getAccountScheduler, resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import { acquireAccountGeneration } from '../src/doubao/generation-queue.js'
import type { BrowserLoginManager, BrowserLoginOptions } from '../src/auth.js'
import type { Account, DoubaoSessionSecret, ModelConfig } from '../src/types.js'
import { ACCOUNT_BACKUP_FORMAT } from '../src/validation.js'

const userId = 'offline-persistent-private-user'
const secret: DoubaoSessionSecret = { cookie: 'sessionid=offline-persistent-private-cookie', userAgent: 'Offline persistent browser', query: { device_id: userId }, capturedAt: '2026-12-07T00:00:00.000Z' }
const model: ModelConfig = { id: 'offline', modelItemKey: '9', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-persistent-barriers-')), store = new DockStore(directory)
  const saved = store.saveSession(secret, { userId }, 'Offline', 'manual'), account = store.account(saved.id)!
  let persist!: BrowserLoginOptions['onSession']
  const options = {
    store,
    createLogin: (options: BrowserLoginOptions) => {
      persist = options.onSession
      return { status: () => ({ state: 'idle', message: 'offline' }), cancel: async () => ({ state: 'cancelled', message: 'offline' }) } as BrowserLoginManager
    },
    createClient: (row: Account) => ({ getIdentity: async () => ({ userId: row.session.query?.device_id }), getQuota: async () => ({ available: 10, windows: [], updatedAt: new Date().toISOString() }), listModels: async () => [model] }) as unknown as DoubaoClient,
    checkinStatusBrowser: async () => ({ status: 'pending' as const }),
  }
  const service = new DockService(options)
  t.onTestFinished(async () => {
    vi.restoreAllMocks()
    await service.dispose()
    for (const row of store.snapshot('accounts').accounts) resetAccountScheduler(row.id)
    rmSync(directory, { recursive: true, force: true })
  })
  return { directory, store, account, service, options, persist: () => persist(secret, { userId }) }
}

function childBarrier(directory: string, accountId: string): { blocked: boolean; code?: string } {
  const source = (file: string) => pathToFileURL(join(process.cwd(), 'src', file)).href
  const code = `
    import { DockStore } from ${JSON.stringify(source('store.ts'))};
    import { DockService } from ${JSON.stringify(source('service.ts'))};
    import { getAccountScheduler } from ${JSON.stringify(source('doubao/request-scheduler.ts'))};
    const store = new DockStore(${JSON.stringify(directory)});
    const service = new DockService({store});
    let result = {blocked:false};
    try { getAccountScheduler(${JSON.stringify(accountId)}).assertAvailable(); }
    catch (error) { result = {blocked:true,code:error.code}; }
    await service.dispose();
    console.log(JSON.stringify(result));
  `
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: process.cwd(), encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim())
}

test('verification barriers survive a genuinely new Node process without retaining error text or exposing secrets', async t => {
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id)
  scheduler.pause(new DoubaoError(`raw-private-error ${secret.cookie} ${userId}`, 'RISK_CHALLENGE', 429))
  const raw = JSON.parse(readFileSync(f.store.file, 'utf8'))
  assert.deepEqual(Object.keys(raw.requestBarriers), [requestBarrierKey(f.account)])
  assert.deepEqual(Object.keys(raw.requestBarriers[requestBarrierKey(f.account)]).sort(), ['code', 'recordedAt'])
  assert.doesNotMatch(JSON.stringify(raw.requestBarriers), /raw-private-error|offline-persistent-private/)
  assert.doesNotMatch(JSON.stringify(f.service.state()), /raw-private-error|offline-persistent-private-cookie/)
  assert.doesNotMatch(JSON.stringify(f.service.diagnostics()), /raw-private-error|offline-persistent-private/)
  await f.service.dispose()
  assert.deepEqual(childBarrier(f.directory, f.account.id), { blocked: true, code: 'RISK_CHALLENGE' })
})

for (const operation of ['login', 'identical-import'] as const) test(`verified ${operation} clears the persistent barrier even when the session bytes are unchanged`, async t => {
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id)
  scheduler.pause(new DoubaoError('offline verification', 'RISK_CHALLENGE', 429))
  const epoch = scheduler.epoch
  if (operation === 'login') await f.persist()
  else {
    const imported = await f.service.dispatch('POST', '/accounts/import-file', { backup: { format: ACCOUNT_BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(), accounts: [{ label: 'Offline imported', session: secret }] } })
    assert.equal(imported.failed, 0)
  }
  assert.equal(scheduler.epoch, epoch + 1)
  assert.equal(f.store.requestBarrier(f.account), undefined)
  assert.equal(new DockStore(f.directory).requestBarrier(f.account), undefined)
  scheduler.assertAvailable()
  await new Promise(resolve => setImmediate(resolve))
})

test('ordinary selection, rename, quota changes and a new local id do not remove a stable user barrier', async t => {
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id)
  scheduler.pause(new DoubaoError('offline verification', 'RISK_CHALLENGE', 429))
  const other = f.store.saveSession({ ...secret, cookie: 'sessionid=other-private-cookie' }, { userId: 'other-private-user' }, 'Other', 'manual')
  await f.service.dispatch('POST', '/accounts/activate', { id: other.id })
  await f.service.dispatch('POST', '/accounts/activate', { id: f.account.id })
  f.store.rename(f.account.id, 'Renamed')
  f.store.mutate(state => { state.quota[f.account.id] = { available: 20, windows: [], updatedAt: new Date().toISOString() } })
  assert.equal(f.store.requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
  assert.throws(() => scheduler.assertAvailable(), { code: 'RISK_CHALLENGE' })
  const newLocalId = 'offline-recreated-local-account'
  f.store.mutate(state => { const row = state.accounts.find(row => row.id === f.account.id)!; row.id = newLocalId; state.activeAccountId = newLocalId })
  const restored = new DockStore(f.directory).account(newLocalId)!
  assert.equal(requestBarrierKey(restored), requestBarrierKey(f.account))
  await f.service.dispose()
  assert.deepEqual(childBarrier(f.directory, newLocalId), { blocked: true, code: 'RISK_CHALLENGE' })
})

for (const operation of ['login', 'import'] as const) test(`failed verified ${operation} persistence cannot clear an existing barrier`, async t => {
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id)
  scheduler.pause(new DoubaoError('offline verification', 'RISK_CHALLENGE', 429))
  const epoch = scheduler.epoch
  if (operation === 'login') {
    vi.spyOn(f.store, 'saveSession').mockImplementationOnce(() => { throw new Error('offline session commit failed') })
    assert.throws(() => f.persist(), /offline session commit failed/)
  } else {
    vi.spyOn(f.store, 'importAccounts').mockImplementationOnce(() => { throw new Error('offline import commit failed') })
    await assert.rejects(f.service.dispatch('POST', '/accounts/import-file', { backup: { format: ACCOUNT_BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(), accounts: [{ label: 'Offline imported', session: secret }] } }), /offline import commit failed/)
  }
  assert.equal(scheduler.epoch, epoch)
  assert.throws(() => scheduler.assertAvailable(), { code: 'RISK_CHALLENGE' })
  assert.equal(new DockStore(f.directory).requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
})

test('a failed durable clear leaves the paused queue and its epoch unchanged', t => {
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id)
  scheduler.pause(new DoubaoError('offline verification', 'RISK_CHALLENGE', 429))
  const epoch = scheduler.epoch, save = f.store.saveRequestBarrier.bind(f.store)
  vi.spyOn(f.store, 'saveRequestBarrier').mockImplementation((account, barrier) => { if (!barrier) throw new Error('offline disk unavailable'); save(account, barrier) })
  assert.throws(() => resumeAccountScheduler(f.account.id), /offline disk unavailable/)
  assert.equal(scheduler.epoch, epoch)
  assert.throws(() => scheduler.assertAvailable(), { code: 'RISK_CHALLENGE' })
  assert.equal(new DockStore(f.directory).requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
})

test('a failed durable pause still rejects active process requests and reports the storage failure', t => {
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id)
  vi.spyOn(f.store, 'saveRequestBarrier').mockImplementationOnce(() => { throw new Error('offline disk unavailable') })
  assert.throws(() => scheduler.pause(new DoubaoError('offline verification', 'RISK_CHALLENGE', 429)), /offline disk unavailable/)
  assert.throws(() => scheduler.assertAvailable(), { code: 'RISK_CHALLENGE' })
  assert.equal(f.store.requestBarrier(f.account), undefined, 'a failed write must not be falsely reported as durable')
})

test('disposing a service unregisters its persistence listener without clearing an existing durable barrier', async t => {
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id)
  scheduler.pause(new DoubaoError('offline verification', 'RISK_CHALLENGE', 429))
  await f.service.dispose()
  const save = vi.spyOn(f.store, 'saveRequestBarrier')
  scheduler.pause(new DoubaoError('offline later response', 'GENERATION_UNCONFIRMED', 409))
  assert.equal(save.mock.calls.length, 0)
  assert.equal(new DockStore(f.directory).requestBarrier(f.account)?.code, 'RISK_CHALLENGE')
})

test('a disposed service keeps an active generation\'s critical barrier observer until cleanup releases its lease', async t => {
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id)
  const acquired = acquireAccountGeneration(f.account.id), release = typeof acquired === 'function' ? acquired : await acquired
  try {
    await f.service.dispose()
    assert.equal(f.service.signal.aborted, true)
    scheduler.pause(new DoubaoError('offline uncertain stop', 'GENERATION_UNCONFIRMED', 409))
    assert.equal(new DockStore(f.directory).requestBarrier(f.account)?.code, 'GENERATION_UNCONFIRMED')
    release()
    const save = vi.spyOn(f.store, 'saveRequestBarrier')
    scheduler.pause(new DoubaoError('offline response after settled cleanup', 'RISK_CHALLENGE', 429))
    assert.equal(save.mock.calls.length, 0, 'the persistence observer must detach after the final generation cleanup')
    assert.equal(new DockStore(f.directory).requestBarrier(f.account)?.code, 'GENERATION_UNCONFIRMED')
  } finally { release() }
})

test('a failed service constructor unregisters persistence observers from its partially initialized state', async t => {
  const f = fixture(t)
  await f.service.dispose()
  resetAccountScheduler(f.account.id)
  const save = vi.spyOn(f.store, 'saveRequestBarrier')
  assert.throws(() => new DockService({ ...f.options, createLogin: () => { throw new Error('offline login initialization failed') } }), /offline login initialization failed/)
  save.mockClear()
  getAccountScheduler(f.account.id).pause(new DoubaoError('offline later pause', 'RISK_CHALLENGE', 429))
  assert.equal(save.mock.calls.length, 0, 'a failed constructor has no owner to release an orphaned persistence callback later')
})
