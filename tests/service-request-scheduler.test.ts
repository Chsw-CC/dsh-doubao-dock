import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { DockStore } from '../src/store.js'
import { DockService } from '../src/service.js'
import { DoubaoError, DoubaoClient } from '../src/doubao/client.js'
import { getAccountScheduler, RequestCooldownError, resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import { ACCOUNT_BACKUP_FORMAT } from '../src/validation.js'
import type { BrowserLoginManager, BrowserLoginOptions } from '../src/auth.js'
import type { DoubaoSessionSecret, SessionIdentity } from '../src/types.js'

const session = (userId: string, revision = 'old'): DoubaoSessionSecret => ({
  cookie: `sessionid=offline-service-scheduler-${userId}-${revision}`,
  userAgent: 'Offline scheduler browser',
  query: { aid: 'offline-aid', device_id: userId },
  capturedAt: '2026-12-04T00:00:00.000Z',
})

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-service-scheduler-')), store = new DockStore(directory)
  const account = store.saveSession(session('first'), { userId: 'first' }, '第一个账号', 'browser')
  let persist!: BrowserLoginOptions['onSession']
  const service = new DockService({
    store,
    createLogin: options => {
      persist = options.onSession
      return {
        status: () => ({ state: 'idle', message: 'offline fixture' }),
        cancel: async () => ({ state: 'cancelled', message: 'offline fixture' }),
      } as BrowserLoginManager
    },
    createClient: account => ({
      getIdentity: async () => ({ userId: account.session.query!.device_id }),
      getQuota: async () => ({ available: 99, windows: [], updatedAt: new Date().toISOString() }),
      listModels: async () => [],
    }) as unknown as DoubaoClient,
    checkinStatusBrowser: async () => ({ status: 'pending' }),
  })
  t.onTestFinished(async () => {
    await service.dispose()
    for (const row of store.snapshot().accounts) resetAccountScheduler(row.id)
    vi.useRealTimers()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    store, service, account,
    persist: (secret: DoubaoSessionSecret, identity: SessionIdentity) => persist(secret, identity),
  }
}

for (const entry of ['login', 'import'] as const) test(`verified ${entry} resumes the shared account after saving, retaining cooldown and discarding old queued requests`, async t => {
  vi.useFakeTimers()
  const f = fixture(t), scheduler = getAccountScheduler(f.account.id), controller = new AbortController()
  const originalEpoch = scheduler.epoch
  const oldClient = new DoubaoClient({ session: session('first'), accountId: f.account.id, requestForTests: async () => { assert.fail('obsolete client must not dispatch') } })
  let replayed = 0
  await scheduler.acquire(controller.signal)
  const staleRequest = scheduler.acquire(controller.signal).then(() => { replayed++ })
  const discarded = assert.rejects(staleRequest, RequestCooldownError)
  assert.equal(scheduler.backoff().retryAfterMs, 10000)
  scheduler.pause(new DoubaoError('offline verification pause', 'RISK_CHALLENGE', 429, undefined, true))
  await discarded

  const renewed = session('first', 'renewed')
  if (entry === 'login') await f.persist(renewed, { userId: 'first' })
  else {
    const imported = await f.service.dispatch('POST', '/accounts/import-file', { backup: {
      format: ACCOUNT_BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(),
      accounts: [{ label: '已更新账号', session: renewed }],
    } })
    assert.equal(imported.updated, 1)
    assert.equal(imported.failed, 0)
  }

  assert.equal(f.store.account(f.account.id)?.session.cookie, renewed.cookie)
  assert.equal(getAccountScheduler(f.account.id), scheduler, 'saved sessions must resume the same shared scheduler')
  assert.equal(scheduler.epoch, originalEpoch + 1)
  await assert.rejects(oldClient.getIdentity(), { code: 'ACCOUNT_CHANGED', status: 409, local: true })
  await assert.rejects(scheduler.acquire(controller.signal), error => error instanceof RequestCooldownError && error.retryAfterMs === 10000)
  await vi.advanceTimersByTimeAsync(10000)
  assert.equal(replayed, 0, 'neither saving a verified session nor cooldown expiry may replay a rejected request')
  await scheduler.acquire(controller.signal)
  assert.equal(scheduler.backoff().retryAfterMs, 30000, 'verified login must preserve the account cooldown escalation')
})

test('activating another account and switching back does not lift an account verification pause', async t => {
  const f = fixture(t)
  const second = f.store.saveSession(session('second'), { userId: 'second' }, '第二个账号', 'browser')
  const scheduler = getAccountScheduler(f.account.id)
  const paused = new DoubaoError('offline verification pause', 'RISK_CHALLENGE', 429, undefined, true)
  scheduler.pause(paused)

  await f.service.dispatch('POST', '/accounts/activate', { id: second.id })
  await f.service.dispatch('POST', '/accounts/activate', { id: f.account.id })

  assert.equal(f.store.account()?.id, f.account.id)
  await assert.rejects(getAccountScheduler(f.account.id).acquire(new AbortController().signal), error => error === paused)
})
