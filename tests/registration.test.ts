import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { test } from 'vitest'
import { apply, Config, inject, name } from '../src/index.js'
import { ROUTES } from '../src/http.js'
import { ROUTE_PREFIX } from '../src/service.js'
import type { ModelConfig } from '../src/types.js'

type Context = Parameters<typeof apply>[0]
type RegisteredRoute = { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }

function fixture(entryId?: string) {
  const home = mkdtempSync(join(tmpdir(), 'doubao-registration-'))
  const previous = process.env.DOUBAO_DOCK_HOME
  const adapters: Array<{ providers: string[]; adapter: unknown }> = []
  const directories: unknown[][] = []
  const discoveries: Array<{ namespace: string; discover: () => Promise<unknown[]> }> = []
  const routes: RegisteredRoute[] = []
  const requestedServices: string[][] = []
  const cleanups: Array<() => unknown> = []
  const events: Array<[string, string]> = []
  let registrationsReleased = 0
  const disposable = () => () => { registrationsReleased++ }
  const effect = (callback: () => unknown) => {
    const result = callback()
    if (typeof result === 'function') cleanups.push(result as () => unknown)
    return result
  }
  const ctx: Context = {
    ...(entryId === undefined ? {} : { fiber: { entry: { options: { id: entryId } } } }),
    effect,
    llm: {
      registerAdapter(providers, adapter) { adapters.push({ providers, adapter }); return disposable() },
      registerConfigurableProviders(entries) { directories.push(entries); return disposable() },
      registerModelDiscovery(namespace, discover) { discoveries.push({ namespace, discover }); return disposable() },
    },
    get() { return undefined },
    emit(event, provider) { events.push([event, provider]) },
    inject(services, callback) {
      requestedServices.push(services)
      callback({
        effect,
        webServer: {
          register(route) { routes.push(route); return disposable() },
        },
      })
    },
  }
  return {
    home, ctx, adapters, directories, discoveries, routes, requestedServices, events,
    activate(config: { enabled?: boolean } = {}) {
      process.env.DOUBAO_DOCK_HOME = home
      try { return apply(ctx, config) }
      finally {
        if (previous === undefined) delete process.env.DOUBAO_DOCK_HOME
        else process.env.DOUBAO_DOCK_HOME = previous
      }
    },
    request(path: string, body: unknown): Promise<Record<string, unknown>> {
      const route = routes.find(route => route.path === ROUTE_PREFIX + path)
      assert.ok(route, `route ${path} must be registered`)
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: 'POST', url: ROUTE_PREFIX + path,
        headers: { 'content-type': 'application/json', host: 'localhost' },
      }) as IncomingMessage
      return new Promise((resolve, reject) => {
        const res = {
          statusCode: 200,
          setHeader() {},
          end(body: string) {
            try {
              const result = JSON.parse(body) as Record<string, unknown>
              assert.equal(res.statusCode, 200, String(result.error ?? 'HTTP request failed'))
              resolve(result)
            } catch (error) { reject(error) }
          },
        }
        try { route.handler(req, res as unknown as ServerResponse) }
        catch (error) { reject(error) }
      })
    },
    released: () => registrationsReleased,
    dispose() {
      for (const cleanup of cleanups.reverse()) cleanup()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test('package identity and Config expose an enabled-by-default native plugin', () => {
  assert.equal(name, 'dsh-doubao-dock')
  assert.deepEqual(inject, ['llm'])
  assert.equal(typeof apply, 'function')
  assert.equal(Config({}).enabled, true)
  assert.equal(Config({ enabled: false }).enabled, false)
})

test('activation returns a valid void Cordis effect and installs the adapter, directory and discovery', () => {
  const f = fixture()
  try {
    // Real Cordis rejects a plain service instance as "Invalid effect" and rolls routes back.
    assert.equal(f.activate(), undefined)
    assert.equal(f.adapters.length, 1)
    assert.deepEqual(f.adapters[0]?.providers, ['doubao'])
    assert.equal(typeof (f.adapters[0]?.adapter as { prepareCall?: unknown }).prepareCall, 'function')
    assert.equal(f.directories.length, 1)
    assert.equal(f.directories[0]?.length, 1)
    const directory = f.directories[0]?.[0] as Record<string, unknown>
    assert.equal(directory.provider, 'doubao')
    assert.equal(directory.displayName, '豆包工作 · Doubao Work')
    assert.equal(directory.settingsNs, name)
    assert.deepEqual(directory.settingsPath, [])
    assert.equal(directory.declared, false)
    assert.equal(f.discoveries.length, 1)
    assert.equal(f.discoveries[0]?.namespace, name)
    assert.deepEqual(f.requestedServices, [['webServer']])
  } finally { f.dispose() }
})

test('settings namespaces follow the loader entry id and safely fall back when empty', () => {
  for (const entryId of ['custom-doubao-row', '', undefined]) {
    const f = fixture(entryId)
    try {
      f.activate()
      const expected = entryId || name
      assert.equal((f.directories[0]?.[0] as { settingsNs: string }).settingsNs, expected)
      assert.equal(f.discoveries[0]?.namespace, expected)
    } finally { f.dispose() }
  }
})

test('enabled false installs no effects, routes or services and does not write config', () => {
  const f = fixture()
  try {
    assert.equal(f.activate({ enabled: false }), undefined)
    assert.equal(f.adapters.length + f.directories.length + f.discoveries.length + f.routes.length, 0)
    assert.equal(f.requestedServices.length, 0)
    assert.equal(existsSync(join(f.home, 'state.json')), false)
  } finally { f.dispose() }
})

test('every HTTP path is exact, unique and scoped to the plugin prefix', () => {
  const f = fixture()
  try {
    f.activate()
    assert.deepEqual(f.routes.map(route => route.path).sort(), ROUTES.map(path => ROUTE_PREFIX + path).sort())
    assert.equal(new Set(f.routes.map(route => route.path)).size, ROUTES.length)
    for (const route of f.routes) {
      assert.equal(route.kind, 'exact')
      assert.equal(typeof route.handler, 'function')
    }
    f.dispose()
    assert.equal(f.released(), ROUTES.length + 3)
  } finally { rmSync(f.home, { recursive: true, force: true }) }
})

test('registered discovery reads the current catalog without gateway access', async () => {
  const f = fixture()
  try {
    assert.equal(f.activate(), undefined)
    const discover = f.discoveries[0]?.discover
    assert.ok(discover)
    assert.deepEqual(await discover(), [])
    const model: ModelConfig = {
      id: 'work-test-fixture', name: 'Test model', modelItemKey:'5',mode:'work',source:'manual', enabled: true,
      contextWindow: 81920, maxTokens: 4096, images: false,
      reasoning: false, tools: true, thinking: 'auto', badge: '限时优惠 0.01x',
    }
    await f.request('/models/save', { models: [model] })
    assert.deepEqual(await discover(), [{
      id: model.id, name: model.name, contextWindow: model.contextWindow,
      maxTokens: model.maxTokens, inputModalities: ['text'],
    }])
    const adapter = f.adapters[0]?.adapter as { listModels(provider: string): Promise<Record<string, unknown>[]> }
    const [listed] = await adapter.listModels('doubao')
    assert.equal(listed.id, model.id)
    assert.equal(listed.name, model.name)
    assert.equal(listed.description, model.badge)
    assert.deepEqual(listed.badge, { text: model.badge, tone: 'info' })
    await f.request('/models/save', { models: [] })
    assert.deepEqual(await discover(), [])
  } finally { f.dispose() }
})
