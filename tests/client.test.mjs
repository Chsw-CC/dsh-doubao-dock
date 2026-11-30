import assert from 'node:assert/strict'
import { onTestFinished, test } from 'vitest'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
function load(fetch = async () => ({ ok: true, json: async () => ({ ok: true }) }), options = {}) {
  let exported
  const styles = new Map()
  const document = options.document || {
    getElementById: (id) => styles.get(id),
    createElement: () => ({ textContent: '', remove() { styles.delete(this.id) } }),
    head: { appendChild: (tag) => styles.set(tag.id, tag) },
  }
  vm.runInNewContext(source, {
    window: { document, Blob: options.Blob || Blob, URL: options.URL || URL, __ModuleLoader__: { load(module) { assert.equal(module.id, 'dsh-doubao-dock'); exported = module.factory((id) => { if (id === 'react-dom') return { createPortal: (node) => node }; assert.equal(id, 'react'); return { createElement: (type, props, ...children) => ({ type, props, children }) } }) } } },
    fetch, document, AbortController, Blob: options.Blob || Blob, URL: options.URL || URL,
    setTimeout: options.setTimeout || setTimeout, clearTimeout,
  })
  return { exported, styles }
}
const model = { id: 'doubao-work-example', modelItemKey: 'example', mode: 'work', source: 'manual', name: 'Example', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'auto' }
function accountBackupFixture(count = 1) {
  return { format: 'dsh-doubao-dock.accounts', version: 1, exportedAt: '2026-11-29T01:00:00.000Z', accounts: Array.from({ length: count }, (_, index) => ({
    label: `备份账号 ${index + 1}`,
    session: { cookie: `sessionid=fixture-backup-secret-${index + 1}`, userAgent: 'Fixture Browser/1.0', referer: 'https://www.doubao.com/chat/', query: { aid: 'fixture-app', device_id: `fixture-device-${index + 1}` }, capturedAt: '2026-11-29T00:00:00.000Z' },
  })) }
}
function accountBackupFile(value, overrides = {}) {
  const content = typeof value === 'string' ? value : JSON.stringify(value)
  return { name: 'fixture-accounts.json', type: 'application/json', size: Buffer.byteLength(content), text: async () => content, ...overrides }
}

test('registers the settings section and composer credit chip, then removes its stylesheet on disposal', () => {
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
  assert.deepEqual(slots, ['settings.section', 'settings.section.icon', 'conversation.input.right'])
  assert.ok(registrations.some((registration) => registration.entry.id === 'dsh-doubao-dock-credits' && registration.component === exported.__test.ComposerAccountChip))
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
  const backup = accountBackupFixture()
  const result = await api('/accounts/import-file', { backup })
  assert.equal(result.saved, true)
  assert.equal(calls[0].url, '/plugins/dsh-doubao-dock/state')
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[0].options.body, undefined)
  assert.equal(calls[1].options.method, 'POST')
  assert.equal(calls[1].options.headers['content-type'], 'application/json')
  assert.equal(calls[1].url, '/plugins/dsh-doubao-dock/accounts/import-file')
  assert.deepEqual(JSON.parse(calls[1].options.body), { backup })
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

test('missing plugin routes report the endpoint and reload instruction without retrying POST or exposing response data', async () => {
  for (const response of [
    new Response(null, { status: 404 }),
    new Response('<!doctype html><p>private-response-secret</p>', { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    new Response(JSON.stringify({ ok: false, error: 'private-response-secret' }), { status: 404, headers: { 'content-type': 'application/json' } }),
  ]) {
    const calls = []
    const api = load(async (url, options) => { calls.push({ url, options }); return response }).exported.__test.request
    await assert.rejects(api('/accounts/check?token=private-query-secret', { secret: 'private-body-secret' }), (error) => {
      assert.match(error.message, /POST \/plugins\/dsh-doubao-dock\/accounts\/check；HTTP 404；Content-Type: (未提供|text\/html|application\/json)/)
      assert.match(error.message, /插件接口尚未加载/)
      assert.match(error.message, /请在插件管理中重新加载豆包驿站/)
      assert.doesNotMatch(error.message, /private-|token=|<!doctype/)
      return true
    })
    assert.equal(calls.length, 1, 'an unavailable write endpoint must not trigger a retry')
    assert.equal(calls[0].options.method, 'POST')
  }
})

test('non-JSON diagnostics distinguish a returned webpage from an empty host error', async () => {
  const html = load(async () => new Response('<!doctype html><div>private-response-secret</div>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })).exported.__test.request
  await assert.rejects(html('/state'), (error) => {
    assert.match(error.message, /插件 API 返回了网页/)
    assert.match(error.message, /GET \/plugins\/dsh-doubao-dock\/state；HTTP 200；Content-Type: text\/html/)
    assert.doesNotMatch(error.message, /private-|<!doctype/)
    return true
  })
  const empty = load(async () => new Response(null, { status: 502 })).exported.__test.request
  await assert.rejects(empty('/state'), /未返回有效 JSON（GET \/plugins\/dsh-doubao-dock\/state；HTTP 502；Content-Type: 未提供）/)
})

test('aborted response bodies retain AbortError and non-object JSON responses are rejected', async () => {
  const abort = new Error('cancelled while reading'); abort.name = 'AbortError'
  const api = load(async () => ({ ok: true, status: 200, json: async () => { throw abort } })).exported.__test.request
  await assert.rejects(api('/state'), (error) => error === abort)
  for (const value of [null, [], 'unexpected', 42]) {
    const request = load(async () => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })).exported.__test.request
    await assert.rejects(request('/state'), /JSON 格式无效（GET \/plugins\/dsh-doubao-dock\/state；HTTP 200；Content-Type: application\/json）/)
  }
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

test('model test confirmations retain explicit prices without ranking or excluding unknown and disabled models', () => {
  const { modelCreditCost, rankTestModels } = load().exported.__test
  assert.equal(rankTestModels, undefined)
  assert.equal(modelCreditCost({ badge: '0.2x', enabled: true }).label, '0.2x')
  assert.equal(modelCreditCost({ badge: '免费', enabled: true }).free, true)
  assert.equal(modelCreditCost({ badge: '0x', enabled: false }).value, 0)
  assert.equal(modelCreditCost({ badge: '演示倍率', enabled: true }), null)
})

test('model campaign badges retain upstream text, highlight promotions and keep plain ratios neutral', () => {
  const { modelBadges } = load().exported.__test
  const configured = { badge: '新上线 0.80x · 限时优惠 0.01x · 小额免费 · 0.65x · 0.65x' }
  assert.deepEqual(Array.from(modelBadges(configured), tag => [tag.text, tag.promo]), [
    ['新上线 0.80x', true], ['限时优惠 0.01x', true], ['小额免费', true], ['0.65x', false],
  ])
  assert.equal(modelBadges({}).length, 0)
})

test('limited-free promotions do not override an explicit multiplier or imply an unlimited free model', () => {
  const { modelCreditCost } = load().exported.__test
  assert.equal(modelCreditCost({ badge: '小额免费' }), null)
  assert.equal(modelCreditCost({ name: '免费模型', badge: '新上线' }), null)
  assert.equal(modelCreditCost({ badge: '小额免费 · 0.65x' }).value, 0.65)
  assert.equal(modelCreditCost({ badge: '限时优惠 0.01x' }).value, 0.01)
  assert.equal(modelCreditCost({ badge: '新上线 0.80x' }).value, 0.8)
  assert.equal(modelCreditCost({ badge: '小额免费 · 0.65x' }).label, '0.65x')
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
  assert.match(source, /添加豆包账号/)
  assert.match(source, /\/login\/status/)
  assert.match(source, /\/login\/cancel/)
  assert.doesNotMatch(source, /['"`]\/accounts\/import['"`]|高级：导入会话|粘贴完整.*Cookie/)
  assert.match(source, /modelItemKey/)
  assert.match(source, /工作模型 · Harness 工具桥接/)
  assert.match(source, /Number\.isFinite\(quota\?\.available\)/)
})

/** Small effect runner for the actual page; no browser or real account is used. */
function pageHarness(reply, initial, renderEntry, options = {}) {
  const hooks = [], timers = new Map(), requests = [], confirmations = []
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
    window: { document: options.document, Blob: options.Blob || Blob, URL: options.URL || URL, confirm: (message) => { confirmations.push(message); return typeof options.confirm === 'function' ? options.confirm(message) : options.confirm ?? true }, __ModuleLoader__: { load: (definition) => { exported = definition.factory((id) => id === 'react-dom' ? { createPortal: (node) => node } : React) } } },
    fetch: async (url, options) => {
      const path = url.replace('/plugins/dsh-doubao-dock', '')
      requests.push({ path, options })
      const result = await reply(path, options)
      if (result instanceof Response) return result
      return { ok: true, json: async () => result }
    },
    AbortController, Blob: options.Blob || Blob, URL: options.URL || URL,
    ...(options.document ? { document: options.document } : {}),
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id },
    clearInterval: (id) => timers.delete(id),
  })
  function render() { cursor = 0; tree = renderEntry ? renderEntry(exported.__test) : exported.__test.SettingsPage(); while (effects.length) effects.shift()() }
  const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve() }
  function walk(node, predicate) {
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.props?.children || []) { const found = walk(child, predicate); if (found) return found }
  }
  const textOf = (node) => node === undefined || node === null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : (node.props?.children || []).map(textOf).join('')
  render()
  return {
    flush, requests, timers, confirmations, textOf,
    get text() { return textOf(tree) },
    find: (predicate) => walk(tree, predicate),
    button: (text) => walk(tree, (node) => node.type?.name === 'Button' && textOf(node) === text),
    async clickTab(name) { const tab = walk(tree, (node) => node.props?.role === 'tab' && textOf(node).startsWith(name)); assert.ok(tab); tab.props.onClick(); await flush() },
    async tick() { const [id, timer] = Array.from(timers.entries()).find(([, timer]) => timer.ms === 2000) || []; assert.ok(timer, 'expected login poll timer'); timers.delete(id); assert.equal(timer.ms, 2000); await timer.fn(); await flush() },
    unmount() { disposed = true; hooks.forEach((hook) => hook?.cleanup?.()) },
  }
}
const workState = () => ({ ok: true, version: '0.1.0', provider: 'doubao', accounts: [], activeAccountId: null, models: [], activities: [], checkinEnabled: false, autoCheckin: false, checkinTimezone: 'Asia/Shanghai', configDir: '/example', login: { state: 'idle' } })

function accountDownloadEnvironment() {
  const blobs = [], urls = [], revoked = [], clicks = [], anchors = [], deferred = []
  const document = {
    body: { appendChild: (anchor) => { anchor.attached = true; return anchor }, removeChild: (anchor) => { anchor.attached = false; return anchor } },
    createElement: (tag) => {
      assert.equal(tag, 'a')
      const anchor = { style: {}, href: '', download: '', attached: false,
        setAttribute(name, value) { this[name] = value },
        click() { clicks.push({ href: this.href, download: this.download }) },
        remove() { this.attached = false },
      }
      anchors.push(anchor)
      return anchor
    },
  }
  const objectURLs = {
    createObjectURL(blob) { assert.ok(blob instanceof Blob); blobs.push(blob); const url = `blob:fixture-accounts-${blobs.length}`; urls.push(url); return url },
    revokeObjectURL(url) { revoked.push(url) },
  }
  return { blobs, urls, revoked, clicks, anchors,
    options: { document, Blob, URL: objectURLs, setTimeout: (fn) => { deferred.push(fn); return deferred.length } },
    flush() { while (deferred.length) deferred.shift()() },
  }
}
async function flushAccountDownloads(app, environment) {
  await app.flush()
  environment.flush()
  for (const [id, timer] of [...app.timers]) if (timer.ms <= 1000) { app.timers.delete(id); await timer.fn() }
  await app.flush()
}
function accountBackupInput(app) {
  const input = app.find((node) => node.type === 'input' && node.props?.type === 'file')
  assert.ok(input, 'the account page must provide a native file chooser')
  assert.equal(input.props['aria-label'], '账号备份文件')
  assert.equal(input.props.accept, '.json,application/json')
  return input
}
function expectImportCounts(text, added, updated, failed) {
  for (const [label, count] of [['新增', added], ['更新', updated], ['失败', failed]]) {
    assert.match(text, new RegExp(`${label}\\s*[:：]?\\s*${count}|${count}\\s*(?:个(?:账号)?)?\\s*${label}`))
  }
}

test('account backup files accept the versioned JSON envelope at the file and account-count limits', async () => {
  const { readAccountBackup, ACCOUNT_BACKUP_MAX_BYTES } = load().exported.__test
  assert.equal(typeof readAccountBackup, 'function')
  assert.equal(ACCOUNT_BACKUP_MAX_BYTES, 2 * 1024 * 1024)
  for (const count of [1, 50]) {
    const backup = accountBackupFixture(count)
    const parsed = await readAccountBackup(accountBackupFile(backup))
    assert.deepEqual(JSON.parse(JSON.stringify(parsed)), backup)
  }
  const content = JSON.stringify(accountBackupFixture())
  const atLimit = content + ' '.repeat(ACCOUNT_BACKUP_MAX_BYTES - Buffer.byteLength(content))
  const parsed = await readAccountBackup(accountBackupFile(atLimit))
  assert.equal(parsed.accounts.length, 1)
})

test('account backup parsing rejects oversized, malformed, foreign and unsupported files without echoing their contents', async () => {
  const { readAccountBackup, ACCOUNT_BACKUP_MAX_BYTES } = load().exported.__test
  let reads = 0
  await assert.rejects(readAccountBackup({ size: ACCOUNT_BACKUP_MAX_BYTES + 1, text: async () => { reads++; return 'fixture-backup-secret-oversized' } }))
  assert.equal(reads, 0, 'the size limit must be checked before reading the file')
  for (const value of [
    '{"fixture-backup-secret-invalid-json":',
    null,
    [],
    { ...accountBackupFixture(), format: 'other-app.accounts' },
    { ...accountBackupFixture(), version: 2 },
    { ...accountBackupFixture(), version: '1' },
    { ...accountBackupFixture(), accounts: {} },
    accountBackupFixture(0),
    accountBackupFixture(51),
  ]) {
    await assert.rejects(readAccountBackup(accountBackupFile(value)), (error) => {
      assert.equal(typeof error.message, 'string')
      assert.doesNotMatch(error.message, /fixture-backup-secret|sessionid=|fixture-device|other-app/)
      return true
    })
  }
})

test('account import feedback reports added, updated and failed counts with at most three safe failure details', () => {
  const { accountImportFeedback } = load().exported.__test
  const result = accountImportFeedback({ added: 2, updated: 1, failed: 4, backup: accountBackupFixture(), results: [
    { index: 0, label: '导入成功', ok: true },
    ...Array.from({ length: 4 }, (_, index) => ({ index: index + 1, label: `失效账号 ${index + 1}`, ok: false, error: `safe-error-${index + 1}`, code: 'SESSION_EXPIRED' })),
  ] })
  assert.equal(result.error, true)
  expectImportCounts(result.text, 2, 1, 4)
  for (const index of [1, 2, 3]) assert.ok(result.text.includes(`safe-error-${index}`))
  assert.doesNotMatch(result.text, /safe-error-4|fixture-backup-secret|sessionid=|fixture-device/)
  const success = accountImportFeedback({ added: 1, updated: 0, failed: 0, results: [{ index: 0, label: '新账号', ok: true }] })
  assert.equal(success.error, false)
  expectImportCounts(success.text, 1, 0, 0)
})

test('account backups download as JSON blobs and release their temporary URL and anchor', async () => {
  const environment = accountDownloadEnvironment()
  const { downloadAccountBackup } = load(undefined, environment.options).exported.__test
  const backup = accountBackupFixture(2)
  await downloadAccountBackup(backup)
  environment.flush()
  assert.equal(environment.blobs.length, 1)
  assert.match(environment.blobs[0].type, /^application\/json/)
  assert.deepEqual(JSON.parse(await environment.blobs[0].text()), backup)
  assert.equal(environment.clicks.length, 1)
  assert.equal(environment.clicks[0].href, environment.urls[0])
  assert.match(environment.clicks[0].download, /\.json$/)
  assert.doesNotMatch(environment.clicks[0].download, /fixture-backup-secret|sessionid=/)
  assert.deepEqual(environment.revoked, environment.urls)
  assert.ok(environment.anchors.every((anchor) => !anchor.attached))
})

test('account import opens the native file chooser synchronously and cancellation needs no modal or request', async () => {
  const app = modelPageHarness(loggedInModels([]))
  onTestFinished(() => app.unmount())
  await app.flush()
  const input = accountBackupInput(app)
  let opened = 0
  input.props.ref.current = { click() { opened++ } }
  app.button('导入账号').props.onClick()
  assert.equal(opened, 1, 'the native chooser must open within the button click gesture')
  assert.equal(load().exported.__test.AccountImportForm, undefined)
  assert.equal(app.find((node) => node.type?.name === 'Modal' || node.props?.role === 'dialog'), undefined)
  assert.equal(app.button('开始导入'), undefined)
  assert.equal(app.find((node) => node.type === 'textarea'), undefined)
  const target = { files: [], value: '' }
  await input.props.onChange({ target, currentTarget: target }); await app.flush()
  assert.equal(app.requests.some((call) => call.path === '/accounts/import-file'), false)
  assert.equal(app.find((node) => node.props?.role === 'alert'), undefined)
  assert.equal(app.confirmations.length, 0)
  assert.equal(!!app.button('导入账号').props.disabled, false)
})

test('backup selection validates immediately, shows safe errors and allows the same file to retry after a service failure', async () => {
  const state = loggedInModels([])
  let attempts = 0
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/accounts/import-file')
    if (++attempts === 1) return Response.json({ ok: false, error: '导入服务暂不可用，请重试。' }, { status: 503 })
    return { ...structuredClone(state), added: 1, updated: 0, failed: 0, results: [{ index: 0, label: '备份账号 1', ok: true }] }
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  for (const file of [
    accountBackupFile('{"fixture-backup-secret-invalid-json":'),
    accountBackupFile(accountBackupFixture(), { text: async () => { throw new Error('fixture-backup-secret-file-read') } }),
    accountBackupFile(accountBackupFixture(), { size: 2 * 1024 * 1024 + 1 }),
  ]) {
    const target = { files: [file], value: file.name }
    await accountBackupInput(app).props.onChange({ target, currentTarget: target }); await app.flush()
    assert.equal(target.value, '', 'invalid selections must also allow choosing the same file again')
    assert.match(app.textOf(app.find((node) => node.props?.role === 'alert')), /JSON|格式|备份|读取失败/)
    assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=|fixture-device/)
    assert.equal(attempts, 0, 'invalid local files must not be posted')
    assert.equal(!!app.button('导入账号').props.disabled, false)
  }
  const backup = accountBackupFixture(), file = accountBackupFile(backup)
  const target = { files: [file], value: file.name }
  await accountBackupInput(app).props.onChange({ target, currentTarget: target }); await app.flush()
  assert.equal(target.value, '')
  assert.equal(attempts, 1)
  assert.match(app.textOf(app.find((node) => node.props?.role === 'alert')), /导入服务暂不可用/)
  assert.equal(!!app.button('导入账号').props.disabled, false)
  target.value = file.name
  await accountBackupInput(app).props.onChange({ target, currentTarget: target }); await app.flush()
  assert.equal(target.value, '')
  assert.equal(attempts, 2, 'selecting the same file again must perform one new import attempt')
  assert.equal(app.find((node) => node.props?.role === 'alert'), undefined)
  expectImportCounts(app.text, 1, 0, 0)
  assert.deepEqual(app.requests.filter((call) => call.path === '/accounts/import-file').map((call) => JSON.parse(call.options.body)), [{ backup }, { backup }])
  assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=|fixture-device/)
  assert.equal(app.confirmations.length, 0)
})

test('automatic account import locks file reading and posting, reports partial failures and preserves model drafts', async () => {
  const state = loggedInModels([{ ...model }])
  let finishRead, finish, reads = 0, opened = 0
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/accounts/import-file')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  await app.clickTab('账号')
  const backup = accountBackupFixture(3)
  const file = accountBackupFile(backup, { text: () => { reads++; return new Promise((resolve) => { finishRead = resolve }) } })
  const input = accountBackupInput(app), open = app.button('导入账号').props.onClick
  input.props.ref.current = { click() { opened++ } }
  const target = { files: [file], value: file.name }
  const importing = input.props.onChange({ target, currentTarget: target })
  assert.equal(target.value, '', 'the native input must reset before asynchronous reading finishes')
  input.props.onChange({ target: { files: [file], value: file.name } })
  open(); await app.flush()
  assert.equal(reads, 1, 'the busy lock must cover file parsing before the POST starts')
  assert.equal(opened, 0, 'a pending read must prevent opening a second chooser')
  assert.equal(app.requests.filter((call) => call.path === '/accounts/import-file').length, 0)
  assert.equal(app.button('导入账号').props.busy, true)
  assert.equal(app.button('导入账号').props['aria-busy'], true)
  assert.equal(app.button('导入账号').props.disabled, true)
  finishRead(JSON.stringify(backup)); await app.flush()
  const requests = app.requests.filter((call) => call.path === '/accounts/import-file')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(requests[0].options.body), { backup })
  input.props.onChange({ target: { files: [file], value: file.name } })
  open(); await app.flush()
  assert.equal(reads, 1, 'the busy lock must remain active until the service responds')
  assert.equal(opened, 0)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/import-file').length, 1)
  state.accounts.push({ id: 'b', label: '已导入账号', source: 'import' })
  finish({ ...structuredClone(state), added: 1, updated: 1, failed: 1, results: [
    { index: 0, label: '已导入账号', ok: true },
    { index: 1, label: '主账号', ok: true },
    { index: 2, label: '失效账号', ok: false, error: '请重新登录。', code: 'SESSION_EXPIRED' },
  ] })
  await importing; await app.flush()
  assert.equal(app.find((node) => node.type?.name === 'Modal' || node.props?.role === 'dialog'), undefined)
  assert.match(app.text, /已导入账号/)
  expectImportCounts(app.text, 1, 1, 1)
  assert.match(app.text, /失效账号|请重新登录/)
  assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=|fixture-device/)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 1, 'the successful import response is authoritative and must not depend on a second GET')
  assert.equal(!!app.button('导入账号').props.disabled, false)
  assert.equal(!!app.button('导入账号').props.busy, false)
  assert.equal(app.confirmations.length, 0)
  assert.equal(state.activeAccountId, 'a')
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(state.models[0].enabled, true)
  assert.equal(app.requests.some((call) => call.path === '/models/save'), false)
})

test('unmounting while a backup is being read prevents a late automatic import request', async () => {
  const app = modelPageHarness(loggedInModels([{ ...model }]))
  await app.flush()
  let finishRead
  const backup = accountBackupFixture()
  const file = accountBackupFile(backup, { text: () => new Promise((resolve) => { finishRead = resolve }) })
  const target = { files: [file], value: file.name }
  const importing = accountBackupInput(app).props.onChange({ target, currentTarget: target })
  assert.equal(target.value, '')
  assert.equal(typeof finishRead, 'function')
  app.unmount()
  finishRead(JSON.stringify(backup)); await importing; await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/accounts/import-file').length, 0)
})

test.each(['starting', 'waiting'])('an active login (%s) prevents opening or reading an account backup even through a stale event callback', async (loginState) => {
  const state = { ...loggedInModels([]), login: { state: loginState, startedAt: '2026-11-29T01:00:00Z' } }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount())
  await app.flush()
  let opened = 0, reads = 0
  const input = accountBackupInput(app)
  input.props.ref.current = { click() { opened++ } }
  assert.equal(app.button('导入账号').props.disabled, true)
  app.button('导入账号').props.onClick()
  const file = accountBackupFile(accountBackupFixture(), { text: async () => { reads++; return JSON.stringify(accountBackupFixture()) } })
  const target = { files: [file], value: file.name }
  await input.props.onChange({ target, currentTarget: target }); await app.flush()
  assert.equal(opened, 0)
  assert.equal(reads, 0)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/import-file').length, 0)
})

test('cancelling all-account or per-account export confirms the plaintext credential risk and sends no request', async () => {
  const environment = accountDownloadEnvironment()
  const app = modelPageHarness(loggedInModels([]), null, { ...environment.options, confirm: false })
  onTestFinished(() => app.unmount())
  await app.flush()
  app.button('导出全部').props.onClick(); await app.flush()
  app.find((node) => node.props?.['aria-label'] === '导出账号 主账号').props.onClick(); await app.flush()
  assert.equal(app.confirmations.length, 2)
  for (const confirmation of app.confirmations) {
    assert.match(confirmation, /明文/)
    assert.match(confirmation, /登录凭据|会话|Cookie/)
  }
  assert.equal(app.requests.some((call) => call.path === '/accounts/export'), false)
  assert.equal(environment.blobs.length, 0)
})

test('all-account and per-account exports post the requested scope and download backups without exposing credentials in the page', async () => {
  const environment = accountDownloadEnvironment()
  const state = loggedInModels([{ ...model }])
  state.accounts.push({ id: 'b', label: '备用账号' })
  const backups = []
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/export')
    const body = JSON.parse(options.body), backup = accountBackupFixture(body.id ? 1 : 2)
    backups.push(backup)
    return { ok: true, backup }
  }, environment.options)
  onTestFinished(() => app.unmount())
  await app.flush()
  app.button('导出全部').props.onClick(); await flushAccountDownloads(app, environment)
  app.find((node) => node.props?.['aria-label'] === '导出账号 备用账号').props.onClick(); await flushAccountDownloads(app, environment)
  const requests = app.requests.filter((call) => call.path === '/accounts/export')
  assert.deepEqual(requests.map((call) => JSON.parse(call.options.body)), [{}, { id: 'b' }])
  assert.ok(requests.every((call) => call.options.method === 'POST'))
  assert.equal(environment.blobs.length, 2)
  assert.equal(environment.clicks.length, 2)
  assert.deepEqual(environment.revoked, environment.urls)
  for (let index = 0; index < backups.length; index++) assert.deepEqual(JSON.parse(await environment.blobs[index].text()), backups[index])
  assert.match(app.text, /主账号/)
  assert.match(app.text, /备用账号/)
  assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=|fixture-device/)
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, true)
})

test('account export is guarded while pending and a later server failure creates no download', async () => {
  const environment = accountDownloadEnvironment()
  let finish, attempts = 0
  const app = modelPageHarness(loggedInModels([]), (path) => {
    assert.equal(path, '/accounts/export')
    if (++attempts === 1) return new Promise((resolve) => { finish = resolve })
    return Response.json({ ok: false, error: '账号不存在或已移除。' }, { status: 404 })
  }, environment.options)
  onTestFinished(() => app.unmount())
  await app.flush()
  const exportAll = app.button('导出全部').props.onClick
  const exportOne = app.find((node) => node.props?.['aria-label'] === '导出账号 主账号').props.onClick
  exportAll(); exportAll(); exportOne(); await app.flush()
  assert.equal(attempts, 1)
  assert.equal(app.confirmations.length, 1)
  assert.equal(!!app.find((node) => node.props?.['aria-label'] === '导出账号 主账号').props.disabled, true)
  assert.equal(environment.blobs.length, 0)
  finish({ ok: true, backup: accountBackupFixture() }); await flushAccountDownloads(app, environment)
  assert.equal(environment.blobs.length, 1)
  assert.equal(!!app.find((node) => node.props?.['aria-label'] === '导出账号 主账号').props.disabled, false)
  app.find((node) => node.props?.['aria-label'] === '导出账号 主账号').props.onClick(); await flushAccountDownloads(app, environment)
  assert.equal(attempts, 2)
  assert.equal(environment.blobs.length, 1, 'a failed export must not download an empty or stale backup')
  assert.deepEqual(environment.revoked, environment.urls)
  assert.match(app.text, /插件接口尚未加载|账号不存在或已移除/)
})

function modelPageHarness(state, reply, options = {}) {
  return pageHarness(async (path, requestOptions) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { ok: true, accountId: state.activeAccountId, quota: { windows: [] } }
    if (reply) return reply(path, requestOptions)
    throw new Error(`Unexpected model page request: ${path}`)
  }, null, null, options)
}
function modelTestButton(app, name) {
  const button = app.find((node) => node.props?.['aria-label'] === `测试模型 — ${name}`)
  assert.ok(button, `expected a model test button for ${name}`)
  return button
}
function modelTestResult(app, name) {
  const result = app.find((node) => node.props?.['aria-label'] === `测试结果 — ${name}`)
  assert.ok(result, `expected a model test result for ${name}`)
  assert.equal(result.props.role, 'status')
  return app.textOf(result)
}
function modelSaveStatus(app) {
  const status = app.find((node) => node.props?.['aria-label'] === '模型保存状态')
  assert.ok(status, 'the model save bar must expose its own persistent status')
  assert.equal(status.props.role, 'status')
  assert.equal(status.props.className, 'dbd-savebar-text')
  return status
}
const modelTestRequests = (app) => app.requests.filter((call) => call.path === '/models/test')
const loggedInModels = (models) => ({ ...workState(), accounts: [{ id: 'a', label: '主账号' }], activeAccountId: 'a', models })

test('each saved model can be tested directly, including disabled models and unknown prices, without changing configuration', async () => {
  const state = loggedInModels([
    { ...model, id: 'high', name: '高倍率模型', badge: '0.2x' },
    { ...model, id: 'disabled', name: '未启用模型', enabled: false },
    { ...model, id: 'free', name: '免费模型', badge: '免费' },
  ])
  const saved = structuredClone(state.models)
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 123 }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.ok(app.button('测试启用模型'))
  assert.equal(app.find((node) => node.type === 'select' && node.props?.['aria-label'] === '测试模型'), undefined)
  for (const [index, savedModel] of state.models.entries()) {
    const button = modelTestButton(app, savedModel.name)
    assert.equal(!!button.props.disabled, false)
    button.props.onClick(); await app.flush()
    assert.equal(app.confirmations.length, index + 1, 'each individual request requires one confirmation')
    assert.ok(app.confirmations.at(-1).includes(savedModel.name))
    assert.match(modelTestResult(app, savedModel.name), /成功|通过/)
    assert.match(modelTestResult(app, savedModel.name), /123/)
  }
  assert.match(app.confirmations[0], /0\.2x/)
  assert.match(app.confirmations[1], /未知|未提供|暂无|不明|未标/)
  assert.match(app.confirmations[2], /免费/)
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: 'high' }, { id: 'disabled' }, { id: 'free' }])
  assert.ok(modelTestRequests(app).every((call) => call.options.method === 'POST'))
  assert.equal(app.requests.some((call) => call.path === '/models/save' || call.path === '/models/discover'), false)
  assert.deepEqual(state.models, saved)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 未启用模型').props.checked, false)
  assert.equal(!!app.button('保存模型配置').props.disabled, true)
})

test('only the edited or unsaved model loses its individual test action while any draft disables batch testing', async () => {
  const state = loggedInModels([{ ...model, id: 'edited', name: '修改中' }, { ...model, id: 'saved', name: '已保存' }])
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 40 }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  modelTestButton(app, '修改中').props.onClick(); await app.flush()
  assert.match(modelTestResult(app, '修改中'), /成功|通过/)
  const context = () => app.find((node) => node.props?.['aria-label'] === '上下文长度 — 修改中')
  context().props.onChange({ target: { value: '81920' } }); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '测试结果 — 修改中'), undefined, 'an edited model must not retain a result for its previous configuration')
  assert.equal(!!modelTestButton(app, '修改中').props.disabled, true)
  assert.equal(!!modelTestButton(app, '已保存').props.disabled, false)
  assert.equal(!!app.button('测试启用模型').props.disabled, true)
  modelTestButton(app, '已保存').props.onClick(); await app.flush()
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: 'edited' }, { id: 'saved' }])
  assert.equal(context().props.value, 81920, 'testing another model must preserve the pending edit')
  assert.equal(state.models[0].contextWindow, 128000)
  assert.equal(app.button('手动添加'), undefined, 'manual model creation is not available')
  assert.equal(!!modelTestButton(app, '已保存').props.disabled, false)
  assert.equal(!!app.button('测试启用模型').props.disabled, true)
  assert.equal(app.requests.some((call) => call.path === '/models/save'), false)
  assert.deepEqual(state.models.map((entry) => entry.id), ['edited', 'saved'])
})

test('batch testing confirms once, ignores search and filters, preserves saved order, and continues after a failed model', async () => {
  const state = loggedInModels([
    { ...model, id: 'first', name: '第一项', badge: '0.8x' },
    { ...model, id: 'disabled', name: '未启用', enabled: false, badge: '0x' },
    { ...model, id: 'unknown', name: '未知倍率' },
    { ...model, id: 'last', name: '筛选可见', badge: '免费', reasoning: true },
  ])
  const saved = structuredClone(state.models)
  const pending = []
  let inFlight = 0, maxInFlight = 0
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/models/test')
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight)
    return new Promise((resolve) => pending.push({ id: JSON.parse(options.body).id, finish: (result) => { inFlight--; resolve(result) } }))
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '搜索模型名称或 Key').props.onChange({ target: { value: '筛选可见' } })
  app.find((node) => node.props?.['aria-label'] === '筛选模型').props.onChange({ target: { value: 'reasoning' } })
  await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '测试模型 — 第一项'), undefined)
  const action = app.button('测试启用模型').props.onClick
  action(); action(); await app.flush()
  assert.equal(app.confirmations.length, 1, 'a double click must not repeat the batch confirmation')
  assert.deepEqual(pending.map((entry) => entry.id), ['first'])
  assert.equal(!!modelTestButton(app, '筛选可见').props.disabled, true)
  const progress = app.find((node) => node.type?.name === 'Button' && /^测试中 \d+\/\d+$/.test(app.textOf(node)))
  assert.ok(progress, 'batch testing must expose its progress in the top action')
  assert.equal(!!progress.props.disabled, true)
  pending[0].finish({ ok: true, latencyMs: 101 }); await app.flush()
  assert.deepEqual(pending.map((entry) => entry.id), ['first', 'unknown'])
  pending[1].finish(new Response(JSON.stringify({ ok: false, error: '该模型暂不可用' }), { status: 503, headers: { 'content-type': 'application/json' } })); await app.flush()
  assert.deepEqual(pending.map((entry) => entry.id), ['first', 'unknown', 'last'])
  pending[2].finish({ ok: true, latencyMs: 303 }); await app.flush()
  assert.equal(maxInFlight, 1, 'batch requests must be serial')
  assert.equal(app.confirmations.length, 1)
  assert.match(app.text, /(?:2\s*(?:个)?(?:模型)?\s*(?:成功|通过)|(?:成功|通过)\s*[:：]?\s*2)/)
  assert.match(app.text, /(?:1\s*(?:个)?(?:模型)?\s*失败|失败\s*[:：]?\s*1)/)
  app.find((node) => node.props?.['aria-label'] === '搜索模型名称或 Key').props.onChange({ target: { value: '' } })
  app.find((node) => node.props?.['aria-label'] === '筛选模型').props.onChange({ target: { value: 'all' } }); await app.flush()
  assert.match(modelTestResult(app, '第一项'), /成功|通过/)
  assert.match(modelTestResult(app, '未知倍率'), /该模型暂不可用/)
  assert.match(modelTestResult(app, '筛选可见'), /成功|通过/)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '测试结果 — 未启用'), undefined)
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: 'first' }, { id: 'unknown' }, { id: 'last' }])
  assert.deepEqual(state.models, saved)
  assert.equal(app.requests.some((call) => call.path === '/models/save'), false)
  assert.equal(!!app.button('测试启用模型').props.disabled, false)
  assert.equal(!!app.button('保存模型配置').props.disabled, true)
})

test('cancelling either model test confirmation sends no request and leaves actions available', async () => {
  const app = modelPageHarness(loggedInModels([{ ...model }]), null, { confirm: false })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  modelTestButton(app, 'Example').props.onClick(); await app.flush()
  app.button('测试启用模型').props.onClick(); await app.flush()
  assert.equal(app.confirmations.length, 2)
  assert.equal(modelTestRequests(app).length, 0)
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, false)
  assert.equal(!!app.button('测试启用模型').props.disabled, false)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '测试结果 — Example'), undefined)
})

test('model tests require a connected account and batch testing requires at least one enabled saved model', async () => {
  for (const [state, individualDisabled] of [
    [{ ...workState(), models: [{ ...model }] }, true],
    [{ ...loggedInModels([{ ...model }]), activeAccountId: 'missing' }, true],
    [loggedInModels([{ ...model, enabled: false }]), false],
  ]) {
    const app = modelPageHarness(state)
    onTestFinished(() => app.unmount())
    await app.flush(); await app.clickTab('模型')
    assert.equal(!!modelTestButton(app, 'Example').props.disabled, individualDisabled)
    assert.equal(!!app.button('测试启用模型').props.disabled, true)
    assert.equal(modelTestRequests(app).length, 0)
  }
})

test('an individual model test prevents duplicate or batch requests until its result arrives', async () => {
  let finish
  const app = modelPageHarness(loggedInModels([{ ...model }]), (path) => {
    assert.equal(path, '/models/test')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  const individual = modelTestButton(app, 'Example').props.onClick
  const batch = app.button('测试启用模型').props.onClick
  individual(); individual(); batch(); await app.flush()
  assert.equal(modelTestRequests(app).length, 1)
  assert.equal(app.confirmations.length, 1)
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, true)
  assert.equal(!!app.button('测试启用模型').props.disabled, true)
  finish({ ok: true, latencyMs: 45 }); await app.flush()
  assert.match(modelTestResult(app, 'Example'), /成功|通过/)
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, false)
  assert.equal(!!app.button('测试启用模型').props.disabled, false)
})

test('other pending model actions disable individual and batch tests until they finish', async () => {
  let finish
  const state = loggedInModels([{ ...model }])
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/models/discover')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.button('同步在线目录').props.onClick(); await app.flush()
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, true)
  assert.equal(!!app.button('测试启用模型').props.disabled, true)
  assert.equal(modelTestRequests(app).length, 0)
  finish({ ok: true, count: 1 }); await app.flush()
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, false)
  assert.equal(!!app.button('测试启用模型').props.disabled, false)
})

test('unmounting a batch aborts its current request and never starts the remaining models even if that request later resolves', async () => {
  let finish, signal
  const app = modelPageHarness(loggedInModels([{ ...model, id: 'first' }, { ...model, id: 'second', name: 'Second' }]), (path, options) => {
    assert.equal(path, '/models/test')
    signal = options.signal
    return new Promise((resolve) => { finish = resolve })
  })
  await app.flush(); await app.clickTab('模型')
  app.button('测试启用模型').props.onClick(); await app.flush()
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: 'first' }])
  assert.equal(signal?.aborted, false)
  app.unmount()
  assert.equal(signal.aborted, true)
  assert.equal(app.timers.size, 0)
  finish({ ok: true, latencyMs: 999 }); await app.flush()
  assert.equal(modelTestRequests(app).length, 1, 'late completion after disposal must not advance the batch')
})

test('a completed account check followed by a failed state refresh identifies GET state and never repeats the POST', async () => {
  const state = { ...workState(), accounts: [{ id: 'a', label: '主账号' }], activeAccountId: 'a' }
  let checked = false
  const app = pageHarness(async (path) => {
    if (path === '/state' && checked) return new Response('<!doctype html><div>private-response-secret</div>', { headers: { 'content-type': 'text/html' } })
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    if (path === '/accounts/check') { checked = true; return { ...structuredClone(state), succeeded: 1, failed: 0, skipped: 0, results: [] } }
    throw new Error(path)
  })
  await app.flush()
  await app.button('检查全部').props.onClick(); await app.flush()
  assert.equal(checked, true)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/check').length, 1)
  assert.match(app.text, /插件 API 返回了网页（GET \/plugins\/dsh-doubao-dock\/state；HTTP 200；Content-Type: text\/html）/)
  assert.doesNotMatch(app.text, /检查失败|private-response-secret/)
  assert.equal(app.button('检查全部').props.disabled, false)
  app.unmount()
})

test('successful login polling reloads accounts before disposing its own request', async () => {
  let state = workState()
  const app = pageHarness(async (path, options) => {
    if (path === '/login/start') { state = { ...state, login: { state: 'waiting', startedAt: 'example' } }; return { ok: true, login: state.login } }
    if (path === '/login/status') { state = { ...state, accounts: [{ id: 'a', label: '新登录账号', source: 'browser', sessionHint: '已保存' }], activeAccountId: 'a', models: [{ ...model }], login: { state: 'success' } }; return { ok: true, login: state.login } }
    if (path === '/quota') return { ok: true, accountId: 'a', quota: { windows: [], updatedAt: new Date().toISOString() } }
    if (path === '/state') { await Promise.resolve(); if (options.signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }; return structuredClone(state) }
    throw new Error(path)
  })
  await app.flush()
  await app.button('添加豆包账号').props.onClick()
  await app.flush()
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
  await app.tick()
  assert.match(app.text, /新登录账号/)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
  assert.doesNotMatch(app.text, /可用积分0/)
  await app.clickTab('模型')
  assert.ok(app.find((node) => node.props?.['aria-label'] === `启用 ${model.name}`), 'login must still load the fresh catalog when there is no model draft')
  assert.equal(app.button('保存模型配置').props.disabled, true)
  app.unmount()
})

test('login polling retries a failed terminal state refresh before reporting success', async () => {
  let state = workState(), failRefresh = false
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      if (failRefresh) { failRefresh = false; throw new Error('temporary state read failure') }
      return structuredClone(state)
    }
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'example' }; return { login: state.login } }
    if (path === '/login/status') {
      if (state.login.state !== 'success') {
        state = { ...state, accounts: [{ id: 'a', label: '新登录账号' }], activeAccountId: 'a', models: [{ ...model }], login: { state: 'success' } }
        failRefresh = true
      }
      return { login: state.login }
    }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  await app.button('添加豆包账号').props.onClick(); await app.flush()
  await app.tick()
  assert.doesNotMatch(app.text, /豆包账号已连接/)
  assert.ok(app.find((node) => node.type?.name === 'Empty' && node.props.title === '暂时无法读取插件状态'))
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
  await app.tick()
  assert.match(app.text, /豆包账号已连接/)
  assert.match(app.text, /新登录账号/)
  assert.equal(app.find((node) => node.type?.name === 'Empty' && node.props.title === '暂时无法读取插件状态'), undefined)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
  await app.clickTab('模型')
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 Example'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
})

test('login start polls without an extra state read or allowing a duplicate start', async () => {
  let state = workState()
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'attempt-one' }; return { login: state.login } }
    if (path === '/login/status') { state = { ...state, accounts: [{ id: 'a', label: '扫码恢复账号' }], activeAccountId: 'a', login: { state: 'success' } }; return { login: state.login } }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const staleStart = app.button('添加豆包账号').props.onClick
  await staleStart(); await app.flush()
  assert.equal(app.button('添加豆包账号').props.disabled, true)
  assert.ok(app.button('取消登录'))
  await staleStart(); await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/login/start').length, 1)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 1, 'start must leave account refresh to terminal polling')
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
  await app.tick()
  assert.match(app.text, /扫码恢复账号/)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('confirmed cancellation stops polling without an extra state read', async () => {
  let state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/login/cancel') { state.login = { state: 'cancelled', message: '已取消登录' }; return { login: state.login } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.button('取消登录').props.onClick(); await app.flush()
  assert.equal(app.button('取消登录'), undefined)
  assert.ok(app.button('重新登录'))
  assert.match(app.text, /登录已取消。/)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 1)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('a confirmed login start can be cancelled immediately without waiting for a full state refresh', async () => {
  let state = workState(), releaseUnnecessaryRead
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (state.login.state === 'waiting') return new Promise((resolve) => { releaseUnnecessaryRead = () => resolve(result) })
      return result
    }
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'attempt-one' }; return { login: state.login } }
    if (path === '/login/cancel') { state.login = { state: 'cancelled', message: '已取消登录' }; return { login: state.login } }
    throw new Error(path)
  })
  onTestFinished(() => { releaseUnnecessaryRead?.(); app.unmount() }); await app.flush()
  const starting = app.button('添加豆包账号').props.onClick(); await app.flush()
  assert.equal(app.button('取消登录').props.disabled, false)
  await app.button('取消登录').props.onClick(); await app.flush(); await starting
  assert.equal(app.requests.filter((call) => call.path === '/login/cancel').length, 1)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 1)
  assert.ok(app.button('重新登录'))
})

test('a slow state snapshot from starting login cannot overwrite the account loaded by successful polling', async () => {
  let state = workState(), releaseOldState
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (state.login.state === 'waiting') return new Promise((resolve) => { releaseOldState = () => resolve(result) })
      return result
    }
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'attempt-one' }; return { login: state.login } }
    if (path === '/login/status') { state = { ...state, accounts: [{ id: 'a', label: '扫码成功的新账号' }], activeAccountId: 'a', login: { state: 'success' } }; return { login: state.login } }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => { releaseOldState?.(); app.unmount() }); await app.flush()
  const starting = app.button('添加豆包账号').props.onClick(); await app.flush()
  await app.tick()
  assert.match(app.text, /扫码成功的新账号/)
  releaseOldState?.(); await starting; await app.flush()
  assert.match(app.text, /扫码成功的新账号/)
  assert.equal(app.button('取消登录'), undefined)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('cancelling a login that already completed still refreshes its newly saved account', async () => {
  let state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/login/cancel') { state = { ...state, accounts: [{ id: 'a', label: '取消前已完成的账号' }], activeAccountId: 'a', login: { state: 'success' } }; return { login: state.login } }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.button('取消登录').props.onClick(); await app.flush()
  assert.match(app.text, /取消前已完成的账号/)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 2)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('a late successful refresh from a cancelled login cannot overwrite a restarted attempt', async () => {
  let state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }, finishOldRefresh, holdRefresh = false
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (holdRefresh) { holdRefresh = false; return new Promise((resolve) => { finishOldRefresh = () => resolve(result) }) }
      return result
    }
    if (path === '/login/status') { state.login = { state: 'success' }; holdRefresh = true; return { login: state.login } }
    if (path === '/login/cancel') { state.login = { state: 'cancelled', message: '已取消登录' }; return { login: state.login } }
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'attempt-two', message: '第二次扫码登录' }; return { login: state.login } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const polling = app.tick(); await app.flush()
  assert.equal(typeof finishOldRefresh, 'function')
  await app.button('取消登录').props.onClick(); await app.flush()
  await app.button('重新登录').props.onClick(); await app.flush()
  finishOldRefresh(); await polling
  assert.match(app.text, /第二次扫码登录/)
  assert.doesNotMatch(app.text, /豆包账号已连接/)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
})

test('a status response arriving during cancellation cannot restore a confirmed cancelled login', async () => {
  let state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }, finishStatus, finishCancel, finishRefresh, holdRefresh = false
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (holdRefresh) { holdRefresh = false; return new Promise((resolve) => { finishRefresh = () => resolve(result) }) }
      return result
    }
    if (path === '/login/status') return new Promise((resolve) => { finishStatus = () => { state.login = { state: 'success' }; holdRefresh = true; resolve({ login: state.login }) } })
    if (path === '/login/cancel') return new Promise((resolve) => { finishCancel = () => { state.login = { state: 'cancelled', message: '已取消登录' }; resolve({ login: state.login }) } })
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const polling = app.tick(); await app.flush()
  const cancelling = app.button('取消登录').props.onClick(); await app.flush()
  finishStatus(); await app.flush()
  assert.equal(typeof finishRefresh, 'function')
  finishCancel(); await cancelling; await app.flush()
  finishRefresh(); await polling
  assert.ok(app.button('重新登录'))
  assert.doesNotMatch(app.text, /豆包账号已连接/)
})

test('login polling recovers from a temporary status request failure', async () => {
  let calls = 0
  const state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/login/status') { if (++calls === 1) throw new Error('temporary status failure'); state.login = { state: 'success' }; return { login: state.login } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.tick()
  assert.ok(app.button('取消登录'))
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
  await app.tick()
  assert.equal(calls, 2)
  assert.match(app.text, /豆包账号已连接/)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('login refresh preserves edits made while its state response is pending and discard restores the fresh catalog', async () => {
  let state = loggedInModels([{ ...model }]), releaseRefresh
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (state.login.state === 'success') return new Promise((resolve) => { releaseRefresh = () => resolve(result) })
      return result
    }
    if (path === '/login/start') { state = { ...state, login: { state: 'waiting', startedAt: 'example' } }; return { ok: true, login: state.login } }
    if (path === '/login/status') {
      state = { ...state, accounts: [...state.accounts, { id: 'b', label: '新账号' }], activeAccountId: 'b', models: [{ ...model, maxTokens: 4096 }, { ...model, id: 'new', name: 'New model' }], login: { state: 'success' } }
      return { ok: true, login: state.login }
    }
    if (path === '/quota') return { ok: true, accountId: state.activeAccountId, quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  await app.button('添加豆包账号').props.onClick(); await app.flush()
  await app.clickTab('模型')
  const polling = app.tick()
  await app.flush()
  assert.equal(typeof releaseRefresh, 'function', 'the login state refresh must be in flight before editing')
  app.find((node) => node.props?.['aria-label'] === `上下文长度 — ${model.name}`).props.onChange({ target: { value: '81920' } })
  app.find((node) => node.props?.['aria-label'] === `启用 ${model.name}`).props.onChange({ target: { checked: false } })
  await app.flush()
  releaseRefresh(); await polling
  assert.equal(app.find((node) => node.props?.['aria-label'] === `上下文长度 — ${model.name}`).props.value, 81920)
  assert.equal(app.find((node) => node.props?.['aria-label'] === `启用 ${model.name}`).props.checked, false)
  assert.equal(app.button('保存模型配置').props.disabled, false)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 New model'), undefined, 'a refreshed catalog must not replace the current draft')
  await app.clickTab('账号')
  assert.match(app.text, /新账号/)
  await app.clickTab('模型')
  app.button('放弃修改').props.onClick(); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === `上下文长度 — ${model.name}`).props.value, model.contextWindow)
  assert.equal(app.find((node) => node.props?.['aria-label'] === `启用 ${model.name}`).props.checked, true)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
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
  assert.match(app.text, /22可用积分/)
  assert.doesNotMatch(app.text, /999,999/)
  app.unmount()
})

test('composer credit popover shows account balances, expiring points, refresh and account switching', async () => {
  let state = { ...workState(), accounts: [
    { id: 'a', label: '主账号', quota: { available: 13810.93, expiringSoon: 30.22, updatedAt: '2026-11-28T10:00:00.000Z' } },
    { id: 'b', label: '备用账号', quota: { available: 420, windows: [], updatedAt: '2026-11-28T10:00:00.000Z' } },
  ], activeAccountId: 'a' }
  let refreshCount = 0, openedSettings = 0
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { ok: true, accountId: state.activeAccountId, quota: structuredClone(state.accounts.find((account) => account.id === state.activeAccountId).quota) }
    if (path === '/quotas/refresh') { refreshCount++; return { ...structuredClone(state), errors: {} } }
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    throw new Error(path)
  }, null, (ui) => ui.ComposerAccountChip({ openSettings: () => { openedSettings++ } }))
  await app.flush()
  assert.match(app.text, /积分 13,810\.93/)
  app.find((node) => node.props?.['aria-haspopup'] === 'dialog').props.onClick()
  await app.flush()
  assert.match(app.text, /豆包账号与积分/)
  assert.match(app.text, /主账号/)
  assert.match(app.text, /备用账号/)
  assert.match(app.text, /30\.22 积分即将到期/)
  app.find((node) => node.props?.['aria-label'] === '刷新所有账号积分').props.onClick()
  await app.flush()
  assert.equal(refreshCount, 1)
  const alternate = app.find((node) => node.props?.title === '切换到备用账号')
  await alternate.props.onClick()
  await app.flush()
  assert.equal(state.activeAccountId, 'b')
  assert.match(app.text, /当前选用/)
  app.find((node) => node.props?.className === 'dbd-credit-manage').props.onClick()
  assert.equal(openedSettings, 1)
  app.unmount()
})

test('compact model cards preserve hidden work metadata and drafts across tab changes and saves', async () => {
  const state = { ...workState(), models: [
    { ...model, source: 'remote', badge: '新上线 0.80x · 小额免费', tools: false, reasoning: true, reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '8', name: '中', level: 8 }, { id: '5', name: '高', level: 5 }] },
    { ...model, id: 'plain', modelItemKey: 'plain', name: '普通模型', source: 'fallback' },
  ] }
  const original = structuredClone(state.models)
  let saved
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/models/save') { saved = JSON.parse(options.body); state.models = saved.models; return { ok: true } }
    throw new Error(path)
  })
  await app.flush(); await app.clickTab('模型')
  const card = () => app.find((node) => node.type === 'article' && node.props?.className === 'dbd-model' && node.props.key === model.id)
  const row = (className) => card().props.children.find((node) => node?.props?.className === className)
  const heading = row('dbd-model-heading')
  const controls = heading.props.children.find((node) => node?.props?.className === 'dbd-model-controls')
  assert.equal(app.textOf(controls), '图片开启思考')
  assert.match(app.textOf(heading), /Example新上线 0\.80x小额免费/)
  assert.match(app.textOf(row('dbd-model-meta')), /上下文预算 128K默认输出 8\.2K默认推理强度/)
  assert.equal(row('dbd-model-tools').props.children.some((node) => node?.props?.['aria-label'] === '测试模型 — Example'), true)
  assert.equal(heading.props.children.some((node) => node?.props?.['aria-label'] === '测试模型 — Example'), false)
  assert.equal(app.find((node) => node.type === 'details'), undefined)
  assert.equal(app.find((node) => node.type === 'input' && node.props?.type === 'number'), undefined)
  assert.equal(app.find((node) => node.props?.className === 'dbd-model-source'), undefined)
  assert.doesNotMatch(app.textOf(card()), /更多参数|最大输出 Tokens|思考模式|Harness 工具桥接|推理能力|移除模型|在线目录|兜底目录|手动添加|Key:/)
  assert.equal(app.textOf(modelSaveStatus(app)), '', 'an unchanged model configuration needs no synchronization message')
  const effort = () => app.find((node) => node.type === 'select' && node.props?.['aria-label'] === '默认推理强度 — Example')
  const context = () => app.find((node) => node.type === 'select' && node.props?.['aria-label'] === '上下文长度 — Example')
  const thinking = () => app.find((node) => node.props?.['aria-label'] === '开启思考 — Example')
  const images = app.find((node) => node.props?.['aria-label'] === '图片输入 — Example')
  const plainThinking = app.find((node) => node.props?.['aria-label'] === '开启思考 — 普通模型')
  assert.equal(images.props.checked, false); assert.equal(images.props.disabled, true)
  assert.equal(plainThinking.props.checked, false); assert.equal(plainThinking.props.disabled, true)
  assert.equal(thinking().props.checked, true, 'legacy auto thinking remains selected for a reasoning model')
  effort().props.onChange({ target: { value: '8' } })
  context().props.onChange({ target: { value: '81920' } })
  await app.flush()
  thinking().props.onChange({ target: { checked: false } }); await app.flush()
  assert.equal(thinking().props.checked, false)
  assert.equal(effort().props.disabled, true)
  assert.equal(effort().props.value, '8', 'turning thinking off preserves the selected effort')
  thinking().props.onChange({ target: { checked: true } }); await app.flush()
  assert.equal(thinking().props.checked, true)
  assert.equal(effort().props.disabled, false)
  const checkbox = () => app.find((node) => node.type === 'input' && node.props?.type === 'checkbox' && node.props['aria-label'] === '启用 Example')
  assert.equal(checkbox().props.checked, true)
  checkbox().props.onChange({ target: { checked: false } })
  await app.flush(); await app.clickTab('账号'); await app.clickTab('模型')
  assert.equal(checkbox().props.checked, false)
  assert.equal(effort().props.value, '8')
  assert.equal(context().props.value, 81920)
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(saved.models[0].modelItemKey, 'example')
  assert.equal(saved.models[0].mode, 'work')
  assert.equal(saved.models[0].enabled, false)
  assert.equal(saved.models[0].images, false)
  assert.equal(saved.models[0].defaultReasoningEffort, '8')
  assert.equal(saved.models[0].contextWindow, 81920)
  assert.equal(saved.models[0].thinking, 'enabled')
  for (const key of ['id', 'name', 'modelItemKey', 'mode', 'source', 'badge', 'maxTokens', 'reasoning', 'tools', 'reasoningLevels']) assert.deepEqual(saved.models[0][key], original[0][key], `hidden ${key} must survive a card edit`)
  assert.deepEqual(saved.models[1], original[1], 'a nonreasoning model retains its original capability and thinking metadata')
  app.unmount()
})

test('model save feedback remains beside the button, survives tab changes and locks duplicate submissions', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let finishSave, finishRefresh, submitted
  const app = pageHarness(async (path, options) => {
    if (path === '/state') {
      if (submitted) return new Promise((resolve) => { finishRefresh = resolve })
      return structuredClone(state)
    }
    assert.equal(path, '/models/save')
    submitted = JSON.parse(options.body).models
    await new Promise((resolve) => { finishSave = resolve })
    state.models = submitted
    return { ok: true }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.equal(modelSaveStatus(app).props['data-state'], 'idle')
  assert.equal(app.textOf(modelSaveStatus(app)), '')
  assert.equal(app.button('保存模型配置').props.disabled, true)
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush()
  const save = app.button('保存模型配置').props.onClick
  const pending = save()
  await save(); await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 1)
  assert.equal(modelSaveStatus(app).props['data-state'], 'saving')
  assert.equal(app.button('保存中…').props.disabled, true)
  assert.equal(app.button('放弃修改').props.disabled, true)
  finishSave(); await app.flush()
  assert.equal(typeof finishRefresh, 'function')
  assert.equal(modelSaveStatus(app).props['data-state'], 'saving', 'saving feedback must remain while the canonical state is loading')
  finishRefresh(structuredClone(state)); await pending; await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'success')
  assert.match(app.textOf(modelSaveStatus(app)), /工作模型配置已保存，已通知 Harness 更新列表。/)
  assert.equal(modelSaveStatus(app).props['data-dirty'], false)
  assert.equal(app.button('已保存').props.disabled, true)
  assert.equal(app.button('放弃修改').props.disabled, true)
  const dismiss = app.find((node) => node.props?.['aria-label'] === '关闭提示')
  if (dismiss) { dismiss.props.onClick(); await app.flush() }
  assert.equal(modelSaveStatus(app).props['data-state'], 'success', 'closing the top flash must not clear the save bar confirmation')
  await app.clickTab('账号'); await app.clickTab('模型')
  assert.equal(modelSaveStatus(app).props['data-state'], 'success')
  assert.equal(app.button('已保存').props.disabled, true)
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: true } })
  await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'idle')
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.doesNotMatch(app.textOf(modelSaveStatus(app)), /已保存/)
  assert.equal(app.button('保存模型配置').props.disabled, false)
})

test('failed model saves keep the draft and show a local error until a successful retry', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let saveCount = 0
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    assert.equal(path, '/models/save')
    if (++saveCount === 1) return Response.json({ ok: false, error: '配置文件暂时不可写' }, { status: 500 })
    state.models = JSON.parse(options.body).models
    return { ok: true }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'error')
  assert.match(app.textOf(modelSaveStatus(app)), /配置文件暂时不可写/)
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(state.models[0].enabled, true, 'a failed POST must not change the saved baseline')
  assert.equal(app.button('保存模型配置').props.disabled, false)
  assert.equal(app.button('放弃修改').props.disabled, false)
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(saveCount, 2)
  assert.equal(modelSaveStatus(app).props['data-state'], 'success')
  assert.doesNotMatch(app.textOf(modelSaveStatus(app)), /配置文件暂时不可写/)
  assert.equal(state.models[0].enabled, false)
  assert.equal(app.button('已保存').props.disabled, true)
})

test('a confirmed model save remains saved when the following state refresh fails and does not post twice', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let committed = false
  const app = pageHarness(async (path, options) => {
    if (path === '/state') {
      if (committed) return Response.json({ ok: false, error: '刷新接口暂时不可用' }, { status: 503 })
      return structuredClone(state)
    }
    assert.equal(path, '/models/save')
    state.models = JSON.parse(options.body).models
    committed = true
    return { ok: true }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'warning')
  assert.match(app.textOf(modelSaveStatus(app)), /配置已保存，但页面状态刷新失败。请重新加载页面确认。/)
  assert.match(app.textOf(modelSaveStatus(app)), /刷新接口暂时不可用/)
  assert.equal(modelSaveStatus(app).props['data-dirty'], false)
  assert.equal(app.button('已保存').props.disabled, true)
  assert.equal(app.button('放弃修改').props.disabled, true)
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 1)
  await app.clickTab('账号'); await app.clickTab('模型')
  assert.equal(modelSaveStatus(app).props['data-state'], 'warning')
  assert.equal(app.button('已保存').props.disabled, true)
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 1, 'a refresh failure or tab change must not automatically repeat the confirmed save')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: true } })
  await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'idle')
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.equal(app.button('保存模型配置').props.disabled, false)
})

test('invalid hidden output metadata is rejected in the save bar without sending a save request', async () => {
  const state = { ...workState(), models: [{ ...model, maxTokens: 0 }] }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.equal(app.find((node) => node.type === 'input' && node.props?.type === 'number'), undefined)
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'error')
  assert.match(app.textOf(modelSaveStatus(app)), /最大输出/)
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 0)
  assert.equal(app.button('保存模型配置').props.disabled, false)
})

test.each(['discard', 'discover'])('%s clears an earlier model save confirmation', async (action) => {
  const state = { ...workState(), accounts: [{ id: 'a', label: '主账号' }], models: [{ ...model }] }
  const app = modelPageHarness(state, (path, options) => {
    if (path === '/models/save') { state.models = JSON.parse(options.body).models; return { ok: true } }
    assert.equal(path, '/models/discover')
    return { ok: true, count: state.models.length }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  const checkbox = () => app.find((node) => node.props?.['aria-label'] === '启用 Example')
  checkbox().props.onChange({ target: { checked: false } }); await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'success')
  if (action === 'discard') {
    checkbox().props.onChange({ target: { checked: true } }); await app.flush()
    app.button('放弃修改').props.onClick()
  } else {
    await app.button('同步在线目录').props.onClick()
  }
  await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'idle')
  assert.doesNotMatch(app.textOf(modelSaveStatus(app)), /已保存/)
  assert.ok(app.button('保存模型配置'))
  assert.equal(modelSaveStatus(app).props['data-dirty'], false)
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 1)
})

test.each([{ checkinEnabled: false, autoCheckin: false }, { checkinEnabled: true, autoCheckin: true }, { autoCheckin: true }])('settings expose no check-in actions with legacy flags %j', async (flags) => {
  assert.doesNotMatch(source, /(?:request|run)\(['"]\/checkin/)
  const state = { ...workState(), ...flags, models: [{ ...model }], accounts: [
    { id: 'a', label: '主账号', quota: { available: 20, windows: [] }, checkin: { status: 'success', date: '2026-11-29', reward: 20 } },
    { id: 'b', label: '备用账号', quota: { available: 40, windows: [] } },
  ], activeAccountId: 'a' }
  if (!Object.hasOwn(flags, 'checkinEnabled')) delete state.checkinEnabled
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: state.activeAccountId, quota: state.accounts.find((account) => account.id === state.activeAccountId).quota }
    if (path === '/quota/refresh') { state.accounts[0].quota.available = 77; return { ok: true, accountId: 'a', quota: state.accounts[0].quota } }
    if (path === '/accounts/check') return { ok: true, checks: [] }
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    throw new Error(path)
  })
  await app.flush()
  assert.doesNotMatch(app.text, /签到/)
  assert.equal(app.find((node) => typeof node.props?.onClick === 'function' && /签到/.test(app.textOf(node))), undefined)
  assert.equal(app.find((node) => node.type === 'input' && /签到/.test(node.props?.['aria-label'] || '')), undefined)
  assert.ok(app.button('导入账号')); assert.ok(app.button('导出全部'))
  await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush(); await app.clickTab('账号')
  await app.button('刷新额度').props.onClick(); await app.flush()
  assert.match(app.text, /77可用积分/)
  await app.button('检查全部').props.onClick(); await app.flush()
  await app.button('切换').props.onClick(); await app.flush()
  assert.equal(state.activeAccountId, 'b')
  assert.match(app.text, /40可用积分/)
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 0)
  app.unmount()
})

test('composer keeps quota refresh, account switching and settings while suppressing all check-in actions and prompts', async () => {
  const state = { ...workState(), checkinEnabled: true, autoCheckin: true, accounts: [
    { id: 'a', label: '主账号', quota: { available: 20, windows: [] } },
    { id: 'b', label: '备用账号', quota: { available: 40, windows: [] }, checkin: { date: '2026-11-29', status: 'error', message: '今日未签到' } },
  ], activeAccountId: 'a' }
  let openedSettings = 0
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: state.activeAccountId, quota: state.accounts.find((account) => account.id === state.activeAccountId).quota }
    if (path === '/quotas/refresh') { state.accounts[0].quota.available = 33; return { ...structuredClone(state), errors: {} } }
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    throw new Error(path)
  }, null, (ui) => ui.ComposerAccountChip({ openSettings: () => { openedSettings++ } }))
  await app.flush()
  app.find((node) => node.props?.['aria-haspopup'] === 'dialog').props.onClick(); await app.flush()
  assert.doesNotMatch(app.text, /签到/)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '一键签到所有账号'), undefined)
  await app.find((node) => node.props?.['aria-label'] === '刷新所有账号积分').props.onClick(); await app.flush()
  assert.match(app.text, /积分 33/)
  await app.find((node) => node.props?.title === '切换到备用账号').props.onClick(); await app.flush()
  assert.match(app.text, /积分 40/)
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  await poll.fn(); await app.flush()
  assert.doesNotMatch(app.text, /签到/)
  app.find((node) => node.props?.className === 'dbd-credit-manage').props.onClick()
  assert.equal(openedSettings, 1)
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 0)
  app.unmount()
})

test.each(['quota refresh', 'account rename', 'account import', 'model test', 'activity refresh'].flatMap((action) => ['none', 'existing', 'pending'].map((draft) => ({ action, draft }))))('$action state refresh adopts remote models with $draft local draft', async ({ action, draft }) => {
  const state = loggedInModels([{ ...model }, { ...model, id: 'second', name: 'Second' }])
  let holdRefresh = false, finishRefresh
  const response = () => ({ ...structuredClone(state), added: 1, updated: 0, failed: 0, results: [] })
  const app = pageHarness(async (path) => {
    if (path === '/state' || path === '/accounts/import-file') {
      if (holdRefresh) return new Promise((resolve) => { finishRefresh = () => { holdRefresh = false; resolve(response()) } })
      return response()
    }
    if (path === '/quota' || path === '/quota/refresh') return { accountId: 'a', quota: { windows: [] } }
    if (path === '/accounts/save') return { ok: true }
    if (path === '/models/test') return { ok: true, latencyMs: 5 }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  const editDraft = () => app.find((node) => node.props?.['aria-label'] === '启用 Second').props.onChange({ target: { checked: false } })
  if (draft === 'existing') { editDraft(); await app.flush() }
  state.models = [{ ...model, enabled: false, contextWindow: 81920 }, { ...model, id: 'second', name: 'Second' }, { ...model, id: 'new', name: 'New model' }]
  holdRefresh = true
  const pending = (async () => {
    if (action === 'model test') return modelTestButton(app, 'Example').props.onClick()
    if (action === 'activity refresh') { await app.clickTab('活动记录'); return app.button('刷新').props.onClick() }
    await app.clickTab('账号')
    if (action === 'quota refresh') return app.button('刷新额度').props.onClick()
    if (action === 'account rename') {
      app.button('重命名').props.onClick(); await app.flush()
      return app.find((node) => node.type?.name === 'AccountForm').props.onSave({ id: 'a', label: '新名称' }, assert.fail)
    }
    const target = { files: [accountBackupFile(accountBackupFixture())], value: 'fixture.json' }
    return accountBackupInput(app).props.onChange({ target, currentTarget: target })
  })()
  await app.flush(); await app.flush(); await app.flush()
  assert.equal(typeof finishRefresh, 'function', 'the state response must remain pending while local edits are considered')
  if (draft === 'pending') { await app.clickTab('模型'); editDraft(); await app.flush() }
  finishRefresh(); await pending; await app.flush(); await app.clickTab('模型')
  const assertCatalog = () => {
    assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, draft !== 'none')
    assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Second').props.checked, draft === 'none')
    assert.equal(!!app.find((node) => node.props?.['aria-label'] === '启用 New model'), draft === 'none')
    assert.equal(app.button('保存模型配置').props.disabled, draft === 'none')
  }
  assertCatalog()
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  await poll.fn(); await app.flush(); assertCatalog()
  if (draft !== 'none') {
    app.button('放弃修改').props.onClick(); await app.flush()
    assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
    assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'))
    assert.equal(app.button('保存模型配置').props.disabled, true)
  }
})

test('background state polling adopts updated models when there is no local draft', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  const app = pageHarness(async (path) => {
    assert.equal(path, '/state')
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.equal(app.button('保存模型配置').props.disabled, true)
  state.models = [{ ...model, enabled: false, maxTokens: 4096 }, { ...model, id: 'new', name: 'New model' }]
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  await poll.fn(); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
  assert.equal(app.button('放弃修改').props.disabled, true)
})

test('background state polling preserves a draft edited while its response is pending', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let resolveRefresh, stalled = false
  const app = pageHarness(async (path) => {
    assert.equal(path, '/state')
    if (stalled) return new Promise((resolve) => { resolveRefresh = resolve })
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  stalled = true
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  const pending = poll.fn(); await app.flush()
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  state.models = [{ ...model, maxTokens: 4096 }, { ...model, id: 'new', name: 'New model' }]
  resolveRefresh(structuredClone(state)); await pending; await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 New model'), undefined)
  assert.equal(app.button('保存模型配置').props.disabled, false)
  app.button('放弃修改').props.onClick(); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, true)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
})

test('background state polling never resumes legacy auto check-in, preserves model drafts and aborts reads on unmount', async () => {
  const state = { ...workState(), autoCheckin: true, models: [{ ...model }], accounts: [{ id: 'a', label: '主账号', quota: { available: 20, windows: [] } }], activeAccountId: 'a' }
  let stalled = false, signal, finish
  const app = pageHarness(async (path, options) => {
    if (path === '/state' && stalled) { signal = options.signal; return new Promise((resolve) => { finish = resolve }) }
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: state.accounts[0].quota }
    throw new Error(path)
  })
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  state.accounts[0].quota.available = 99
  state.accounts[0].checkin = { date: '2026-11-29', status: 'success', reward: 20 }
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  assert.ok(poll)
  await poll.fn(); await app.flush(); await app.clickTab('账号')
  assert.match(app.text, /99可用积分/)
  assert.doesNotMatch(app.text, /签到/)
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  stalled = true
  const pending = poll.fn(); await app.flush()
  assert.equal(signal.aborted, false)
  app.unmount()
  assert.equal(signal.aborted, true)
  assert.equal(app.timers.size, 0)
  finish(structuredClone(state)); await pending
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 0)
})

test.each(['idle', 'starting', 'waiting'])('account pages omit native desktop reading and never request it while login is %s', async (loginState) => {
  const app = modelPageHarness({ ...workState(), login: { state: loginState } })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.button('从豆包客户端读取'), undefined)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '本机豆包登录'), undefined)
  assert.ok(app.button('添加豆包账号'))
  assert.ok(app.button('导入账号'))
  assert.ok(app.button('导出全部'))
  for (const tab of ['模型', '活动记录', '诊断', '账号']) await app.clickTab(tab)
  assert.equal(app.button('从豆包客户端读取'), undefined)
  assert.equal(app.requests.some((call) => call.path.startsWith('/login/local/')), false)
})
test('historical locally sourced accounts remain visible and manageable after native reading is removed', async () => {
  const account = { id: 'historical-local', label: '历史客户端账号', source: 'local', sessionHint: '已保存' }
  const state = { ...workState(), accounts: [account, { id: 'browser', label: '浏览器账号', source: 'browser' }], activeAccountId: 'browser' }
  const app = modelPageHarness(state, (path, options) => {
    const data = JSON.parse(options.body)
    if (path === '/accounts/activate') { assert.equal(data.id, account.id); state.activeAccountId = account.id; return { ok: true } }
    if (path === '/accounts/remove') { assert.equal(data.id, account.id); state.accounts = state.accounts.filter((row) => row.id !== account.id); state.activeAccountId = 'browser'; return { ok: true } }
    assert.fail(`unexpected ${path}`)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.match(app.text, /历史客户端账号|本机读取/)
  assert.equal(app.button('从豆包客户端读取'), undefined)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '导出账号 历史客户端账号'))
  app.button('重命名').props.onClick(); await app.flush()
  const form = app.find((node) => node.type?.name === 'AccountForm')
  assert.equal(form.props.account.id, account.id)
  form.props.onClose(); await app.flush()
  await app.button('切换').props.onClick(); await app.flush()
  assert.equal(state.activeAccountId, account.id)
  await app.find((node) => node.props?.['aria-label'] === '移除账号 历史客户端账号').props.onClick(); await app.flush()
  assert.equal(state.accounts.some((row) => row.id === account.id), false)
  assert.doesNotMatch(app.text, /历史客户端账号/)
  assert.equal(app.requests.some((call) => call.path.startsWith('/login/local/')), false)
})
