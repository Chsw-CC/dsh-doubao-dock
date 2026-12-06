import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DockStore } from '../src/store.js'
import type { DoubaoSessionSecret } from '../src/types.js'

const session: DoubaoSessionSecret = { cookie: 'sessionid=sealed-secret; msToken=secret-token', userAgent: 'Sealed Browser', referer: 'https://www.doubao.com/chat/', capturedAt: '2026-12-06T00:00:00.000Z' }

test('account sessions are sealed on disk and reopen on the same machine', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-dock-sealed-'))
  const store = new DockStore(directory)
  store.saveSession(session, { userId: 'sealed-user' }, '密封账号', 'manual')
  const disk = readFileSync(store.file, 'utf8')
  assert.equal(disk.includes('sessionid=sealed-secret'), false)
  assert.equal(disk.includes('secret-token'), false)
  assert.match(disk, /"sealed": "(?:aes|dpapi):/)
  assert.equal(statSync(join(directory, 'credentials.key')).mode & 0o777, 0o600)
  const reopened = new DockStore(directory)
  assert.equal(reopened.account()?.session.cookie, session.cookie)
})

test('a sealed session cannot be opened after tampering', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-dock-sealed-tamper-'))
  const store = new DockStore(directory)
  store.saveSession(session, { userId: 'sealed-user' }, '密封账号', 'manual')
  const raw = JSON.parse(readFileSync(store.file, 'utf8')) as { accounts: Array<{ session: { sealed: string } }> }
  raw.accounts[0].session.sealed = raw.accounts[0].session.sealed.slice(0, -4) + 'AAAA'
  writeFileSync(store.file, JSON.stringify(raw))
  assert.throws(() => new DockStore(directory), /配置无法读取/)
})

test('a legacy plaintext state is migrated to a sealed file on load', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-dock-sealed-migrate-'))
  const store = new DockStore(directory)
  store.saveSession(session, { userId: 'sealed-user' }, '旧账号', 'manual')
  const raw = JSON.parse(readFileSync(store.file, 'utf8')) as { accounts: Array<{ session: unknown }> }
  raw.accounts[0].session = session
  writeFileSync(store.file, JSON.stringify(raw))
  const migrated = new DockStore(directory)
  assert.equal(migrated.account()?.session.cookie, session.cookie)
  assert.equal(readFileSync(store.file, 'utf8').includes('sessionid=sealed-secret'), false)
})
