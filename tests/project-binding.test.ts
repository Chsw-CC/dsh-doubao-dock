import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'

test('project binding trims valid numeric ids and ignores invalid settings', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-dock-project-'))
  const configured = new DockService({ store: new DockStore(directory), projectId: ' 38437326922973186 ', projectName: ' dsh-connect-doubao-plus ' })
  try {
    assert.deepEqual(configured.project(), { projectId: '38437326922973186', projectName: 'dsh-connect-doubao-plus' })
  } finally { await configured.dispose() }
  for (const projectId of ['', '  ', 'project-1', '1'.repeat(33), '../1']) {
    const service = new DockService({ store: new DockStore(directory), projectId })
    try { assert.equal(service.project(), undefined) } finally { await service.dispose() }
  }
})
