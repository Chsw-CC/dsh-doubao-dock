import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import vm from 'node:vm'

// Compare the actual client helper against its prior implementation, without a
// browser or network. This measures timestamp formatting, not model generation.
const root = fileURLToPath(new URL('..', import.meta.url))
const source = readFileSync(resolve(root, 'client.js'), 'utf8')
const optimizedExpression = 'localTimeFormatter.format(date)'
assert.equal(source.split(optimizedExpression).length, 2, 'expected one timestamp formatting call')
const baseline = source.replace(optimizedExpression, "date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })")
function load(code) {
  let exposed
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load(definition) {
    exposed = definition.factory(() => ({ createElement() {} })).__test
  } } } })
  return exposed.prettyTime
}
const before = load(baseline), after = load(source)
const dates = Array.from({ length: 200 }, (_, index) => new Date(1_906_506_123_000 + index * 3_600_000).toISOString())
for (const value of [...dates, 0, 'invalid']) assert.equal(after(value), before(value))

const callsPerSample = 5_000, sampleCount = 7
let checksum = 0
const measure = (format) => {
  const start = performance.now()
  for (let index = 0; index < callsPerSample; index++) checksum += format(dates[index % dates.length]).length
  return performance.now() - start
}
// Warm both implementations before sampling and alternate order each round.
for (const date of dates) { before(date); after(date) }
const samples = { before: [], after: [] }
for (let sample = 0; sample < sampleCount; sample++) {
  const pair = sample % 2 ? [['after', after], ['before', before]] : [['before', before], ['after', after]]
  for (const [name, format] of pair) samples[name].push(measure(format))
}
const median = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]
const beforeMedianMs = median(samples.before), afterMedianMs = median(samples.after)
const result = {
  scenario: 'client.prettyTime',
  scope: 'Local timestamp formatting only; does not measure browser rendering or upstream model latency.',
  node: process.version, platform: process.platform, arch: process.arch,
  callsPerSample, sampleCount, equivalentInputs: dates.length + 2,
  samplesMs: samples, beforeMedianMs, afterMedianMs,
  speedup: beforeMedianMs / afterMedianMs, checksum,
}
const destination = resolve(root, process.argv[2] || 'test-results/performance/client.json')
mkdirSync(dirname(destination), { recursive: true })
writeFileSync(destination, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ ...result, resultFile: destination }, null, 2))
