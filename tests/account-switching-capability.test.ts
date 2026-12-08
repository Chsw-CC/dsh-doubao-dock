import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { DoubaoClient } from '../src/doubao/client.js'

const session = { cookie: 'sessionid=account-capability-fixture', userAgent: 'Offline Browser', capturedAt: '2026-12-07T00:00:00.000Z' }
test('the production bridge disables effective failover without erasing the saved preference or relaxing identity checks', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-switching-capability-')), store = new DockStore(directory)
  const first = store.saveSession(session, { userId: 'first' }, 'First', 'manual')
  const second = store.saveSession({ ...session, cookie: 'sessionid=second-capability-fixture' }, { userId: 'second' }, 'Second', 'manual')
  store.mutate(state => { state.activeAccountId = first.id; state.autoSwitch = true; state.accountPoolIds = [second.id] })
  const service = new DockService({ store })
  t.onTestFinished(async () => { await service.dispose(); rmSync(directory, { recursive: true, force: true }) })
  assert.equal(service.state().autoSwitch, false)
  assert.equal(service.state().accountSwitchSupported, false)
  assert.equal(service.diagnostics().report.autoSwitch, false)
  assert.equal(service.diagnostics().report.accountSwitchSupported, false)
  assert.equal(service.bindAccountPool().resolve()?.id, first.id, 'saved pool members cannot reroute production calls')
  const before = store.snapshot()
  await assert.rejects(service.dispatch('POST', '/accounts/auto-switch', { enabled: true }), (error: { status?: number; code?: string }) => error.status === 409 && error.code === 'ACCOUNT_SWITCH_UNSUPPORTED')
  assert.deepEqual(store.snapshot(), before)
  assert.equal(new DockStore(directory).snapshot('autoSwitch').autoSwitch, true, 'reading capability preserves the existing preference')
  const isolated = new DockService({ store, accountSwitchSupported: true, createClient: () => ({}) as DoubaoClient })
  try {
    assert.equal(isolated.state().accountSwitchSupported, true)
    assert.equal(isolated.state().autoSwitch, true)
    assert.equal(isolated.bindAccountPool().resolve()?.id, second.id)
  } finally { await isolated.dispose() }
  await service.dispatch('POST', '/accounts/auto-switch', { enabled: false })
  assert.equal(store.snapshot('autoSwitch').autoSwitch, false, 'the user can still explicitly disable a saved preference')
})
