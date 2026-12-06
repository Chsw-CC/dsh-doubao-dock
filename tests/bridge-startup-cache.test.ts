import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { beforeEach, test } from 'vitest'
import { BridgeStartupError, ensureBridge, forgetBridgeAttempts, type BridgeEnsureOptions } from '../src/doubao/bridge.js'

beforeEach(() => forgetBridgeAttempts())
const available = async () => false
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}

test('a vanished debugging endpoint invalidates a previous successful launch immediately', async () => {
  let launches = 0
  const options = { available, launch: async () => {
    if (++launches === 1) return true
    throw new BridgeStartupError('豆包重新打开后需要确认重启。')
  } }
  assert.equal(await ensureBridge(9331, options), true)
  await assert.rejects(ensureBridge(9331, options), { code: 'BRIDGE_RESTART_REQUIRED' })
  assert.equal(launches, 2)
})

test('concurrent startup callers share a single pending prompt and launch', async () => {
  const started = deferred<void>(), finish = deferred<boolean>()
  let launches = 0
  const options = { available, launch: async () => { launches++; started.resolve(); return finish.promise } }
  const first = ensureBridge(9332, options), second = ensureBridge(9332, options)
  await started.promise
  assert.equal(launches, 1)
  finish.resolve(true)
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.equal(launches, 1)
})

test('a cancelled waiter returns promptly while another caller keeps the startup dialog open', async () => {
  const started = deferred<void>(), finish = deferred<boolean>()
  let launches = 0
  const options = { available, launch: async () => { launches++; started.resolve(); return finish.promise } }
  const first = ensureBridge(9333, options)
  await started.promise
  const controller = new AbortController()
  const waiter = ensureBridge(9333, { ...options, signal: controller.signal }).then(() => 'completed', error => (error as Error).name)
  await delay(0)
  controller.abort()
  try {
    assert.equal(await Promise.race([waiter, delay(500).then(() => 'still waiting')]), 'AbortError')
    assert.equal(launches, 1)
  } finally {
    finish.resolve(true)
    await first
  }
})

test.each(['default', 'account changed'])('an active caller retries its own preflight after the dialog owner cancels (%s)', async reason => {
  const started = deferred<void>(), restarted = deferred<void>(), finish = deferred<boolean>()
  const controller = new AbortController()
  let launches = 0
  const options = { available, launch: async (_port: number, launchOptions?: BridgeEnsureOptions) => {
    if (++launches > 1) { restarted.resolve(); return finish.promise }
    started.resolve()
    const signal = launchOptions!.signal!
    return new Promise<boolean>((_resolve, reject) => {
      const abort = () => reject(signal.reason)
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
    })
  } }
  const first = ensureBridge(9334, { ...options, signal: controller.signal }).catch(error => error as Error)
  await started.promise
  let settled = false
  const second = ensureBridge(9334, options).then(value => { settled = true; return value })
  void second.catch(() => {})
  // Allow the second caller to join the pending first startup before cancelling it.
  await delay(0)
  controller.abort(reason === 'default' ? undefined : new Error(reason))
  try {
    const result = await first
    assert.ok(result instanceof Error)
    assert.equal(result.name, reason === 'default' ? 'AbortError' : 'Error')
    assert.equal(await Promise.race([restarted.promise.then(() => 'restarted'), delay(500).then(() => 'not restarted')]), 'restarted')
    assert.equal(settled, false, 'the active caller must finish its own preflight before returning')
    assert.equal(launches, 2)
  } finally {
    finish.resolve(true)
    await second
  }
})

test('a background startup miss cannot suppress an immediate interactive startup check', async () => {
  const modes: boolean[] = []
  const options = { available, launch: async (_port: number, launchOptions?: BridgeEnsureOptions) => {
    modes.push(launchOptions?.interactive !== false)
    if (launchOptions?.interactive !== false) throw new BridgeStartupError('需要询问用户是否重启。')
    return false
  } }
  assert.equal(await ensureBridge(9335, { ...options, interactive: false }), false)
  await assert.rejects(ensureBridge(9335, options), { code: 'BRIDGE_RESTART_REQUIRED' })
  assert.deepEqual(modes, [false, true])
})
