/** Reproduce the pre-change streaming loop versus the incremental parser. No network requests. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import { dirname } from 'node:path'
import { transformSync } from 'esbuild'
import { DoubaoFrameParser, type DoubaoFrame } from '../src/doubao/protocol.js'

function measure(chunks: string[], incremental: boolean): number {
  const frames: DoubaoFrame[] = []
  let rest: string
  const started = performance.now()
  if (incremental) {
    const parser = new DoubaoFrameParser(8_388_608)
    for (const chunk of chunks) frames.push(...parser.push(chunk))
    rest = parser.rest
  } else {
    let buffer = ''
    for (const chunk of chunks) {
      const parsed = baselineFrames(buffer + chunk)
      buffer = parsed.rest
      frames.push(...parsed.frames)
    }
    rest = buffer
  }
  const elapsed = performance.now() - started
  assert.equal(rest, '')
  assert.deepEqual(frames, baselineFrames(chunks.join('')).frames)
  return elapsed
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const baselineRevision = 'dc0edcb'
const baselineSource = execFileSync('git', ['show', `${baselineRevision}:src/doubao/protocol.ts`], { encoding: 'utf8' })
const baselineStart = baselineSource.indexOf('export function parseFrames(')
const baselineEnd = baselineSource.indexOf('\nexport interface BlockState', baselineStart)
const baselineParserSource = baselineSource.slice(baselineStart, baselineEnd).trim()
assert.ok(baselineStart >= 0 && baselineEnd > baselineStart, 'Pinned baseline parser must be present in git')
// Execute the pinned original parser after removing TypeScript annotations.
// There is no hand-maintained approximation of the measured implementation.
const baselineFrames = new Function(transformSync(baselineParserSource.replace('export ', ''), { loader: 'ts', target: 'es2022' }).code + '\nreturn parseFrames')() as
  (buffer: string) => { frames: DoubaoFrame[]; rest: string }
const hash = (source: string) => createHash('sha256').update(source).digest('hex')
const results = []
for (const [name, source, chunkSize] of [
  ['typical-256-frames', 'event: CHUNK_DELTA\r\ndata: {"text":"界😀 hello"}\r\n\r\n'.repeat(256), 128],
  ['fragmented-1MiB-frame', 'event: CHUNK_DELTA\ndata: {"text":"' + 'x'.repeat(1_048_576) + '"}\n\n', 256],
] as const) {
  const chunks: string[] = []
  for (let at = 0; at < source.length; at += chunkSize) chunks.push(source.slice(at, at + chunkSize))
  measure(chunks, true); measure(chunks, false)
  const before: number[] = [], after: number[] = []
  for (let sample = 0; sample < 7; sample++) {
    if (sample % 2 === 0) { before.push(measure(chunks, false)); after.push(measure(chunks, true)) }
    else { after.push(measure(chunks, true)); before.push(measure(chunks, false)) }
  }
  const baselineMs = median(before), incrementalMs = median(after)
  results.push({ name, characters: source.length, chunkCharacters: chunkSize, chunks: chunks.length, samples: 7,
    baselineMs: +baselineMs.toFixed(3), incrementalMs: +incrementalMs.toFixed(3), speedup: +(baselineMs / incrementalMs).toFixed(2),
    baselineSamplesMs: before, incrementalSamplesMs: after, equalityVerified: true })
}
const report = { measuredAt: new Date().toISOString(), node: process.version, platform: `${process.platform}/${process.arch}`, cpu: cpus()[0]?.model,
  baselineRevision: execFileSync('git', ['rev-parse', baselineRevision], { encoding: 'utf8' }).trim(), baselineFile: 'src/doubao/protocol.ts',
  baselineParserSha256: hash(baselineParserSource), baselineLoadedFromGit: true,
  currentSourceSha256: hash(await readFile(new URL('../src/doubao/protocol.ts', import.meta.url), 'utf8')),
  methodology: '1 warmup per implementation; 7 alternating measurements; equality validation outside timing; medians reported', results }
const destination = process.argv[2] ?? 'test-results/performance/stream.json'
await mkdir(dirname(destination), { recursive: true })
await writeFile(destination, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify({ report: destination, ...report }, null, 2))
