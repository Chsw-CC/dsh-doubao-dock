import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test, type TestContext } from 'vitest'
import { BrowserLoginManager, type LoginBrowser, type LoginStatus } from '../src/auth.js'
import type { DoubaoClient } from '../src/doubao/client.js'
import { handleHttp } from '../src/http.js'
import { DockService, ROUTE_PREFIX } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { DoubaoSessionSecret } from '../src/types.js'

const secret: DoubaoSessionSecret = {
  cookie: 'sessionid=qr-private-fixture; optional=', userAgent: 'QR Fixture Browser/1.0',
  query: { aid: '497858', device_id: 'qr-own-device' }, capturedAt: new Date().toISOString(),
}
const model = { id: 'qr-model', name: '扫码测试模型', modelItemKey: '5', mode: 'work' as const,
  source: 'remote' as const, enabled: true, contextWindow: 128000, maxTokens: 4096,
  images: false, reasoning: false, tools: true, thinking: 'auto' as const }

async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 1000
  while (!await predicate()) {
    if (performance.now() > deadline) throw new Error('login flow timed out')
    await delay(5)
  }
}

async function fixture(t: TestContext, launch: () => Promise<LoginBrowser>, nickname = '扫码测试账号') {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-qr-flow-'))
  const store = new DockStore(directory)
  const service = new DockService({ store, checkinStatusBrowser: async () => ({ status: 'pending' }),
    createLogin: options => new BrowserLoginManager({ ...options, pollIntervalMs: 10, launch,
      fetch: async (_url, init) => {
        assert.ok(new Headers(init?.headers).get('cookie')?.startsWith('sessionid=qr-private-'))
        return Response.json({ data: { name: nickname, user_id_str: 'qr-stable-user' } })
      },
    }),
    createClient: () => ({ listModels: async () => [model] }) as unknown as DoubaoClient,
  })
  const server = createServer((req, res) => { void handleHttp(service, req, res) })
  t.onTestFinished(async () => {
    await service.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}${ROUTE_PREFIX}`
  const request = async (path: string, body?: Record<string, unknown>) => {
    const response = await fetch(url + path, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: response.status, data: await response.json() as { login?: LoginStatus; code?: string } }
  }
  return { store, service, request, directory }
}

test('QR login HTTP flow waits for identity, saves once, publishes models and renews the same account', async t => {
  let ready = false, launches = 0, closed = 0, cookie = secret.cookie
  const f = await fixture(t, async () => {
    launches++
    return { snapshot: async () => ready ? { ...secret, cookie } : undefined,
      progress: () => '等待在登录窗口完成工作请求身份采集', close: async () => { closed++ } }
  })
  assert.equal((await f.request('/login/start', { label: '扫码账号' })).status, 200)
  await until(() => f.service.login.status().state === 'waiting')
  const duplicate = await f.request('/login/start', { label: '不得覆盖账号名' })
  assert.equal(duplicate.status, 409); assert.equal(duplicate.data.code, 'LOGIN_BUSY')
  assert.equal(f.store.snapshot().accounts.length, 0); assert.equal(launches, 1)
  ready = true
  await until(async () => (await f.request('/login/status')).data.login?.state === 'success')
  await until(() => closed === 1 && f.service.getModels().length === 2)
  assert.ok(f.service.getModels().some(row => row.id === 'image-gen'))
  const first = f.store.account(); assert.ok(first)
  assert.equal(first.label, '扫码账号'); assert.equal(first.source, 'browser')
  assert.equal(f.store.snapshot().accounts.length, 1)
  const state = await f.request('/state')
  assert.doesNotMatch(JSON.stringify(state.data), /qr-private-|qr-own-device|QR Fixture Browser/)

  cookie = 'sessionid=qr-private-renewed'
  assert.equal((await f.request('/login/start', { label: '续登账号' })).status, 200)
  await until(() => f.service.login.status().state === 'success')
  await until(() => closed === 2)
  assert.equal(f.store.snapshot().accounts.length, 1)
  assert.equal(f.store.account()?.id, first.id)
  assert.equal(new DockStore(f.directory).account(first.id)?.session.cookie, cookie)
})

test('QR cancellation through HTTP rejects a delayed old session and permits an immediate fresh attempt', async t => {
  let launches = 0, entered = false
  let release!: (value: typeof secret) => void
  const pending = new Promise<typeof secret>(resolve => { release = resolve })
  const f = await fixture(t, async () => {
    const attempt = ++launches
    return { snapshot: async () => { if (attempt === 1) { entered = true; return pending }; return secret }, close: async () => {} }
  })
  await f.request('/login/start', {})
  await until(() => entered)
  assert.equal((await f.request('/login/cancel', {})).data.login?.state, 'cancelled')
  await f.request('/login/start', { label: '重新扫码账号' })
  release(secret)
  await until(() => f.service.login.status().state === 'success')
  await delay(25)
  assert.equal(launches, 2); assert.equal(f.store.snapshot().accounts.length, 1)
  assert.equal(f.store.account()?.label, '重新扫码账号')
  assert.equal(f.store.snapshot().activities.filter(activity => activity.action === 'account.login').length, 1)
})

test.for([
  ['empty optional value', { region: '' }],
  ['blank optional value', { region: '   ' }],
  ['control character', { region: 'cn\u0001' }],
  ['oversized optional key', { ['q'.repeat(81)]: 'optional' }],
  ['many optional fields', Object.fromEntries(Array.from({ length: 90 }, (_, index) => [`optional_${index}`, 'value']))],
] as const)('the first QR login saves successfully with %s in observed request parameters', async ([, query], t) => {
  let launches = 0
  const f = await fixture(t, async () => {
    launches++
    return { snapshot: async () => ({ ...secret, query: { ...query, ...secret.query } }), close: async () => {} }
  })
  await f.request('/login/start', {})
  await until(() => ['success', 'error'].includes(f.service.login.status().state))
  assert.equal(f.service.login.status().state, 'success')
  assert.equal(launches, 1); assert.equal(f.store.snapshot().accounts.length, 1)
  assert.ok(new DockStore(f.directory).account(), 'the first verified session must survive reloading the config')
})

test('an upstream nickname longer than the account label limit does not require a second QR login', async t => {
  const nickname = '长'.repeat(90)
  const f = await fixture(t, async () => ({ snapshot: async () => secret, close: async () => {} }), nickname)
  await f.request('/login/start', {})
  await until(() => ['success', 'error'].includes(f.service.login.status().state))
  assert.equal(f.service.login.status().state, 'success')
  assert.equal(f.store.account()?.label, nickname.slice(0, 80))
  assert.equal(f.store.account()?.identity?.nickname, nickname)
})
