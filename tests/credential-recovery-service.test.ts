import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DockStore } from '../src/store.js'
import { DockService } from '../src/service.js'
import type { DoubaoClient } from '../src/doubao/client.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=recovery-fixture-secret', userAgent: 'Recovery Agent', capturedAt: '2026-12-06T00:00:00.000Z' }
const model: ModelConfig = { id: '9', modelItemKey: '9', name: 'Work', enabled: true, mode: 'work', source: 'remote', contextWindow: 128000, maxTokens: 8192, images: false, tools: true, reasoning: false, thinking: 'disabled' }

test('credential recovery reaches service state and diagnostics without credentials or identity', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-recovery-api-'))
  const before = new DockStore(directory)
  const saved = before.saveSession(session, { userId: 'private-recovery-identity' }, 'Recover this account', 'manual')
  before.mutate(draft => { draft.models = [model] })
  const raw = JSON.parse(readFileSync(before.file, 'utf8'))
  raw.accounts[0].session = { sealed: 'aes:AAAA' }
  writeFileSync(before.file, JSON.stringify(raw))
  const store = new DockStore(directory), service = new DockService({ store, checkinStatusBrowser: async () => ({ status: 'pending' }) })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  const state = service.state(), diagnostics = service.diagnostics()
  assert.equal(state.credentialRecovery?.accountCount, 1)
  assert.equal(state.credentialRecovery?.pendingBackup, false)
  assert.deepEqual(state.credentialRecovery?.accounts, [{ id: saved.id, label: 'Recover this account' }])
  assert.equal(diagnostics.report.credentialRecovery?.accountCount, 1)
  assert.doesNotMatch(JSON.stringify(state) + JSON.stringify(diagnostics), /recovery-fixture-secret|private-recovery-identity|Recovery Agent|aes:AAAA/)
  assert.deepEqual(service.getModels(), [model])
  const login = await service.dispatch('GET', '/login/status')
  assert.equal((login.login as { state: string }).state, 'idle')
  store.saveSession(session, { userId: 'private-recovery-identity' }, undefined, 'manual')
  assert.equal(store.account()?.id, saved.id)
  assert.equal(service.state().credentialRecovery, undefined)
})

test('catalog refresh keeps the image alias independent of its text carrier and disabled state', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-image-catalog-')), store = new DockStore(directory)
  store.saveSession(session, { userId: 'catalog-user' }, 'Offline', 'manual')
  const service = new DockService({ store, checkinStatusBrowser: async () => ({ status: 'pending' }), createClient: () => ({ listModels: async () => [model] }) as unknown as DoubaoClient })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  await service.dispatch('POST', '/models/discover', {})
  const image = service.getModels().find(item => item.id === 'image-gen')
  assert.ok(image)
  store.mutate(draft => { draft.models = [{ ...image, enabled: false }, { ...model, tools: true, enabled: true }] })
  await service.dispatch('POST', '/models/discover', {})
  const catalog = service.getModels()
  assert.equal(catalog.filter(item => item.id === 'image-gen').length, 1)
  assert.equal(catalog.find(item => item.id === 'image-gen')?.enabled, false)
  assert.equal(catalog.find(item => item.id === model.id)?.enabled, true)
  assert.equal(catalog.find(item => item.id === model.id)?.tools, true)
  assert.equal(catalog.find(item => item.id === 'image-gen')?.tools, false)
})
