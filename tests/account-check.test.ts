import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { DockStore } from '../src/store.js'
import { ACCOUNT_CHECK_INTERVAL_MS, DockService } from '../src/service.js'
import { DoubaoError, type DoubaoClient } from '../src/doubao/client.js'
import type { Account, Health, QuotaSummary, SessionIdentity } from '../src/types.js'

const now = Date.parse('2026-12-03T02:00:00.000Z')
const session = { cookie: 'sessionid=check-fixture', userAgent: 'Fixture Browser', query: { aid: 'fixture', device_id: 'fixture-device' }, capturedAt: new Date(now).toISOString() }
function fixture(t: TestContext, identity?: (account: Account) => Promise<SessionIdentity>, quota?: () => Promise<QuotaSummary>) {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
  const dir = mkdtempSync(join(tmpdir(), 'doubao-daily-check-'))
  const store = new DockStore(dir), services: DockService[] = [], checks: string[] = [], quotas: string[] = []
  const accounts = ['first', 'second'].map(userId => store.saveSession({ ...session, cookie: `sessionid=${userId}-fixture` }, { userId }, userId, 'browser'))
  const reopen = () => {
    const service = new DockService({ store: services.length ? new DockStore(dir) : store, createClient: account => ({
      getIdentity: async () => { checks.push(account.id); return identity ? identity(account) : { userId: account.identity?.userId } },
      getQuota: async () => { quotas.push(account.id); return quota ? quota() : { available: 42, windows: [], updatedAt: new Date().toISOString() } },
    }) as unknown as DoubaoClient })
    services.push(service); return service
  }
  t.onTestFinished(async () => { for (const service of services) await service.dispose(); rmSync(dir, { recursive: true, force: true }); vi.useRealTimers() })
  return { store, accounts, checks, quotas, reopen, service: reopen() }
}

test('automatic checks reuse persisted results for 24 hours, while manual checks remain available', async t => {
  const { store, service, accounts, checks, quotas, reopen } = fixture(t)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, accounts.map(account => account.id))
  assert.deepEqual(quotas, checks)
  const checked = store.snapshot()
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(store.snapshot(), checked, 'a skipped check must not update timestamps or create activity')
  const restarted = reopen()
  vi.setSystemTime(now + ACCOUNT_CHECK_INTERVAL_MS - 1)
  await restarted.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, 2, 'plugin restart must not reset the daily limit')
  await restarted.dispatch('POST', '/accounts/check', {})
  await restarted.dispatch('POST', '/accounts/check', { id: accounts[0].id })
  assert.equal(checks.length, 5, 'each completed manual check must still reach upstream')
})

test('restarting retains every account quota while fresh daily checks skip upstream probes', async t => {
  const { service, accounts, checks, quotas, reopen } = fixture(t)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  const before = service.state()
  const activeId = before.activeAccountId, backupId = accounts.find(account => account.id !== activeId)!.id
  const backupQuota = before.accounts.find(account => account.id === backupId)!.quota
  assert.ok(backupQuota)
  vi.setSystemTime(now + 60_000)
  const restarted = reopen()
  await restarted.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(restarted.state().accounts, before.accounts, 'a restart must preserve displayed balances for non-active accounts as well as their fresh health')
  assert.equal(checks.length, accounts.length)
  assert.equal(quotas.length, accounts.length, 'restoring cached balances must not add automatic upstream calls')
  await restarted.dispatch('GET', '/quota')
  assert.equal(quotas.length, accounts.length + 1, 'the settings page may refresh the active quota independently')
  assert.equal(quotas.at(-1), activeId)
  assert.deepEqual(restarted.state().accounts.find(account => account.id === backupId)!.quota, backupQuota)
})

test('automatic checks only recheck expired accounts and include the exact 24-hour boundary', async t => {
  const { store, service, accounts, checks } = fixture(t)
  store.mutate(d => {
    d.health[accounts[0].id] = { state: 'available', checkedAt: new Date(now - ACCOUNT_CHECK_INTERVAL_MS).toISOString() }
    d.health[accounts[1].id] = { state: 'available', checkedAt: new Date(now - ACCOUNT_CHECK_INTERVAL_MS + 1).toISOString() }
  })
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, [accounts[0].id])
  vi.setSystemTime(now + 1)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, accounts.map(account => account.id))
})

test.for(['available', 'credentials', 'rate_limited', 'network', 'error'] as const)('recent %s results do not trigger repeated automatic retries', async (state, t) => {
  const { store, service, accounts, checks } = fixture(t)
  const health: Health = { state, checkedAt: new Date(now - 1).toISOString() }
  store.mutate(d => { for (const account of accounts) d.health[account.id] = health })
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, [])
  assert.deepEqual(store.publicAccounts().map(account => account.health), [health, health])
})

test.for([
  { state: 'unknown', checkedAt: new Date(now).toISOString() },
  { state: 'available', checkedAt: 'not-a-date' },
  { state: 'available', checkedAt: new Date(now + 1).toISOString() },
  undefined,
] as Array<Health | undefined>)('unknown, missing and invalid check times remain due: %j', async (health, t) => {
  const { store, service, accounts, checks } = fixture(t)
  if (health) store.mutate(d => { d.health[accounts[0].id] = health })
  await service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  assert.deepEqual(checks, [accounts[0].id])
  assert.equal(store.snapshot().health[accounts[0].id].state, 'available')
})

test('simultaneous page openings share one in-flight check per account and session', async t => {
  let release: (() => void) | undefined
  let hold = true
  const { service, checks } = fixture(t, async account => {
    if (hold) { hold = false; await new Promise<void>(resolve => { release = resolve }) }
    return { userId: account.identity?.userId }
  })
  const first = service.dispatch('POST', '/accounts/check', { automatic: true })
  const second = service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, 1)
  assert.ok(release); release()
  assert.deepEqual(await first, await second)
  assert.equal(checks.length, 2)
})

test('failed checks are cached as failures rather than retried on every opening', async t => {
  const { service, store, checks } = fixture(t, async () => { throw new DoubaoError('fixture expired', 'AUTH', 401) })
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.ok(store.publicAccounts().every(account => account.health?.state === 'credentials'))
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, 2)
  await service.dispatch('POST', '/accounts/check', {})
  assert.equal(checks.length, 4)
})

test('renewing a session invalidates its daily check without rechecking unrelated accounts', async t => {
  const { service, store, accounts, checks } = fixture(t)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  const renewed = store.saveSession({ ...session, cookie: 'sessionid=renewed-fixture' }, { userId: 'first' }, 'first', 'browser')
  assert.equal(renewed.id, accounts[0].id)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.deepEqual(checks, [accounts[0].id, accounts[1].id, accounts[0].id])
})

test('real authentication failures mark the bound account immediately and ignore obsolete sessions', async t => {
  const { service, store, accounts, checks } = fixture(t)
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  const original = store.account(accounts[0].id)!
  await service.dispatch('POST', '/accounts/activate', { id: accounts[1].id })
  service.reportAccountError(original, new DoubaoError('fixture expired', 'AUTH', 401))
  assert.equal(store.snapshot().health[accounts[0].id].state, 'credentials')
  assert.equal(store.snapshot().health[accounts[1].id].state, 'available')
  await service.dispatch('POST', '/accounts/check', { automatic: true })
  assert.equal(checks.length, 2, 'an observed authentication failure must not trigger another probe')
  const before = store.snapshot()
  service.reportAccountError(original, new DoubaoError('fixture offline', 'TRANSPORT', 502))
  assert.deepEqual(store.snapshot(), before)
  store.saveSession({ ...session, cookie: 'sessionid=renewed-fixture' }, { userId: 'first' }, 'first', 'browser')
  const renewed = store.snapshot()
  service.reportAccountError(original, new DoubaoError('old fixture expired', 'AUTH', 401))
  assert.deepEqual(store.snapshot(), renewed)
  const current = store.account(accounts[0].id)!
  await service.dispose()
  service.reportAccountError(current, new DoubaoError('disposed fixture expired', 'AUTH', 401))
  assert.deepEqual(store.snapshot(), renewed)
})

test('automatic-check flags are validated before any upstream calls', async t => {
  const { service, checks } = fixture(t)
  await assert.rejects(service.dispatch('POST', '/accounts/check', { automatic: 'true' }), /布尔值/)
  assert.deepEqual(checks, [])
})

test.for(['identity', 'quota'] as const)('an in-flight %s check cannot overwrite a newer real authentication failure', async (phase, t) => {
  let release: (() => void) | undefined
  let entered: (() => void) | undefined
  const started = new Promise<void>(resolve => { entered = resolve })
  const wait = () => new Promise<void>(resolve => { release = resolve; entered!() })
  const { service, store, accounts } = fixture(t,
    async account => { if (phase === 'identity') await wait(); return { userId: account.identity?.userId } },
    async () => { if (phase === 'quota') await wait(); return { windows: [], updatedAt: new Date().toISOString() } },
  )
  const pending = service.dispatch('POST', '/accounts/check', { id: accounts[0].id, automatic: true })
  await started
  assert.ok(release)
  service.reportAccountError(store.account(accounts[0].id)!, new DoubaoError('fixture expired', 'AUTH', 401))
  const observed = store.snapshot().health[accounts[0].id]
  release()
  const result = await pending
  assert.deepEqual(result.health, observed, 'even failures in the same millisecond take precedence over the pending probe')
  assert.deepEqual(store.snapshot().health[accounts[0].id], observed)
})
