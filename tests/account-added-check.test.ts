import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { DockStore } from '../src/store.js'
import { DockService } from '../src/service.js'
import { DoubaoError, type DoubaoClient } from '../src/doubao/client.js'
import type { BrowserLoginManager, BrowserLoginOptions } from '../src/auth.js'
import type { DoubaoSessionSecret } from '../src/types.js'

const session = (userId: string): DoubaoSessionSecret => ({ cookie: `sessionid=added-check-${userId}`, userAgent: 'Fixture Browser', query: { aid: 'fixture', device_id: userId }, capturedAt: new Date().toISOString() })

test('adding an account starts one background read-only check, publishes its progress, and leaves other accounts alone', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-added-check-')), store = new DockStore(directory)
  const unrelated = store.saveSession(session('existing'), { userId: 'existing' }, '已有账号', 'browser')
  let persist!: BrowserLoginOptions['onSession'], release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const reads: string[] = [], quotaReads: string[] = [], identityReads: string[] = []
  let claims = 0
  const service = new DockService({ store, createLogin: options => {
    persist = options.onSession
    return { status: () => ({ state: 'idle', message: 'fixture' }), cancel: async () => ({ state: 'cancelled', message: 'fixture' }) } as BrowserLoginManager
  }, createClient: account => ({
    getIdentity: async () => { identityReads.push(account.id); return { userId: account.identity?.userId } },
    getQuota: async () => { quotaReads.push(account.id); return { available: 99, windows: [], updatedAt: new Date().toISOString() } },
    listModels: async () => [],
    checkin: async () => { claims++; return { status: 'success' } },
  }) as unknown as DoubaoClient, checkinStatusBrowser: async options => {
    reads.push(options.expectedUserId!)
    await new Promise<void>(resolve => { release = resolve; entered() })
    return { status: 'pending' }
  } })
  t.onTestFinished(async () => { release?.(); await service.dispose(); rmSync(directory, { recursive: true, force: true }) })

  await persist(session('new'), { userId: 'new', nickname: '新增账号' })
  await started
  const added = store.publicAccounts().find(account => account.identity?.userId === 'new')!
  assert.ok(added)
  assert.deepEqual(service.state().accountCheckingIds, [added.id])
  const joined = service.dispatch('POST', '/accounts/check', { id: added.id, automatic: true })
  release()
  await joined
  assert.deepEqual(identityReads, [], 'the freshly verified login identity can be reused')
  assert.deepEqual(quotaReads, [added.id])
  assert.deepEqual(reads, ['new'])
  assert.deepEqual(service.state().accountCheckingIds, [])
  assert.equal(store.publicAccounts().find(account => account.id === added.id)?.checkinCheck?.status, 'pending')
  assert.equal(store.snapshot().health[added.id].state, 'available')
  assert.equal(store.snapshot().quota[added.id].available, 99)
  assert.equal(store.snapshot().health[unrelated.id], undefined)
  assert.equal(store.snapshot().autoCheckin, false)
  assert.equal(claims, 0, 'account addition must not claim a reward')
})

test('successful file imports automatically check each verified account once without revalidating failed entries', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-imported-check-')), store = new DockStore(directory)
  store.saveSession(session('unrelated'), { userId: 'unrelated' }, '已有账号', 'browser')
  const identities: string[] = [], quotas: string[] = [], observations: string[] = []
  const service = new DockService({ store, createClient: account => ({
    getIdentity: async () => {
      const id = account.session.query!.device_id
      identities.push(id)
      if (id === 'expired') throw new DoubaoError('expired fixture', 'AUTH', 401)
      return { userId: id }
    },
    getQuota: async () => { quotas.push(account.identity!.userId!); return { windows: [], updatedAt: new Date().toISOString() } },
  }) as unknown as DoubaoClient, checkinStatusBrowser: async options => { observations.push(options.expectedUserId!); return { status: 'pending' } } })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  const result = await service.dispatch('POST', '/accounts/import-file', { backup: {
    format: 'dsh-doubao-dock.accounts', version: 1, exportedAt: new Date().toISOString(),
    accounts: ['first', 'expired', 'second'].map(id => ({ label: id, session: session(id) })),
  } })
  assert.equal(result.added, 2)
  assert.equal(result.failed, 1)
  await vi.waitFor(() => { assert.deepEqual(service.state().accountCheckingIds, []) })
  assert.deepEqual(identities.sort(), ['expired', 'first', 'second'])
  assert.deepEqual(quotas.sort(), ['first', 'second'])
  assert.deepEqual(observations.sort(), ['first', 'second'])
  assert.ok(store.publicAccounts().filter(account => account.identity?.userId !== 'unrelated').every(account => account.health?.state === 'available' && account.checkinCheck?.status === 'pending'))
  assert.equal(store.snapshot().autoCheckin, false)
})
