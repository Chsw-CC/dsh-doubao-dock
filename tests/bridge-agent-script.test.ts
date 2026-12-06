import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'vitest'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'doubao-agent-'))
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const installRoot = join(root, 'dock & <dev> "quoted" \'single\' &amp;')
  const script = join(installRoot, 'scripts', 'install-bridge-agent.sh')
  const fixtureHome = join(root, 'home & <owner>')
  const plist = join(fixtureHome, 'Library', 'LaunchAgents', 'com.dsh-doubao-dock.bridge.plist')
  const bin = join(root, 'bin')
  mkdirSync(dirname(script), { recursive: true })
  mkdirSync(bin)
  copyFileSync(resolve('scripts/install-bridge-agent.sh'), script)
  return { installRoot, script, plist, bin, env: { ...process.env, HOME: fixtureHome, PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}` } }
}

// LaunchAgents are macOS-only. Use the platform parser rather than duplicating
// the XML escaping logic, and redirect every installer write into a temp HOME.
test.skipIf(process.platform !== 'darwin')('installer preserves the exact script path through plist XML escaping', t => {
  const f = fixture(t)
  const installed = spawnSync('/bin/sh', [f.script], { env: f.env, encoding: 'utf8', timeout: 10_000 })
  assert.ifError(installed.error)
  assert.equal(installed.status, 0, installed.stderr)
  const parsed = spawnSync('/usr/bin/plutil', ['-extract', 'ProgramArguments.1', 'raw', '-o', '-', f.plist], { encoding: 'utf8', timeout: 10_000 })
  assert.ifError(parsed.error)
  assert.equal(parsed.status, 0, parsed.stderr)
  assert.equal(parsed.stdout.trimEnd(), join(f.installRoot, 'scripts', 'doubao-bridge.sh'))
  assert.deepEqual(readdirSync(dirname(f.plist)), ['com.dsh-doubao-dock.bridge.plist'])
})

test('a failed plist validation preserves the previous login agent and cleans the temporary file', t => {
  const f = fixture(t)
  mkdirSync(dirname(f.plist), { recursive: true })
  const original = 'existing login agent bytes\n'
  writeFileSync(f.plist, original)
  writeFileSync(join(f.bin, 'plutil'), '#!/bin/sh\necho "synthetic plist validation failure" >&2\nexit 42\n', { mode: 0o700 })
  const failed = spawnSync('/bin/sh', [f.script], { env: f.env, encoding: 'utf8', timeout: 10_000 })
  assert.ifError(failed.error)
  assert.equal(failed.status, 42)
  assert.match(failed.stderr, /synthetic plist validation failure/)
  assert.equal(readFileSync(f.plist, 'utf8'), original)
  assert.deepEqual(readdirSync(dirname(f.plist)), ['com.dsh-doubao-dock.bridge.plist'])
})
