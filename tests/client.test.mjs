import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
function load(fetch = async () => ({ ok: true, json: async () => ({ ok: true }) })) {
  let exported
  const styles = new Map()
  const document = {
    getElementById: (id) => styles.get(id),
    createElement: () => ({ textContent: '', remove() { styles.delete(this.id) } }),
    head: { appendChild: (tag) => styles.set(tag.id, tag) },
  }
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(module) { assert.equal(module.id, 'dsh-doubao-dock'); exported = module.factory((id) => { assert.equal(id, 'react'); return { createElement: (type, props, ...children) => ({ type, props, children }) } }) } } },
    fetch, document, AbortController,
  })
  return { exported, styles }
}
const model = { id: 'doubao-work-example', modelItemKey: 'example', mode: 'work', source: 'manual', name: 'Example', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'auto' }

test('registers a native settings section and removes its own stylesheet on disposal', () => {
  const { exported, styles } = load()
  const registrations = []
  const disposers = []
  const slots = []
  exported.apply({
    effect: (callback) => { disposers.push(callback()) },
    slots: { inject: (slot, callback) => { slots.push(slot); disposers.push(callback()) }, register: (entry, component) => { registrations.push({ entry, component }); return () => registrations.splice(registrations.findIndex((r) => r.entry === entry), 1) } },
  })
  assert.deepEqual(Array.from(exported.inject), ['slots'])
  assert.equal(registrations[0].entry.id, 'dsh-doubao-dock')
  assert.equal(registrations[0].component, exported.__test.SettingsPage)
  assert.deepEqual(slots, ['settings.section', 'settings.section.icon'])
  assert.equal(styles.size, 1)
  disposers.reverse().forEach((dispose) => dispose?.())
  assert.equal(styles.size, 0)
  assert.equal(registrations.length, 0)
})

test('reads state and posts JSON without browser credential persistence', async () => {
  const calls = []
  const { exported } = load(async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => ({ ok: true, saved: true }) } })
  const api = exported.__test.request
  await api('/state')
  const result = await api('/accounts/import', { label: 'test', cookie: 'sessionid=test-only-secret', userAgent: 'test-agent', query: {aid:'test',device_id:'test'} })
  assert.equal(result.saved, true)
  assert.equal(calls[0].url, '/plugins/dsh-doubao-dock/state')
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[0].options.body, undefined)
  assert.equal(calls[1].options.method, 'POST')
  assert.equal(calls[1].options.headers['content-type'], 'application/json')
  assert.equal(JSON.parse(calls[1].options.body).label, 'test')
  assert.doesNotMatch(source, /localStorage|sessionStorage|dangerouslySetInnerHTML/)
})

test('surfaces upstream errors and distinguishes non-JSON host responses', async () => {
  const rejected = load(async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: '豆包登录已失效' }) })).exported
  await assert.rejects(rejected.__test.request('/accounts/check', {}), /豆包登录已失效/)
  const nonJson = load(async () => ({ ok: true, json: async () => { throw new Error('bad') } })).exported
  await assert.rejects(nonJson.__test.request('/state'), /有效 JSON/)
  const offline = load(async () => { throw new Error('offline') }).exported
  await assert.rejects(offline.__test.request('/state'), /无法连接插件服务/)
})

test('abort remains an abort and does not become a misleading network error', async () => {
  const abort = new Error('cancelled'); abort.name = 'AbortError'
  const { exported } = load(async () => { throw abort })
  await assert.rejects(exported.__test.request('/state'), (error) => error === abort)
})

test('model validation catches duplicate IDs and invalid token budgets before saving', () => {
  const validate = load().exported.__test.validateModels
  assert.equal(validate([model]), null)
  assert.match(validate([model, { ...model }]), /重复/)
  assert.match(validate([{ ...model, contextWindow: 0 }]), /上下文长度/)
  assert.match(validate([{ ...model, maxTokens: 8193 }]), /最大输出/)
  assert.match(validate([{ ...model, maxTokens: 1.5 }]), /最大输出/)
  assert.match(validate([{ ...model, thinking: 'unsupported' }]), /思考模式/)
  assert.match(validate([{ ...model, modelItemKey: '' }]), /工作模型 Key/)
  assert.match(validate([{ ...model, images: true }]), /图片输入/)
  assert.match(validate([{ ...model, mode: 'chat' }]), /来源/)
  assert.match(validate([{ ...model, contextWindow: 128001 }]), /上下文长度/)
  assert.equal(validate([]), null)
})


test('manual sessions require real request identity parameters and login polling has terminal states', () => {
  const { parseQuery, isLoggingIn } = load().exported.__test
  assert.throws(() => parseQuery('not-json'), /有效的 JSON/)
  assert.throws(() => parseQuery('[]'), /JSON 对象/)
  assert.throws(() => parseQuery('{"aid":"1"}'), /device_id/)
  assert.throws(() => parseQuery('{"aid":1,"device_id":"x"}'), /字符串/)
  assert.equal(parseQuery('{"aid":"1","device_id":"test-device"}').device_id, 'test-device')
  for (const state of ['starting', 'waiting']) assert.equal(isLoggingIn({ state }), true)
  for (const state of ['idle', 'success', 'error', 'cancelled']) assert.equal(isLoggingIn({ state }), false)
})

test('work client has no Ark credential entry and advertises truthful bridge and quota states', () => {
  assert.doesNotMatch(source, /API Key|Base URL|volces\.com|volcengine|apiKey|baseUrl|environmentOverride/)
  assert.match(source, /登录豆包账号/)
  assert.match(source, /\/login\/status/)
  assert.match(source, /\/login\/cancel/)
  assert.match(source, /\/accounts\/import/)
  assert.match(source, /modelItemKey/)
  assert.match(source, /Harness 工具桥接/)
  assert.match(source, /Number\.isFinite\(quota\?\.available\)/)
})

/** Small effect runner for the actual page; no browser or real account is used. */
function pageHarness(reply, initial) {
  const hooks = [], timers = new Map(), requests = []
  let exported, cursor = 0, tree, scheduled = false, timerId = 0, disposed = false
  const effects = []
  const schedule = () => {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; if (!disposed) render() })
  }
  const React = {
    Fragment: Symbol('fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState(value) {
      const index = cursor++
      hooks[index] ??= { value: typeof value === 'function' ? value() : value }
      return [hooks[index].value, (next) => {
        const value = typeof next === 'function' ? next(hooks[index].value) : next
        if (!Object.is(value, hooks[index].value)) { hooks[index].value = value; schedule() }
      }]
    },
    useRef(value) { const index = cursor++; return hooks[index] ??= { current: value } },
    useCallback(fn, deps) {
      const index = cursor++, previous = hooks[index]
      if (!previous || deps.some((v, i) => v !== previous.deps[i])) hooks[index] = { deps, fn }
      return hooks[index].fn
    },
    useEffect(fn, deps) {
      const index = cursor++, previous = hooks[index]
      if (!previous || deps.some((v, i) => v !== previous.deps[i])) {
        hooks[index] = { deps, cleanup: previous?.cleanup }
        effects.push(() => { previous?.cleanup?.(); hooks[index].cleanup = fn() })
      }
    },
  }
  vm.runInNewContext(source, {
    window: { confirm: () => true, __ModuleLoader__: { load: (definition) => { exported = definition.factory(() => React) } } },
    fetch: async (url, options) => {
      const path = url.replace('/plugins/dsh-doubao-dock', '')
      requests.push({ path, options })
      const result = await reply(path, options)
      return { ok: true, json: async () => result }
    },
    AbortController,
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timers.delete(id),
  })
  function render() { cursor = 0; tree = exported.__test.SettingsPage(); while (effects.length) effects.shift()() }
  const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve() }
  function walk(node, predicate) {
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.props?.children || []) { const found = walk(child, predicate); if (found) return found }
  }
  const textOf = (node) => node === undefined || node === null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : (node.props?.children || []).map(textOf).join('')
  render()
  return {
    flush, requests, timers,
    get text() { return textOf(tree) },
    find: (predicate) => walk(tree, predicate),
    button: (text) => walk(tree, (node) => node.type?.name === 'Button' && textOf(node) === text),
    async clickTab(name) { const tab = walk(tree, (node) => node.props?.role === 'tab' && textOf(node).startsWith(name)); assert.ok(tab); tab.props.onClick(); await flush() },
    async tick() { const [id, timer] = timers.entries().next().value || []; assert.ok(timer, 'expected login poll timer'); timers.delete(id); assert.equal(timer.ms, 2000); await timer.fn(); await flush() },
    unmount() { disposed = true; hooks.forEach((hook) => hook?.cleanup?.()) },
  }
}
const workState = () => ({ ok: true, version: '0.1.0', provider: 'doubao', accounts: [], activeAccountId: null, models: [], activities: [], configDir: '/example', login: { state: 'idle' } })

test('successful login polling reloads accounts before disposing its own request', async () => {
  let state = workState()
  const app = pageHarness(async (path, options) => {
    if (path === '/login/start') { state = { ...state, login: { state: 'waiting', startedAt: 'example' } }; return { ok: true, login: state.login } }
    if (path === '/login/status') { state = { ...state, accounts: [{ id: 'a', label: '新登录账号', source: 'browser', sessionHint: '已保存' }], activeAccountId: 'a', login: { state: 'success' } }; return { ok: true, login: state.login } }
    if (path === '/quota') return { ok: true, accountId: 'a', quota: { windows: [], updatedAt: new Date().toISOString() } }
    if (path === '/state') { await Promise.resolve(); if (options.signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }; return structuredClone(state) }
    throw new Error(path)
  })
  await app.flush()
  await app.button('登录豆包账号').props.onClick()
  await app.flush()
  assert.equal(app.timers.size, 1)
  await app.tick()
  assert.match(app.text, /新登录账号/)
  assert.equal(app.timers.size, 0)
  assert.doesNotMatch(app.text, /可用额度0/)
  app.unmount()
})

test('account changes discard slow quota results from the prior account', async () => {
  let state = { ...workState(), accounts: [{ id: 'a', label: '账号A', source: 'browser' }, { id: 'b', label: '账号B', source: 'manual' }], activeAccountId: 'a' }
  let resolveOld, oldSignal
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    if (path === '/quota' && state.activeAccountId === 'a') { oldSignal = options.signal; return new Promise((resolve) => { resolveOld = resolve }) }
    if (path === '/quota') return { ok: true, accountId: 'b', quota: { available: 22, windows: [], updatedAt: new Date().toISOString() } }
    throw new Error(path)
  })
  await app.flush()
  assert.ok(resolveOld)
  await app.button('切换').props.onClick()
  await app.flush()
  assert.equal(oldSignal.aborted, true)
  resolveOld({ ok: true, accountId: 'a', quota: { available: 999999, windows: [], updatedAt: new Date().toISOString() } })
  await app.flush()
  assert.match(app.text, /22可用额度/)
  assert.doesNotMatch(app.text, /999,999/)
  app.unmount()
})

test('model drafts survive tab changes and save work metadata without enabling images', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let saved
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/models/save') { saved = JSON.parse(options.body); state.models = saved.models; return { ok: true } }
    throw new Error(path)
  })
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.role === 'switch').props.onClick()
  await app.flush(); await app.clickTab('账号'); await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.role === 'switch').props['aria-checked'], false)
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(saved.models[0].modelItemKey, 'example')
  assert.equal(saved.models[0].mode, 'work')
  assert.equal(saved.models[0].enabled, false)
  assert.equal(saved.models[0].images, false)
  app.unmount()
})
