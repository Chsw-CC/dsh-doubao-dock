/** Run: node --import tsx scripts/bench-store.ts [baseline-ref=dc0edcb] */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DockStore } from '../src/store.js'

const root = fileURLToPath(new URL('../', import.meta.url)), output = join(root, 'test-results/performance')
mkdirSync(output, { recursive: true })
const temporary = mkdtempSync(join(output, '.store-')), ref = process.argv[2] ?? 'dc0edcbb66d19dcbc8d3f404c915e473ae40f231'
const revision = execFileSync('git', ['rev-parse', '--verify', ref], { cwd: root, encoding: 'utf8' }).trim()
const baselineSource = execFileSync('git', ['show', `${revision}:src/store.ts`], { cwd: root, encoding: 'utf8' })
const baselineFile = join(temporary, 'baseline.mts')
writeFileSync(baselineFile, baselineSource.replace(/(['"])\.\/([^'"]+)\.js\1/gu,
  (_match, quote: string, path: string) => `${quote}${pathToFileURL(join(root, 'src', `${path}.ts`)).href}${quote}`))
try {
  const beforeModule = await import(pathToFileURL(baselineFile).href) as { DockStore: typeof DockStore }
  const seedStore = new beforeModule.DockStore(temporary)
  const now = new Date().toISOString()
  seedStore.mutate(state => {
    state.accounts = Array.from({ length: 50 }, (_, index) => ({
      id: `offline-${index}`, label: `测试账号${index}`, source: 'manual', createdAt: now, identity: { userId: `user-${index}` },
      session: { cookie: `sessionid=${'x'.repeat(32000)}`, userAgent: 'Offline Browser', capturedAt: now },
    }))
    state.activeAccountId = state.accounts[0].id
    state.models = [{ id: 'offline-model', name: '测试模型', modelItemKey: 'offline-model', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }]
    state.activities = Array.from({ length: 200 }, (_, index) => ({
      id: `activity-${index}`, time: now, action: 'connection.check', status: 'success', detail: 'x'.repeat(500),
      items: Array.from({ length: 4 }, () => ({ outcome: 'success', detail: 'x'.repeat(500) })),
    }))
  })
  const before = new beforeModule.DockStore(temporary), after = new DockStore(temporary)
  assert.deepEqual(after.snapshot('models').models, before.snapshot().models)
  const iterations = 1000, runs = 7, samples = { before: [] as number[], after: [] as number[] }
  let checksum = 0
  const measure = (read: () => unknown[]) => {
    const start = performance.now()
    for (let index = 0; index < iterations; index++) checksum += read().length
    return performance.now() - start
  }
  const full = () => before.snapshot().models, selected = () => after.snapshot('models').models
  measure(full); measure(selected)
  for (let run = 0; run < runs; run++) {
    if (run % 2) { samples.after.push(measure(selected)); samples.before.push(measure(full)) }
    else { samples.before.push(measure(full)); samples.after.push(measure(selected)) }
  }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  const beforeMs = median(samples.before), afterMs = median(samples.after)
  const result = {
    scenario: 'getModels selective snapshot', timestamp: new Date().toISOString(), node: process.version, platform: process.platform, cpu: cpus()[0]?.model,
    baselineRevision: revision, baselineSourceSha256: createHash('sha256').update(baselineSource).digest('hex'),
    currentSourceSha256: createHash('sha256').update(readFileSync(join(root, 'src/store.ts'))).digest('hex'),
    accounts: 50, activities: 200, stateBytes: Buffer.byteLength(readFileSync(seedStore.file)), iterations, runs,
    methodology: 'One warm-up, seven alternating batches, median wall time; identical models returned. Measures local reads, not network or model generation.',
    beforeMs, afterMs, speedup: beforeMs / afterMs, samplesMs: samples, checksum,
  }
  const destination = join(output, 'store.json')
  writeFileSync(destination, JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
} finally { rmSync(temporary, { recursive: true, force: true }) }
