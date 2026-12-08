import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { parseModels } from '../src/doubao/protocol.js'
import type { DoubaoClient } from '../src/doubao/client.js'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import { validateModels } from '../src/validation.js'
import type { ModelConfig } from '../src/types.js'

const pro: ModelConfig = { id: '5', modelItemKey: '5', name: '豆包 2.1 Pro', enabled: true, mode: 'work', source: 'remote', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
const lite: ModelConfig = { ...pro, id: 'lite', modelItemKey: 'seed-lite-7b', name: '豆包 2.1 Lite' }
function fixture(t: TestContext, models: ModelConfig[]) {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-subscription-'))
  const store = new DockStore(dir)
  store.saveSession({ cookie: 'sessionid=subscription-fixture', userAgent: 'Offline', capturedAt: new Date().toISOString() }, { userId: 'subscriber-fixture' }, '账号', 'browser')
  const service = new DockService({ store, createClient: () => ({ listModels: async () => models }) as unknown as DoubaoClient })
  t.onTestFinished(async () => { await service.dispose(); rmSync(dir, { recursive: true, force: true }) })
  return { store, service }
}

test('catalog marks the known Doubao 2.1 Pro requirement without inventing account eligibility', () => {
  const models = parseModels({ data: { entry_list: [{ active_switch_conf: { menu_conf: { item_list: [
    { model_item_key: '5', name: '豆包 2.1 Pro', default_mode: '3', tag_list: [{ text: '0.65x' }] },
    { model_item_key: 'other-pro', name: '其他 Pro', default_mode: '3' },
    { model_item_key: 'future-pro', name: '豆包 3 Pro', default_mode: '3' },
  ] } } }] } })
  assert.equal(models[0].subscriptionRequired, true)
  assert.equal(models[0].badge, '0.65x')
  assert.equal(models[1].subscriptionRequired, undefined)
  assert.equal(models[2].subscriptionRequired, undefined)
  assert.ok(models.every(model => !Object.hasOwn(model, 'subscriptionActive')))
})

test('first sync leaves subscription models opt-in and gives Seedream a non-subscription carrier', async t => {
  const { store, service } = fixture(t, [pro, lite])
  await service.dispatch('POST', '/models/discover', {})
  const catalog = service.getModels()
  assert.equal(catalog.find(row => row.id === pro.id)?.enabled, false)
  assert.equal(catalog.find(row => row.id === pro.id)?.subscriptionRequired, true)
  assert.equal(catalog.find(row => row.id === lite.id)?.enabled, true)
  assert.equal(catalog.find(row => row.id === 'image-gen')?.modelItemKey, lite.modelItemKey)
  assert.equal(catalog.find(row => row.id === 'image-gen')?.subscriptionRequired, undefined)
  assert.equal(new DockStore(store.directory).snapshot().models.find(row => row.id === pro.id)?.subscriptionRequired, true)

  await service.dispatch('POST', '/models/save', { expectedRevision: service.state().modelRevision, models: catalog.map(row => row.id === pro.id ? { ...row, enabled: true } : row) })
  await service.dispatch('POST', '/models/discover', {})
  assert.equal(service.getModels().find(row => row.id === pro.id)?.enabled, true, 'an existing explicit subscriber selection must survive sync')
  assert.equal(service.getModels().find(row => row.id === 'image-gen')?.modelItemKey, lite.modelItemKey)
})

test('a subscription-only catalog does not advertise the Seedream alias as unrestricted', async t => {
  const { service } = fixture(t, [pro])
  await service.dispatch('POST', '/models/discover', {})
  const image = service.getModels().find(row => row.id === 'image-gen')
  assert.equal(image?.modelItemKey, pro.modelItemKey)
  assert.equal(image?.subscriptionRequired, true)
  assert.equal(image?.enabled, false)
})

test('a new non-subscription image carrier clears the old requirement while retaining the explicit switch', async t => {
  const models = [pro]
  const { service } = fixture(t, models)
  await service.dispatch('POST', '/models/discover', {})
  await service.dispatch('POST', '/models/save', { expectedRevision: service.state().modelRevision, models: service.getModels().map(row => row.id === 'image-gen' ? { ...row, enabled: true } : row) })
  models.push(lite)
  await service.dispatch('POST', '/models/discover', {})
  const image = service.getModels().find(row => row.id === 'image-gen')
  assert.equal(image?.modelItemKey, lite.modelItemKey)
  assert.equal(image?.subscriptionRequired, undefined)
  assert.equal(image?.enabled, true)
})

test('legacy model settings retain the subscription warning through validation and cannot clear it with false', () => {
  assert.equal(validateModels([pro])[0].subscriptionRequired, true)
  assert.equal(validateModels([{ ...pro, subscriptionRequired: false }])[0].subscriptionRequired, true)
  assert.throws(() => validateModels([{ ...pro, subscriptionRequired: 'false' }]), /订阅要求必须为布尔值/)
})
