import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { AuthError, type BrowserLoginManager, type BrowserLoginOptions, type LoginStatus } from '../src/auth.js'
import { DockService, checkinDate, type ServiceOptions } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { DoubaoClient } from '../src/doubao/client.js'

const session = { cookie: 'sessionid=automatic-offline-test', userAgent: 'Offline Browser', query: { aid: 'test', device_id: 'offline-device' }, capturedAt: '2026-12-01T00:00:00Z' }
type BrowserOptions = Parameters<NonNullable<ServiceOptions['checkinBrowser']>>[0]
type BrowserResult = Awaited<ReturnType<NonNullable<ServiceOptions['checkinBrowser']>>>
const success = (): BrowserResult => ({ status: 'success', reward: 20 })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
async function flush() { for (let i = 0; i < 40; i++) await Promise.resolve() }
async function until(check: () => boolean) { for (let i = 0; i < 100 && !check(); i++) await Promise.resolve(); assert.ok(check(), 'expected the offline operation to reach its next stage') }
function fixture(t: TestContext, count = 2, options: { enabled?: boolean; perform?: (input: BrowserOptions) => Promise<BrowserResult>; createLogin?: ServiceOptions['createLogin'] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-production-auto-')), store = new DockStore(directory)
  const accounts = Array.from({ length: count }, (_, index) => {
    const saved = store.saveSession({ ...session, cookie: `sessionid=offline-${index}` }, { userId: `offline-user-${index}` }, `账号 ${index}`, 'browser')
    return store.account(saved.id)!
  })
  if (options.enabled) store.mutate(data => { data.autoCheckin = true })
  const calls: BrowserOptions[] = []
  let active = 0, maxActive = 0, nodeClaims = 0
  const service = new DockService({
    store: new DockStore(directory), createLogin: options.createLogin,
    checkinBrowser: async input => {
      calls.push(input); active++; maxActive = Math.max(active, maxActive)
      try { return await (options.perform?.(input) ?? Promise.resolve(success())) }
      finally { active-- }
    },
    createClient: () => ({
      checkin: async () => { nodeClaims++; throw new Error('production must use the browser transport') },
      getQuota: async () => ({ available: 220, windows: [], updatedAt: new Date().toISOString() }),
      listModels: async () => [],
    }) as unknown as DoubaoClient,
  })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, store: service.store, accounts, calls, service, maxActive: () => maxActive, nodeClaims: () => nodeClaims }
}

test('production manual requests and automatic batches share one browser queue across accounts', async t => {
  const gates = Array.from({ length: 3 }, () => deferred<BrowserResult>())
  const f = fixture(t, 3, { perform: input => gates[Number(input.expectedUserId!.split('-').at(-1))].promise })
  const first = f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
  await until(() => f.calls.length === 1)
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  const automatic = f.service.runAutoCheckin()
  const second = f.service.dispatch('POST', '/checkin', { id: f.accounts[1].id })
  await flush(); assert.equal(f.calls.length, 1)
  gates[0].resolve(success()); await until(() => f.calls.length === 2)
  gates[1].resolve(success()); await until(() => f.calls.length === 3)
  gates[2].resolve(success()); await Promise.all([first, second, automatic])
  assert.deepEqual(f.calls.map(call => call.expectedUserId), f.accounts.map(account => account.identity!.userId))
  assert.equal(f.maxActive(), 1, 'separate entry points never overlap real browser processes')
  assert.equal(f.nodeClaims(), 0)
})

test.for(['manual-first', 'auto-first'] as const)('disabling automation preserves an explicit same-account manual request: %s', async (order, t) => {
  const gate = deferred<BrowserResult>()
  const f = fixture(t, 2, { perform: () => gate.promise })
  let manual: Promise<Record<string, unknown>>
  if (order === 'manual-first') {
    manual = f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
    await until(() => f.calls.length === 1)
    await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  } else {
    await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
    await until(() => f.calls.length === 1)
    manual = f.service.dispatch('POST', '/checkin', { id: f.accounts[0].id })
  }
  const automatic = f.service.runAutoCheckin()
  await f.service.dispatch('POST', '/checkin/settings', { enabled: false })
  assert.equal(f.calls[0].signal?.aborted, false, 'an explicit manual waiter retains the shared operation')
  gate.resolve(success()); await Promise.all([manual, automatic])
  assert.equal(f.calls.length, 1, 'the remaining automatic account is left untouched')
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].status, 'success')
  assert.equal(f.store.snapshot().checkins[f.accounts[1].id], undefined)
  assert.equal(f.store.snapshot().activities.reduce((sum, activity) => sum + (activity.reward ?? 0), 0), 20, 'the shared claim is recorded once even when automation stops')
})

test('manual check-in waits for a cancelled automatic browser to close before starting a fresh request', async t => {
  const cleanup = deferred<void>()
  let attempts = 0
  const f = fixture(t, 1, { perform: async input => {
    if (attempts++ === 0) {
      await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }))
      await cleanup.promise
      throw new AuthError('签到已取消。', 'ABORTED', 499)
    }
    return success()
  } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  await f.service.dispatch('POST', '/checkin/settings', { enabled: false })
  const manual = f.service.dispatch('POST', '/checkin/all')
  await flush()
  assert.equal(f.calls.length, 1, 'the previous browser must finish cleanup first')
  cleanup.resolve()
  const result = await manual
  await automatic
  assert.equal(result.failed, 0)
  assert.equal(result.succeeded, 1)
  assert.equal(f.calls.length, 2, 'the manual action starts a new operation instead of inheriting ABORTED')
  assert.equal(f.maxActive(), 1)
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].status, 'success')
})

test.for(['manual-first', 'auto-first', 'manual-only'] as const)('one shared claim contributes its reward to only one activity: %s', async (order, t) => {
  const gate = deferred<BrowserResult>()
  const f = fixture(t, 1, { perform: () => gate.promise })
  let first: Promise<unknown>, second: Promise<unknown>
  if (order === 'auto-first') {
    await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
    first = f.service.runAutoCheckin()
    second = f.service.dispatch('POST', '/checkin/all')
  } else {
    first = f.service.dispatch('POST', '/checkin/all')
    await until(() => f.calls.length === 1)
    if (order === 'manual-first') {
      await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
      second = f.service.runAutoCheckin()
    } else second = f.service.dispatch('POST', '/checkin/all')
  }
  await until(() => f.calls.length === 1)
  gate.resolve(success())
  await Promise.all([first, second])
  const activities = f.store.snapshot().activities.filter(activity => activity.items)
  const items = activities.flatMap(activity => activity.items ?? [])
  assert.equal(f.calls.length, 1)
  assert.equal(activities.length, 2, 'both requested operations remain visible')
  assert.equal(items.filter(item => item.outcome === 'success').length, 1)
  assert.equal(items.filter(item => item.outcome === 'already').length, 1)
  assert.equal(items.reduce((sum, item) => sum + (item.reward ?? 0), 0), 20)
  assert.equal(activities.reduce((sum, activity) => sum + (activity.reward ?? 0), 0), 20)
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].reward, 20)
})

test('cancelling an unconfirmed submitted claim retains its attempts and blocks automatic retries after re-enabling', async t => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-03T01:00:00Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const f = fixture(t, 1, { perform: async input => {
    input.onClaimSubmitted!()
    await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }))
    throw new AuthError('尚未确认签到及奖励结果，请在官方页面检查。', 'CHECKIN_UNCONFIRMED', 502)
  } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  const beforeCancellation = new DockStore(f.directory).snapshot().checkins[f.accounts[0].id]
  assert.equal(beforeCancellation.code, 'CHECKIN_UNCONFIRMED', 'the retry barrier is durable before forwarding a claim')
  await f.service.dispatch('POST', '/checkin/settings', { enabled: false })
  await automatic
  const cancelled = f.store.snapshot().checkins[f.accounts[0].id]
  assert.equal(cancelled.code, 'CHECKIN_UNCONFIRMED')
  assert.equal(cancelled.attempts, 1)
  assert.ok(f.store.snapshot().activities.some(activity => activity.items?.some(item => item.errorCode === 'CHECKIN_UNCONFIRMED')))
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await f.service.runAutoCheckin()
  vi.setSystemTime(new Date('2026-12-03T04:00:00Z'))
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1, 'enabling again cannot bypass manual confirmation or reset attempts')
  assert.deepEqual(f.store.snapshot().checkins[f.accounts[0].id], cancelled)
})

test('disposing after submission preserves the review barrier across plugin restart', async t => {
  const f = fixture(t, 1, { perform: async input => {
    input.onClaimSubmitted!()
    await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }))
    throw new AuthError('尚未确认签到及奖励结果。', 'CHECKIN_UNCONFIRMED', 502)
  } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  await f.service.dispose()
  await automatic
  const restored = new DockStore(f.directory)
  assert.equal(restored.snapshot().autoCheckin, true)
  assert.equal(restored.snapshot().checkins[f.accounts[0].id].code, 'CHECKIN_UNCONFIRMED')
  let retries = 0
  const restarted = new DockService({ store: restored, checkinBrowser: async () => { retries++; return success() } })
  try {
    await restarted.runAutoCheckin()
    assert.equal(retries, 0, 'reloading the plugin must not resubmit an uncertain claim')
  } finally { await restarted.dispose() }
})

test('a confirmed claim survives cancellation during cleanup and is recorded once', async t => {
  const cleanup = deferred<BrowserResult>()
  const f = fixture(t, 1, { perform: input => { input.onClaimSubmitted!(); return cleanup.promise } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  await f.service.dispatch('POST', '/checkin/settings', { enabled: false })
  cleanup.resolve(success())
  await automatic
  assert.equal(f.store.snapshot().checkins[f.accounts[0].id].status, 'success')
  assert.equal(f.store.snapshot().activities.reduce((sum, activity) => sum + (activity.reward ?? 0), 0), 20)
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1)
})

test.for(['RISK_CONTROL', 'CHECKIN_UNCONFIRMED', 'CHECKIN_REWARD_FAILED'] as const)('an automatic batch rechecks a waiting account after its status changes: %s', async (code, t) => {
  const gate = deferred<BrowserResult>()
  const f = fixture(t, 2, { perform: () => gate.promise })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true })
  await until(() => f.calls.length === 1)
  const automatic = f.service.runAutoCheckin()
  f.store.mutate(data => { data.checkins[f.accounts[1].id] = { date: checkinDate(), checkedAt: new Date().toISOString(), status: 'error', attempts: 1, code } })
  gate.resolve(success()); await automatic
  assert.equal(f.calls.length, 1, 'the batch must honor the newer manual-review status')
  assert.equal(f.store.snapshot().checkins[f.accounts[1].id].code, code)
})

test.for(['CHECKIN_UNCONFIRMED', 'CHECKIN_REWARD_FAILED', 'BROWSER_PROTOCOL', 'BROWSER_CLOSED', 'BROWSER_CLEANUP_FAILED'] as const)('production automation does not retry an outcome requiring manual confirmation: %s', async (code, t) => {
  const start = new Date('2026-12-02T01:00:00Z').getTime()
  vi.useFakeTimers({ toFake: ['Date'], now: start }); t.onTestFinished(() => { vi.useRealTimers() })
  const f = fixture(t, 1, { perform: async () => { throw new AuthError('请人工核对签到结果', code, 502) } })
  await f.service.dispatch('POST', '/checkin/settings', { enabled: true }); await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1); assert.equal(f.store.snapshot().checkins[f.accounts[0].id].code, code)
  for (let hour = 1; hour <= 4; hour++) { vi.setSystemTime(start + hour * 3_600_000); await f.service.runAutoCheckin() }
  assert.equal(f.calls.length, 1)
  vi.setSystemTime(new Date('2026-12-02T16:01:00Z')); await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 2, 'the next Beijing day permits a new activity-state check')
})

test('persisted production automation waits for login completion and then runs without opening settings', async t => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date('2026-12-02T01:00:00Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  let status: LoginStatus = { state: 'waiting', message: '离线登录中' }, loginOptions!: BrowserLoginOptions
  const f = fixture(t, 1, { enabled: true, createLogin: options => {
    loginOptions = options
    return { status: () => ({ ...status }), cancel: async () => ({ state: 'cancelled', message: '离线结束' }) } as unknown as BrowserLoginManager
  } })
  await flush(); assert.equal(f.calls.length, 0)
  await vi.advanceTimersByTimeAsync(60_000); assert.equal(f.calls.length, 0)
  await loginOptions.onSession({ ...session, cookie: 'sessionid=offline-renewed' }, { userId: 'offline-user-0' })
  await flush(); assert.equal(f.calls.length, 0, 'the session callback still occurs while login is waiting')
  status = { state: 'success', message: '离线登录完成' }
  await vi.advanceTimersByTimeAsync(60_000); await f.service.runAutoCheckin()
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].session.cookie, 'sessionid=offline-renewed')
  assert.equal(new DockStore(f.directory).snapshot().autoCheckin, true)
  await f.service.dispose(); await vi.advanceTimersByTimeAsync(24 * 3_600_000)
  assert.equal(f.calls.length, 1, 'disposal removes the automatic timer')
})
