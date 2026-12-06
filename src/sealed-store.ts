/**
 * Machine-bound sealing for saved account sessions.
 *
 * Doubao's `sessionid` is a bearer credential: anyone who can read state.json
 * can act as the account. The file is 0600, but backups, sync folders and
 * crash dumps ignore that bit. Windows uses DPAPI (current-user scope); other
 * platforms use AES-256-GCM with a 32-byte key beside the state file. A sealed
 * value is a short marker plus base64, so a file copied to another machine or
 * user fails closed and the account has to be signed in again.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const KEY_FILE = 'credentials.key'
const MAGIC = Buffer.from('DSHD1:', 'latin1')
const IV_BYTES = 12
const TAG_BYTES = 16
const DPAPI_OK = 'DSH_DPAPI_OK:'

export interface SealerOptions {
  /** Directory that owns the local AES key on non-Windows platforms. */
  directory: string
}
type Sealer = (plaintext: Buffer) => Buffer

function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(direct) ? direct : 'powershell.exe'
}
function dpapi(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  const op = mode === 'protect' ? 'Protect' : 'Unprotect'
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    `$out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $null, $scope)`,
    `[Console]::Out.Write('${DPAPI_OK}' + [System.Convert]::ToBase64String($out))`,
  ].join('\r\n')
  const result = spawnSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, input: blob.toString('base64'), maxBuffer: 1 << 24,
    env: Object.fromEntries(['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'OS', 'PROCESSOR_ARCHITECTURE'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  })
  if (result.error) throw new Error(`Windows DPAPI 无法启动：${result.error.message}`)
  const line = (result.stdout ?? '').split(/\r?\n/).reverse().find(value => value.trim().startsWith(DPAPI_OK))
  if (!line) throw new Error('Windows DPAPI 未返回可用的密封凭据。')
  return Buffer.from(line.trim().slice(DPAPI_OK.length), 'base64')
}
function aesKey(directory: string): Buffer {
  const path = join(directory, KEY_FILE)
  try {
    const existing = readFileSync(path)
    if (existing.length === 32) return existing
  } catch { /* create below */ }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); chmodSync(dirname(path), 0o700)
  const key = randomBytes(32)
  writeFileSync(path, key, { mode: 0o600, flag: 'wx' }); chmodSync(path, 0o600)
  return key
}
function aesSeal(directory: string, plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES), cipher = createCipheriv('aes-256-gcm', aesKey(directory), iv)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body])
}
function aesOpen(directory: string, sealed: Buffer): Buffer {
  if (sealed.length < MAGIC.length + IV_BYTES + TAG_BYTES || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('未知的密封凭据格式')
  let offset = MAGIC.length
  const iv = sealed.subarray(offset, offset += IV_BYTES), tag = sealed.subarray(offset, offset += TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', aesKey(directory), iv); decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(sealed.subarray(offset)), decipher.final()])
}

/** Seal a UTF-8 session blob; the marker records how to open it. */
export function sealSecret(directory: string, plaintext: string): string {
  const bytes = Buffer.from(plaintext, 'utf8')
  if (process.platform === 'win32') return `dpapi:${dpapi('protect', bytes).toString('base64')}`
  return `aes:${aesSeal(directory, bytes).toString('base64')}`
}

/** Reverse {@link sealSecret}; throws on a foreign machine, tampering or a key mismatch. */
export function unsealSecret(directory: string, sealed: string): string {
  const colon = sealed.indexOf(':')
  const kind = colon < 0 ? '' : sealed.slice(0, colon), payload = colon < 0 ? '' : sealed.slice(colon + 1)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) throw new Error('密封凭据不是有效的 base64')
  const bytes = Buffer.from(payload, 'base64')
  if (kind === 'dpapi') return dpapi('unprotect', bytes).toString('utf8')
  if (kind === 'aes') return aesOpen(directory, bytes).toString('utf8')
  throw new Error('未知的密封凭据格式')
}
