import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { AuthError, BrowserLoginManager, DOUBAO_ACCOUNT_URL, browserCandidates, parseCookieHeader, sanitizeIdentityQuery, verifySession, type LoginBrowser } from '../src/auth.js'
import { DockStore } from '../src/store.js'
import type { DoubaoSessionSecret, SessionIdentity } from '../src/types.js'

const secret: DoubaoSessionSecret = {
  cookie: 'sessionid=fixture-session; sessionid_ss=fixture-session; sid_tt=fixture-sid; uid_tt=fixture-uid',
  userAgent: 'Fixture Browser/1.0', referer: 'https://www.doubao.com/chat/',
  query: { aid: '497858', device_platform: 'web', device_id: 'fixture-device' }, capturedAt: '2026-11-28T00:00:00.000Z',
}
const validFetch: typeof fetch = async () => new Response(JSON.stringify({ data: { name: '测试账号', user_id: 'fixture-user', error_code: 0 } }))
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'doubao-auth-'))
  return { directory: join(root, 'unused-at-construction'), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
async function until(predicate: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout
  while (!predicate()) { if (Date.now() > deadline) throw new Error('condition timed out'); await delay(5) }
}
function fakeBrowser(snapshot: LoginBrowser['snapshot'] = async () => secret) {
  let closed = 0
  return { browser: { snapshot, close: async () => { closed++ } } satisfies LoginBrowser, closed: () => closed }
}

test('Cookie parser accepts full header values and does not invent a session', () => {
  assert.equal(parseCookieHeader(' Cookie: sessionid=fixture; uid_tt=user; '), 'sessionid=fixture; uid_tt=user')
  for (const value of ['', 'uid_tt=user', 'sessionid=fixture\r\nx-header=leak', 'curl https://www.doubao.com', 'sessionid=', 'sessionid=has space', 'sessionid=' + 'x'.repeat(65536)]) assert.throws(() => parseCookieHeader(value), AuthError)
})

test('request identity keeps only stable, bounded query fields', () => {
  const query = sanitizeIdentityQuery(new URLSearchParams('aid=497858&device_id=own-device&msToken=secret&a_bogus=signature&_signature=signature&token=secret&web_tab_id=ephemeral&other=stable'))
  assert.deepEqual(query, { aid: '497858', device_id: 'own-device', other: 'stable' })
  assert.deepEqual(sanitizeIdentityQuery({ aid: 'ok\r\nwrong', device_id: 'x'.repeat(1025) }), {})
})

test('browser candidates use standard app executables and explicit overrides only', () => {
  const mac = browserCandidates('darwin', {}, '/fixture/home')
  assert.ok(mac.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
  assert.ok(mac.includes('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'))
  assert.ok(mac.every(path => !path.includes('Doubao.app') && !path.includes('Default') && !path.includes('Cookies')))
  const win = browserCandidates('win32', { LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local', DOUBAO_BROWSER_PATH: 'D:\\Browser\\chrome.exe' })
  assert.equal(win[0], 'D:\\Browser\\chrome.exe')
  assert.ok(win.some(path => path.endsWith('Microsoft\\Edge\\Application\\msedge.exe')))
  assert.ok(!browserCandidates('darwin', { DOUBAO_BROWSER_PATH: 'chrome --unsafe' }, '/fixture').includes('chrome --unsafe'))
})

test('session verification uses the fixed account URL, own UA and Cookie without redirects', async () => {
  let calls = 0
  const identity = await verifySession(secret, { fetch: async (url, init) => {
    calls++
    assert.equal(url, DOUBAO_ACCOUNT_URL)
    assert.equal(init?.redirect, 'error')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('cookie'), secret.cookie)
    assert.equal(headers.get('user-agent'), secret.userAgent)
    return validFetch(url, init)
  } })
  assert.equal(calls, 1)
  assert.deepEqual(identity, { nickname: '测试账号', userId: 'fixture-user' })
  assert.ok(!JSON.stringify(identity).includes('sessionid'))
})

test('session verification preserves string IDs and normalizes nonnegative safe integer IDs', async () => {
  for (const field of ['user_id_str', 'user_id', 'uid']) {
    for (const id of ['12345678901234567890', '000123', 'user-'.repeat(30), 0, 123, Number.MAX_SAFE_INTEGER]) {
      const identity = await verifySession(secret, { fetch: async () => Response.json({ data: { name: '测试账号', [field]: id } }) })
      assert.deepEqual(identity, { nickname: '测试账号', userId: String(id) })
    }
  }
})

test('session verification excludes negative, fractional and unsafe numeric IDs', async () => {
  for (const field of ['user_id_str', 'user_id', 'uid']) {
    for (const id of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const identity = await verifySession(secret, { fetch: async () => Response.json({ data: { name: '测试账号', [field]: id } }) })
      assert.deepEqual(identity, { nickname: '测试账号' })
    }
  }
})

test('distinct unsafe IDs in raw login JSON never overwrite an existing account session', async () => {
  const f = fixture()
  try {
    const store = new DockStore(f.directory)
    const existing = store.saveSession(secret, { userId: '9007199254740992' }, '已有账号', 'browser')
    const saved = []
    for (const id of ['9007199254740992', '9007199254740993']) {
      const incoming = { ...secret, cookie: `sessionid=unsafe-numeric-${id}` }
      const identity = await verifySession(incoming, { fetch: async () => new Response(`{"data":{"name":"测试账号","user_id":${id}}}`) })
      saved.push(store.saveSession(incoming, identity, '新登录账号', 'browser'))
    }
    assert.equal(store.account(existing.id)?.session.cookie, secret.cookie)
    assert.deepEqual(saved.map(account => account.updated), [false, false])
    assert.equal(new Set([existing.id, ...saved.map(account => account.id)]).size, 3)
    assert.equal(store.snapshot().accounts.length, 3)
  } finally { f.cleanup() }
})

test('HTTP-success invalid sessions and upstream credential errors are never accepted', async () => {
  for (const response of [new Response('{}'), new Response(JSON.stringify({ data: { error_code: 1001 } })), new Response(JSON.stringify({ data: { name: 'stale', error_code: 1001 } })), new Response('', { status: 401 }), new Response('', { status: 403 })]) {
    await assert.rejects(verifySession(secret, { fetch: async () => response }), (error: unknown) => error instanceof AuthError && error.code === 'SESSION_EXPIRED' && !error.message.includes('fixture-session'))
  }
})

test('network errors and invalid JSON are sanitized instead of exposing request secrets', async () => {
  await assert.rejects(verifySession(secret, { fetch: async () => { throw new Error(secret.cookie) } }), (error: unknown) => error instanceof AuthError && error.code === 'NETWORK' && !error.message.includes('sessionid'))
  await assert.rejects(verifySession(secret, { fetch: async () => new Response('<html>not-json</html>') }), (error: unknown) => error instanceof AuthError && error.code === 'INVALID_RESPONSE')
})

test('manager construction neither opens browsers nor creates a profile', () => {
  const f = fixture(); let launches = 0
  try {
    const manager = new BrowserLoginManager({ directory: f.directory, onSession() {}, launch: async () => { launches++; return fakeBrowser().browser } })
    assert.equal(manager.status().state, 'idle')
    assert.equal(launches, 0)
    assert.equal(existsSync(f.directory), false)
  } finally { f.cleanup() }
})

test('explicit start verifies one session, stores it once and publishes no credential', async () => {
  const f = fixture(); let launches = 0, saved = 0
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, launch: async () => { launches++; return browser.browser }, onSession(value, identity) {
    saved++; assert.equal(value.cookie, secret.cookie); assert.equal(identity.nickname, '测试账号')
  } })
  try {
    assert.equal(manager.start().state, 'starting')
    manager.start()
    await until(() => manager.status().state === 'success')
    assert.equal(launches, 1); assert.equal(saved, 1)
    assert.equal(manager.status().accountName, '测试账号')
    assert.ok(!JSON.stringify(manager.status()).includes('fixture-session'))
    assert.ok(!JSON.stringify(manager.status()).includes('device_id'))
    await until(() => browser.closed() > 0)
  } finally { await manager.cancel(); f.cleanup() }
})

test('cancel aborts an unfinished login without accepting its delayed browser session', async () => {
  const f = fixture(); let saved = 0
  let resolveLaunch!: (browser: LoginBrowser) => void
  const pending = new Promise<LoginBrowser>(resolve => { resolveLaunch = resolve })
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, launch: async () => pending, onSession() { saved++ } })
  try {
    manager.start()
    assert.equal((await manager.cancel()).state, 'cancelled')
    resolveLaunch(browser.browser)
    await until(() => browser.closed() > 0)
    assert.equal(saved, 0)
    assert.equal(manager.status().state, 'cancelled')
  } finally { await manager.cancel(); f.cleanup() }
})

test('a rejected Cookie remains waiting for a completed login and is not stored', async () => {
  const f = fixture(); let saved = 0, verifications = 0
  const browser = fakeBrowser()
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => browser.browser, fetch: async () => { verifications++; return new Response('{}') }, onSession() { saved++ } })
  try {
    manager.start()
    await until(() => verifications > 0)
    await delay(30)
    assert.equal(manager.status().state, 'waiting')
    assert.equal(saved, 0)
    assert.equal(verifications, 1, 'unchanged rejected Cookie must not hammer account endpoint')
  } finally { await manager.cancel(); f.cleanup() }
})

test('manual Cookie import validates identity and stores only after online verification', async () => {
  const f = fixture(); const sessions: DoubaoSessionSecret[] = []; const identities: SessionIdentity[] = []
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, onSession(value, account) { sessions.push(value); identities.push(account) } })
  try {
    await assert.rejects(manager.importCookie(secret.cookie, { userAgent: '' }), (error: unknown) => error instanceof AuthError && error.code === 'INVALID_IDENTITY')
    assert.equal(sessions.length, 0)
    await assert.rejects(manager.importCookie(secret.cookie, { userAgent: secret.userAgent, query: { aid: '497858' } }), (error: unknown) => error instanceof AuthError && error.code === 'IDENTITY_REQUIRED')
    assert.equal(sessions.length, 0)
    const status = await manager.importCookie(secret.cookie, { userAgent: secret.userAgent, query: { aid: '497858', device_id: 'own-device', msToken: 'must-not-persist' } })
    assert.equal(status.state, 'success')
    assert.equal(sessions[0]?.cookie, secret.cookie)
    assert.deepEqual(sessions[0]?.query, { aid: '497858', device_id: 'own-device' })
    assert.equal(identities[0]?.nickname, '测试账号')
    assert.ok(!JSON.stringify(status).includes('fixture-session'))
  } finally { await manager.cancel(); f.cleanup() }
})

test('login timeout reports an error and closes its dedicated browser', async () => {
  const f = fixture()
  const browser = fakeBrowser(async () => undefined)
  const manager = new BrowserLoginManager({ directory: f.directory, timeoutMs: 1000, pollIntervalMs: 10, launch: async () => browser.browser, onSession() { assert.fail('no session should be stored') } })
  try {
    manager.start()
    await until(() => manager.status().state === 'error', 2000)
    assert.match(manager.status().message, /超时/)
    await until(() => browser.closed() > 0)
  } finally { await manager.cancel(); f.cleanup() }
})


test('waiting for browser request identity keeps the window open and reports an actionable hint', async () => {
  const f = fixture(); let saved = 0
  const browser = fakeBrowser(async () => undefined)
  const hint = '请在工作模式发送一条自选消息以完成身份采集。'
  const manager = new BrowserLoginManager({ directory: f.directory, pollIntervalMs: 10, launch: async () => ({ ...browser.browser, progress: () => hint }), onSession() { saved++ } })
  try {
    manager.start()
    await until(() => manager.status().message === hint)
    assert.equal(manager.status().state, 'waiting')
    assert.equal(saved, 0); assert.equal(browser.closed(), 0)
  } finally { await manager.cancel(); f.cleanup() }
})

test('manual sessions cannot set a foreign referer and must contain a complete observed identity', async () => {
  const f = fixture(); let saved = 0
  const manager = new BrowserLoginManager({ directory: f.directory, fetch: validFetch, onSession() { saved++ } })
  try {
    await assert.rejects(manager.importCookie(secret.cookie, { userAgent: secret.userAgent, referer: 'https://example.com/', query: secret.query }), (error: unknown) => error instanceof AuthError && error.code === 'INVALID_IDENTITY')
    await assert.rejects(manager.importCookie(secret.cookie, { userAgent: secret.userAgent, query: { device_id: 'own' } }), (error: unknown) => error instanceof AuthError && error.code === 'IDENTITY_REQUIRED')
    assert.equal(saved, 0)
  } finally { await manager.cancel(); f.cleanup() }
})
