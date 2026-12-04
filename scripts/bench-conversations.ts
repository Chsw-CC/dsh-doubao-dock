/** Run with: node --import tsx scripts/bench-conversations.ts [baseline-ref=dc0edcb] */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FileConversationStore, MemoryConversationStore, type ConversationStore } from '../src/conversations.js'
import type { Account } from '../src/types.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = join(root, 'test-results/performance')
mkdirSync(output, { recursive: true })
const temporary = mkdtempSync(join(output, '.conversations-'))
const baselineRef = process.argv[2] ?? 'dc0edcbb66d19dcbc8d3f404c915e473ae40f231'
const revision = execFileSync('git', ['rev-parse', '--verify', baselineRef], { cwd: root, encoding: 'utf8' }).trim()
const baselineSource = execFileSync('git', ['show', `${revision}:src/conversations.ts`], { cwd: root, encoding: 'utf8' })
const baselineFile = join(temporary, 'baseline.mts')
writeFileSync(baselineFile, baselineSource.replace(/(['"])\.\/([^'"]+)\.js\1/gu,
  (_match, quote: string, path: string) => `${quote}${pathToFileURL(join(root, 'src', `${path}.ts`)).href}${quote}`))

const account: Account = { id: 'benchmark-account', label: 'Offline benchmark', identity: { userId: 'benchmark-user' }, source: 'manual', createdAt: '2026-12-04', session: { cookie: 'offline', userAgent: 'offline', capturedAt: '2026-12-04' } }
const runs = 7
const median = (samples: number[]) => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]
const digest = (source: string) => createHash('sha256').update(source).digest('hex')
const results: Array<Record<string, unknown>> = []

try {
  const baseline = await import(pathToFileURL(baselineFile).href) as typeof import('../src/conversations.js')
  for (const kind of ['memory', 'file'] as const) {
    for (const changed of [true, false]) {
    for (const count of [1, 64, 1024, 4096]) {
      const rows = Array.from({ length: count }, (_, index) => ({ sessionId: `session-${index}`, accountId: account.id, userId: account.identity!.userId, conversation: { conversationId: `conversation-${index}`, messageIndex: 0 } }))
      const create = (name: string, Memory: typeof MemoryConversationStore, File: typeof FileConversationStore): ConversationStore => {
        if (kind === 'memory') {
          const store = new Memory()
          for (const row of rows) store.set(row.sessionId, account, row.conversation)
          return store
        }
        const directory = join(temporary, `${kind}-${changed}-${count}-${name}`)
        mkdirSync(directory)
        writeFileSync(join(directory, 'conversation-bindings.json'), JSON.stringify({ version: 1, bindings: rows }, null, 2) + '\n')
        return new File(directory)
      }
      const before = create('before', baseline.MemoryConversationStore, baseline.FileConversationStore)
      const after = create('after', MemoryConversationStore, FileConversationStore)
      const iterations = kind === 'memory' ? 200 : 20
      let update = 0
      const measure = (store: ConversationStore): number => {
        const start = performance.now()
        for (let index = 0; index < iterations; index++) store.set(`session-${index % count}`, account, { conversationId: `conversation-${index % count}`, messageIndex: changed ? update++ : 0 })
        return performance.now() - start
      }
      measure(before); measure(after)
      const beforeSamplesMs: number[] = [], afterSamplesMs: number[] = []
      for (let run = 0; run < runs; run++) {
        if (run % 2) { afterSamplesMs.push(measure(after)); beforeSamplesMs.push(measure(before)) }
        else { beforeSamplesMs.push(measure(before)); afterSamplesMs.push(measure(after)) }
      }
      for (const row of rows) {
        assert.equal(before.get(row.sessionId, account)?.conversationId, row.conversation.conversationId)
        assert.equal(after.get(row.sessionId, account)?.conversationId, row.conversation.conversationId)
      }
      // Confirm cursor updates and ownership survive a real reload, outside timing.
      if (kind === 'file') {
        const reloaded = new FileConversationStore(join(temporary, `${kind}-${changed}-${count}-after`))
        for (const row of rows) assert.deepEqual(reloaded.get(row.sessionId, account), after.get(row.sessionId, account))
      }
      const beforeMs = median(beforeSamplesMs), afterMs = median(afterSamplesMs)
      const result = { kind, changed, bindings: count, iterations, beforeMs, afterMs, speedup: beforeMs / afterMs, beforeSamplesMs, afterSamplesMs }
      results.push(result)
      console.log(`${kind.padEnd(6)} ${changed ? 'changed  ' : 'unchanged'} ${String(count).padStart(4)} bindings: ${beforeMs.toFixed(3)} ms -> ${afterMs.toFixed(3)} ms (${result.speedup.toFixed(2)}x, ${iterations} updates)`)
    }
    }
  }
  const report = {
    timestamp: new Date().toISOString(), node: process.version, platform: platform(), release: release(), architecture: arch(), cpu: cpus()[0]?.model,
    baselineRef, baselineRevision: revision, baselineSourceSha256: digest(baselineSource), currentSourceSha256: digest(readFileSync(join(root, 'src/conversations.ts'), 'utf8')),
    methodology: 'One warm-up, seven alternating before/after batches, median wall time. Offline synthetic changed/unchanged cursor updates. Changed file mode includes atomic file replacement. No timing pass/fail threshold.',
    runs, results,
  }
  const destination = join(output, 'conversations.json')
  writeFileSync(destination, JSON.stringify(report, null, 2) + '\n')
  console.log(`Report: ${destination}`)
} finally { rmSync(temporary, { recursive: true, force: true }) }
