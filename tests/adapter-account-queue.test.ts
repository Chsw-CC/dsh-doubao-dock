import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import { ACCOUNT_GENERATION_QUEUE_LIMIT, createDoubaoAdapter, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { DoubaoClient, DoubaoError } from '../src/doubao/client.js'
import { getAccountScheduler, resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import type { Account, ModelConfig } from '../src/types.js'

const model: ModelConfig = { id: 'queue-model', modelItemKey: 'queue-model', mode: 'work', source: 'manual', name: 'Offline queue', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
let fixtureId = 0
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => {
  const chunks: HostChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
const failure = (chunks: HostChunk[]): string | undefined => {
  const last = chunks.at(-1)
  return last?.type === 'finish' ? last.reason.failure?.code : undefined
}

function setup(t: TestContext) {
  const id = ++fixtureId
  const session = { cookie: 'sessionid=offline-queue-session', userAgent: 'Offline queue browser', capturedAt: '2026-12-04' }
  const first: Account = { id: `queue-${id}-first`, label: 'First', session, source: 'manual', createdAt: '2026-12-04' }
  const second: Account = { ...first, id: `queue-${id}-second`, label: 'Second' }
  const currentAccounts = new Map([[first.id, first], [second.id, second]])
  let selected = first
  let switchAccount: (() => Account | undefined) | undefined
  const events: Array<{ name: string; kind: 'start' | 'cleanup' | 'clean'; account: string }> = []
  const created: Account[] = []
  const jobs = new Map<string, {
    started: ReturnType<typeof deferred>; finish: ReturnType<typeof deferred>
    cleaning: ReturnType<typeof deferred>; cleaned: ReturnType<typeof deferred>; cleanup: ReturnType<typeof deferred>
    cancellable?: boolean; error?: Error; failures: number
  }>()
  const runs: Array<Promise<HostChunk[]>> = []
  const deps = {
    getAccount: () => selected, getModels: () => [model], switchAccount: () => switchAccount?.(),
    isAccountCurrent: (account: Account) => JSON.stringify(currentAccounts.get(account.id)?.session) === JSON.stringify(account.session),
    createClient(account: Account) {
      created.push(structuredClone(account))
      const client = new DoubaoClient({ session: account.session })
      client.streamWorkChat = async function* (prompt, options) {
        const name = /\[user\] ([^\n]+)/u.exec(prompt)?.[1] ?? ''
        const job = jobs.get(name)
        assert.ok(job, 'every offline upstream request needs an explicit fixture')
        events.push({ name, kind: 'start', account: account.id })
        job.started.resolve()
        let abort: (() => void) | undefined
        try {
          if (job.cancellable && options.signal) {
            const aborted = new Promise<never>((_resolve, reject) => {
              abort = () => reject(new DOMException('offline cancellation', 'AbortError'))
              options.signal!.addEventListener('abort', abort, { once: true })
              if (options.signal!.aborted) abort()
            })
            await Promise.race([job.finish.promise, aborted])
          } else await job.finish.promise
          if (job.failures > 0) { job.failures--; throw job.error }
          yield { text: 'offline reply' }
          yield { done: true }
        } finally {
          if (abort) options.signal?.removeEventListener('abort', abort)
          events.push({ name, kind: 'cleanup', account: account.id })
          job.cleaning.resolve()
          await job.cleanup.promise
          events.push({ name, kind: 'clean', account: account.id })
          job.cleaned.resolve()
        }
      }
      return client
    },
  }
  const adapter = createDoubaoAdapter(deps)
  const job = (name: string, options: { holdCleanup?: boolean; cancellable?: boolean; error?: Error } = {}) => {
    const value = { started: deferred(), finish: deferred(), cleaning: deferred(), cleaned: deferred(), cleanup: deferred(),
      cancellable: options.cancellable, error: options.error, failures: options.error ? 1 : 0 }
    if (!options.holdCleanup) value.cleanup.resolve()
    jobs.set(name, value)
    return value
  }
  const start = (name: string, options: Partial<GenerateOptions> = {}, target = adapter) => {
    const pending = collect(target.stream({ model: model.id, sessionId: `host-${name}`, messages: [{ role: 'user', content: name }], ...options }))
    runs.push(pending)
    return pending
  }
  t.onTestFinished(async () => {
    for (const value of jobs.values()) { value.finish.resolve(); value.cleanup.resolve() }
    await Promise.allSettled(runs)
    resetAccountScheduler(first.id)
    resetAccountScheduler(second.id)
  })
  return { first, second, adapter, job, start, created, events,
    select: (account: Account) => { selected = account; currentAccounts.set(account.id, account) },
    switch: (callback: () => Account | undefined) => { switchAccount = callback },
    anotherAdapter: () => createDoubaoAdapter(deps),
  }
}

test('same-account generations run FIFO only after full upstream cleanup, including another adapter instance', async t => {
  const f = setup(t), first = f.job('first', { holdCleanup: true }), second = f.job('second'), third = f.job('third')
  const one = f.start('first')
  await first.started.promise
  const two = f.start('second'), three = f.start('third', {}, f.anotherAdapter())
  assert.deepEqual(f.events.map(event => `${event.name}:${event.kind}`), ['first:start'])
  first.finish.resolve()
  await first.cleaning.promise
  assert.deepEqual(f.events.map(event => `${event.name}:${event.kind}`), ['first:start', 'first:cleanup'])
  first.cleanup.resolve()
  await second.started.promise
  assert.ok(f.events.findIndex(event => event.name === 'first' && event.kind === 'clean') < f.events.findIndex(event => event.name === 'second' && event.kind === 'start'))
  assert.ok(!f.events.some(event => event.name === 'third'))
  second.finish.resolve()
  await third.started.promise
  third.finish.resolve()
  for (const chunks of await Promise.all([one, two, three])) assert.equal(failure(chunks), undefined)
  assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['first', 'second', 'third'])
})

test('same Host conversation is rejected immediately while active or waiting for its account', async t => {
  const f = setup(t), active = f.job('active'), waiting = f.job('waiting')
  f.job('duplicate-active'); f.job('duplicate-waiting')
  const one = f.start('active')
  await active.started.promise
  const two = f.start('waiting')
  assert.equal(failure(await f.start('duplicate-active', { sessionId: 'host-active' })), 'CONVERSATION_BUSY')
  assert.equal(failure(await f.start('duplicate-waiting', { sessionId: 'host-waiting' })), 'CONVERSATION_BUSY')
  assert.deepEqual(f.events.map(event => event.name), ['active'])
  active.finish.resolve()
  await waiting.started.promise
  waiting.finish.resolve()
  await Promise.all([one, two])
})

test('cancelling a queued request removes it without upstream access and releases its Host session lock', async t => {
  const f = setup(t), active = f.job('active'), after = f.job('after'), replacement = f.job('replacement')
  f.job('cancelled')
  const controller = new AbortController(), one = f.start('active')
  await active.started.promise
  const cancelled = f.start('cancelled', { signal: controller.signal }), two = f.start('after')
  controller.abort()
  assert.equal(failure(await cancelled), 'ABORTED')
  const three = f.start('replacement', { sessionId: 'host-cancelled' })
  assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active'])
  active.finish.resolve()
  await after.started.promise
  after.finish.resolve()
  await replacement.started.promise
  replacement.finish.resolve()
  await Promise.all([one, two, three])
  assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active', 'after', 'replacement'])
})

test('an already cancelled call never acquires the account or starts an upstream request', async t => {
  const f = setup(t), controller = new AbortController()
  f.job('cancelled')
  controller.abort()
  assert.equal(failure(await f.start('cancelled', { signal: controller.signal })), 'ABORTED')
  assert.deepEqual(f.created, [])
  const next = f.job('next'); next.finish.resolve()
  assert.equal(failure(await f.start('next')), undefined)
})

test('different local accounts generate concurrently without sharing a queue', async t => {
  const f = setup(t), one = f.job('one'), two = f.job('two')
  const first = f.start('one')
  await one.started.promise
  f.select(f.second)
  const second = f.start('two')
  await two.started.promise
  assert.deepEqual(f.events.map(event => event.kind), ['start', 'start'])
  assert.deepEqual(f.events.map(event => event.account), [f.first.id, f.second.id])
  one.finish.resolve(); two.finish.resolve()
  await Promise.all([first, second])
})

test('session refreshes for the same account cannot bypass its generation lease', async t => {
  const f = setup(t), one = f.job('one'), two = f.job('two')
  const first = f.start('one')
  await one.started.promise
  f.select({ ...f.first, session: { ...f.first.session, cookie: 'sessionid=offline-rotated', capturedAt: '2026-12-05' } })
  const second = f.start('two')
  assert.equal(f.created.length, 1, 'a queued request must not create or replace its client before admission')
  one.finish.resolve()
  await two.started.promise
  assert.equal(f.created.length, 2)
  assert.equal(f.created[1].session.cookie, 'sessionid=offline-rotated')
  two.finish.resolve()
  await Promise.all([first, second])
})

test('cancelling an active generation still holds the next account request until cleanup finishes', async t => {
  const f = setup(t), first = f.job('first', { holdCleanup: true, cancellable: true }), next = f.job('next')
  const controller = new AbortController(), one = f.start('first', { signal: controller.signal })
  await first.started.promise
  const two = f.start('next')
  controller.abort()
  await first.cleaning.promise
  assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['first'])
  first.cleanup.resolve()
  await next.started.promise
  next.finish.resolve()
  assert.equal(failure(await one), 'ABORTED')
  assert.equal(failure(await two), undefined)
})

test('a failed account lease settles before existing failover and never blocks later work on either account', async t => {
  const f = setup(t), main = f.job('main', { holdCleanup: true, error: new DoubaoError('offline quota', 'QUOTA_EXHAUSTED', 429) }), queued = f.job('queued')
  f.switch(() => {
    assert.ok(f.events.some(event => event.name === 'main' && event.kind === 'clean' && event.account === f.first.id))
    return f.second
  })
  const one = f.start('main')
  await main.started.promise
  const two = f.start('queued')
  main.finish.resolve()
  await main.cleaning.promise
  assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['main'])
  main.cleanup.resolve()
  await queued.started.promise
  queued.finish.resolve()
  assert.equal(failure(await one), undefined)
  assert.equal(failure(await two), undefined)
  assert.deepEqual(f.events.filter(event => event.name === 'main' && event.kind === 'start').map(event => event.account), [f.first.id, f.second.id])
  f.select(f.second)
  const next = f.job('after-failover'); next.finish.resolve()
  assert.equal(failure(await f.start('after-failover')), undefined)
})

test('per-account queue capacity is bounded and cancelled waiters do not retain their slots', async t => {
  const f = setup(t), active = f.job('active'), one = f.start('active')
  await active.started.promise
  const controllers = Array.from({ length: ACCOUNT_GENERATION_QUEUE_LIMIT }, () => new AbortController())
  const pending = controllers.map((controller, index) => { f.job(`waiting-${index}`); return f.start(`waiting-${index}`, { signal: controller.signal }) })
  f.job('overflow')
  const overflow = await f.start('overflow'), terminal = overflow.at(-1)
  assert.equal(failure(overflow), 'ACCOUNT_QUEUE_FULL')
  assert.ok(terminal?.type === 'finish')
  assert.ok(!terminal.reason.failure?.message.includes(f.first.id))
  for (const controller of controllers) controller.abort()
  for (const chunks of await Promise.all(pending)) assert.equal(failure(chunks), 'ABORTED')
  assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active'])
  const after = f.job('after'), two = f.start('after', { sessionId: 'host-overflow' })
  active.finish.resolve()
  await after.started.promise
  after.finish.resolve()
  await Promise.all([one, two])
})

test('429 drops queued generations even when active cleanup outlasts cooldown, while another account remains available', async t => {
  vi.useFakeTimers()
  try {
    const f = setup(t), active = f.job('active', { holdCleanup: true, error: new DoubaoError('offline refusal', 'RATE_LIMITED', 429) })
    const one = f.start('active')
    await active.started.promise
    f.job('waiting'); f.job('also-waiting'); f.job('during-cooldown')
    const waiting = f.start('waiting'), alsoWaiting = f.start('also-waiting', {}, f.anotherAdapter())
    getAccountScheduler(f.first.id).backoff()
    active.finish.resolve()
    await active.cleaning.promise
    assert.equal(failure(await waiting), 'REQUEST_COOLDOWN')
    assert.equal(failure(await alsoWaiting), 'REQUEST_COOLDOWN')
    assert.equal(failure(await f.start('during-cooldown')), 'REQUEST_COOLDOWN')
    assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active'])
    assert.equal(f.created.length, 1, 'blocked generations must never create an upstream client')

    f.select(f.second)
    const other = f.job('other-account'); other.finish.resolve()
    assert.equal(failure(await f.start('other-account')), undefined)
    f.select(f.first)
    await vi.advanceTimersByTimeAsync(10001)
    assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active', 'other-account'])
    assert.ok(!f.events.some(event => event.name === 'active' && event.kind === 'clean'))

    const manual = f.job('manual-after-expiry')
    const next = f.start('manual-after-expiry', { sessionId: 'host-waiting' })
    assert.ok(!f.events.some(event => event.name === 'manual-after-expiry'), 'an active cleanup still holds its generation lease')
    active.cleanup.resolve()
    await manual.started.promise
    manual.finish.resolve()
    assert.equal(failure(await one), 'RATE_LIMITED')
    assert.equal(failure(await next), undefined)
    assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active', 'other-account', 'manual-after-expiry'])
  } finally { vi.useRealTimers() }
})

test('verification pause drops queued generations and requires explicit recovery before accepting a new generation', async t => {
  vi.useFakeTimers()
  try {
    const f = setup(t), active = f.job('active', { holdCleanup: true })
    const one = f.start('active')
    await active.started.promise
    f.job('waiting'); f.job('also-waiting'); f.job('still-paused')
    const waiting = f.start('waiting'), alsoWaiting = f.start('also-waiting', {}, f.anotherAdapter())
    getAccountScheduler(f.first.id).pause(new DoubaoError('offline verification pause', 'RISK_CHALLENGE', 429, undefined, true))
    assert.equal(failure(await waiting), 'RISK_CHALLENGE')
    assert.equal(failure(await alsoWaiting), 'RISK_CHALLENGE')
    active.finish.resolve()
    await active.cleaning.promise
    await vi.advanceTimersByTimeAsync(300000)
    assert.equal(failure(await f.start('still-paused')), 'RISK_CHALLENGE')
    active.cleanup.resolve()
    assert.equal(failure(await one), undefined)
    assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active'])

    resumeAccountScheduler(f.first.id)
    const manual = f.job('manual-after-recovery'); manual.finish.resolve()
    assert.equal(failure(await f.start('manual-after-recovery', { sessionId: 'host-waiting' })), undefined)
    assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active', 'manual-after-recovery'])
  } finally { vi.useRealTimers() }
})

test('account validation after admission rejects a stale session snapshot without creating its client', async t => {
  const f = setup(t), active = f.job('active', { holdCleanup: true }), fresh = f.job('fresh')
  f.job('stale')
  const one = f.start('active')
  await active.started.promise
  const stale = f.start('stale')
  f.select({ ...f.first, session: { ...f.first.session, cookie: 'sessionid=offline-validated-renewal', capturedAt: '2026-12-04T01:00:00Z' } })
  const next = f.start('fresh')
  active.finish.resolve()
  await active.cleaning.promise
  assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active'])
  active.cleanup.resolve()
  assert.equal(failure(await stale), 'ACCOUNT_CHANGED')
  await fresh.started.promise
  assert.equal(f.created.length, 2)
  assert.equal(f.created.at(-1)?.session.cookie, 'sessionid=offline-validated-renewal')
  fresh.finish.resolve()
  assert.equal(failure(await one), undefined)
  assert.equal(failure(await next), undefined)
  assert.deepEqual(f.events.filter(event => event.kind === 'start').map(event => event.name), ['active', 'fresh'])
})

test('explicit recovery with unchanged session data replaces the adapter client from the old scheduler epoch', async t => {
  const f = setup(t), before = f.job('before'), after = f.job('after')
  before.finish.resolve()
  assert.equal(failure(await f.start('before')), undefined)
  assert.equal(f.created.length, 1)
  resumeAccountScheduler(f.first.id)
  after.finish.resolve()
  assert.equal(failure(await f.start('after')), undefined)
  assert.equal(f.created.length, 2, 'recovery must invalidate the cached client even when the saved session is identical')
  assert.deepEqual(f.created[0].session, f.created[1].session)
})
