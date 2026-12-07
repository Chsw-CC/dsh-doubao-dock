import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { setTimeout as delay } from 'node:timers/promises'
import { test, vi } from 'vitest'
import { AuthError, BrowserLoginManager, DOUBAO_ACCOUNT_URL, loginIdentityPageProgram, verifySession, verifySessionInBrowser, type LoginBrowser, type LoginBrowserLaunchOptions } from '../src/auth.js'

const secret = { cookie: 'sessionid=private-import-cookie; msToken=private-page-token', userAgent: 'Fixture Browser', query: { aid: '497858', device_id: 'private-device' }, capturedAt: '2026-12-07' }
const identity = { userId: 'fixture-user', nickname: '页面账号' }
const pageResult = { code: 0, data: { error_code: 0, name: identity.nickname, user_id_str: identity.userId, avatar_url: 'https://example.invalid/avatar.png' } }
function fakeBrowser(verify: (signal: AbortSignal) => Promise<typeof identity> = async () => identity) {
  let closed = 0
  return { browser: { snapshot: async () => secret, verifySession: verify, close: async () => { closed++ } } satisfies LoginBrowser, closed: () => closed }
}
async function until(predicate: () => boolean) {
  const deadline = performance.now() + 1000
  while (!predicate()) { if (performance.now() > deadline) throw new Error('offline login timed out'); await delay(5) }
}
function runProgram(fetcher: typeof fetch, origin = 'https://www.doubao.com') {
  return runInNewContext(loginIdentityPageProgram(), { location: { origin }, fetch: fetcher, AbortController, TextDecoder, setTimeout, clearTimeout }) as Promise<Record<string, unknown>>
}

test('identity page program uses the owned official renderer and returns only bounded identity fields', async () => {
  let calls = 0
  const result = await runProgram(async (url, init) => {
    calls++
    assert.equal(url, DOUBAO_ACCOUNT_URL)
    assert.equal(init?.credentials, 'include')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.headers, undefined, 'the page supplies its own cookies and runtime identity')
    assert.ok(init?.signal)
    return Response.json({ ...pageResult, cookie: secret.cookie, data: { ...pageResult.data, private: 'private-response-body' } })
  })
  assert.equal(calls, 1)
  assert.equal(result.httpStatus, 200)
  assert.equal(result.userId, identity.userId)
  assert.equal(result.nickname, identity.nickname)
  assert.doesNotMatch(JSON.stringify(result) + loginIdentityPageProgram(), /private-import-cookie|private-response-body|private-device|msToken/)
})

test('identity page program refuses a lookalike origin before any account request', async () => {
  const result = await runProgram(async () => { assert.fail('a foreign page must never fetch account information') }, 'https://www.doubao.com.attacker.invalid')
  assert.equal(result.wrongOrigin, true)
})

test('identity page program decodes fragmented UTF-8 and bounds response bytes before parsing', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(pageResult))
  const decoded = await runProgram(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
    controller.close()
  } })))
  assert.equal(decoded.nickname, identity.nickname)
  let cancelled = false
  const oversized = await runProgram(async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(1_048_577)) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })))
  assert.equal(oversized.invalid, true)
  assert.equal(cancelled, true)
  assert.doesNotMatch(JSON.stringify(oversized), /nickname|userId/)
})

test('untrusted page failures never return private response text or thrown network messages', async () => {
  const invalid = await runProgram(async () => new Response('private upstream html and cookie=' + secret.cookie))
  const network = await runProgram(async () => { throw new Error(secret.cookie) })
  assert.equal(invalid.invalid, true)
  assert.equal(network.networkError, true)
  assert.doesNotMatch(JSON.stringify(invalid) + JSON.stringify(network), /private|sessionid/)
})

test('the page enforces its full network deadline and returns a retryable timeout result', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let aborted = false
    const pending = runProgram(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => { aborted = true; reject(new Error(secret.cookie)) }, { once: true })
    }))
    await vi.advanceTimersByTimeAsync(5000)
    assert.equal(aborted, false)
    await vi.advanceTimersByTimeAsync(5000)
    const result = await pending
    assert.equal(aborted, true)
    assert.equal(result.timedOut, true)
    assert.doesNotMatch(JSON.stringify(result), /private|sessionid/)
  } finally { vi.useRealTimers() }
})

test('browser login verifies through its owned page and never uses the Node global fetch', async () => {
  const fetcher = vi.fn(async () => { throw new Error('unexpected unsigned request') })
  vi.stubGlobal('fetch', fetcher)
  let checked = 0, saved = 0
  const f = fakeBrowser(async () => { checked++; return identity })
  const manager = new BrowserLoginManager({ directory: '/offline-only', pollIntervalMs: 10, launch: async () => f.browser,
    onSession(value, account) { assert.equal(value.cookie, secret.cookie); assert.equal(account.userId, identity.userId); saved++ },
  })
  try {
    manager.start()
    await until(() => manager.status().state === 'success')
    assert.equal(checked, 1)
    assert.equal(saved, 1)
    assert.equal(fetcher.mock.calls.length, 0)
    await until(() => f.closed() === 1)
  } finally { await manager.cancel(); vi.unstubAllGlobals() }
})

test('a browser without page verification fails locally without an unsigned fallback', async () => {
  let saved = 0, closed = 0
  const manager = new BrowserLoginManager({ directory: '/offline-only', pollIntervalMs: 10,
    launch: async () => ({ snapshot: async () => secret, close: async () => { closed++ } }), onSession() { saved++ },
  })
  manager.start()
  await until(() => manager.status().state === 'error')
  assert.equal(saved, 0)
  assert.match(manager.status().message, /页面核验/)
  await until(() => closed === 1)
  await assert.rejects(verifySession(secret), { code: 'BROWSER_VERIFICATION_REQUIRED', status: 409 })
})

test('import verification restores only the supplied session in an owned headless page and always closes it', async () => {
  let launched: LoginBrowserLaunchOptions | undefined
  const f = fakeBrowser()
  const result = await verifySessionInBrowser(secret, { directory: '/offline-import', launch: async options => { launched = options; return f.browser } })
  assert.equal(result.userId, identity.userId)
  assert.equal(launched?.directory, '/offline-import')
  assert.equal(launched?.headless, true)
  assert.equal(launched?.initialSession?.cookie, secret.cookie)
  assert.ok(launched?.signal)
  assert.equal(f.closed(), 1)
})

test('manual Cookie import uses the owned page verifier and saves that account identity', async () => {
  const f = fakeBrowser()
  let saved = 0
  const manager = new BrowserLoginManager({ directory: '/offline-import', launch: async options => {
    assert.equal(options.initialSession?.cookie, secret.cookie)
    assert.equal(options.headless, true)
    return f.browser
  }, onSession(value, account) { assert.equal(value.cookie, secret.cookie); assert.equal(account.userId, identity.userId); saved++ } })
  const status = await manager.importCookie(secret.cookie, { userAgent: secret.userAgent, query: secret.query })
  assert.equal(status.state, 'success')
  assert.equal(saved, 1)
  assert.equal(f.closed(), 1)
})

test('a cancelled late page identity cannot save a login and closes its browser', async () => {
  let release!: (value: typeof identity) => void
  const result = new Promise<typeof identity>(resolve => { release = resolve })
  let checked = 0, saved = 0
  const f = fakeBrowser(async () => { checked++; return result })
  const manager = new BrowserLoginManager({ directory: '/offline-only', pollIntervalMs: 10, launch: async () => f.browser, onSession() { saved++ } })
  manager.start()
  await until(() => checked === 1)
  await manager.cancel()
  release(identity)
  await delay(10)
  assert.equal(manager.status().state, 'cancelled')
  assert.equal(saved, 0)
  assert.ok(f.closed() >= 1)
})

test('a session changed during page verification is never saved under the previous Cookie', async () => {
  let snapshots = 0, checks = 0, saved = 0
  const changed = { ...secret, cookie: 'sessionid=changed-page-session' }
  const manager = new BrowserLoginManager({ directory: '/offline-only', pollIntervalMs: 10,
    launch: async () => ({
      snapshot: async () => ++snapshots === 1 ? secret : changed,
      verifySession: async () => { checks++; return identity }, close: async () => {},
    }),
    onSession(value) { assert.equal(value.cookie, changed.cookie); saved++ },
  })
  try {
    manager.start()
    await until(() => manager.status().state === 'success')
    assert.equal(checks, 2)
    assert.equal(saved, 1)
  } finally { await manager.cancel() }
})

test.each(['risk', 'transport'] as const)('an imported session with %s failure closes only its owned page and preserves a sanitized error', async outcome => {
  const f = fakeBrowser(async () => { throw outcome === 'risk' ? new AuthError('固定安全校验错误', 'RISK_CONTROL', 429) : new Error(secret.cookie) })
  await assert.rejects(verifySessionInBrowser(secret, { directory: '/offline-import', launch: async () => f.browser }), error => {
    assert.ok(error instanceof AuthError)
    assert.equal(error.code, outcome === 'risk' ? 'RISK_CONTROL' : 'BROWSER_PROTOCOL')
    assert.doesNotMatch(error.message, /private-import|sessionid/)
    return true
  })
  assert.equal(f.closed(), 1)
})

test('import cancellation stops waiting for an uncooperative verifier and closes its page', async () => {
  const controller = new AbortController()
  let checked = false
  const f = fakeBrowser(async () => { checked = true; return new Promise(() => {}) })
  const pending = verifySessionInBrowser(secret, { directory: '/offline-import', signal: controller.signal, launch: async () => f.browser })
  await until(() => checked)
  controller.abort()
  await assert.rejects(pending, { code: 'ABORTED', status: 504 })
  assert.equal(f.closed(), 1)
})

test('import cancelled during startup closes a browser that arrives after cancellation', async () => {
  const controller = new AbortController()
  let release!: (value: LoginBrowser) => void
  const launching = new Promise<LoginBrowser>(resolve => { release = resolve })
  const f = fakeBrowser()
  const pending = verifySessionInBrowser(secret, { directory: '/offline-import', signal: controller.signal, launch: async () => launching })
  controller.abort()
  await assert.rejects(pending, { code: 'ABORTED' })
  release(f.browser)
  await until(() => f.closed() === 1)
})
