/**
 * The stable device identity the official Doubao client registered on this machine.
 *
 * Doubao's risk engine keys on a device fingerprint it has seen before. A session
 * captured in the plugin's temporary login browser carries that browser's own
 * device id, which the account only used for the moment of login. The official
 * desktop client keeps a long-lived id in its `Local State` file; reusing it is
 * what makes a direct request look like the device the account actually uses.
 *
 * Only the plain `Local State` JSON is read. Cookies, local storage and every
 * other client file stay untouched, and nothing is written.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { record } from './protocol.js'

export interface DesktopIdentity {
  deviceId: string
  /** The desktop client sends `verify_` + device id, not the s_v_web_id cookie. */
  fp: string
  webId: string
  source: string
}

export function candidateUserDataDirs(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string[] {
  if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    return [join(support, 'Doubao', 'User Data'), join(support, 'doubao', 'User Data'), join(support, 'Doubao'), join(support, 'doubao')]
  }
  if (platform === 'linux') {
    const config = env.XDG_CONFIG_HOME ?? join(home, '.config')
    return [join(config, 'doubao'), join(config, 'Doubao'), join(home, '.doubao'), join(config, 'doubao', 'User Data')]
  }
  const local = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  const roaming = env.APPDATA ?? join(home, 'AppData', 'Roaming')
  return [join(local, 'Doubao', 'User Data'), join(roaming, 'Doubao', 'User Data'), join(local, 'Doubao'), join(roaming, 'Doubao')]
}

/** `aha.device.device_id` is plain JSON and survives client restarts and compaction. */
export function readLocalStateIdentity(dir: string): Pick<DesktopIdentity, 'deviceId' | 'source'> | undefined {
  let raw: string
  try { raw = readFileSync(join(dir, 'Local State'), 'utf8') } catch { return undefined }
  let parsed: unknown
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { return undefined }
  const device = record(record(record(parsed)?.aha)?.device)
  const deviceId = typeof device?.device_id === 'string' ? device.device_id.trim() : ''
  if (!/^[0-9A-Za-z_-]{8,64}$/.test(deviceId)) return undefined
  return { deviceId, source: join(dir, 'Local State') }
}

/** First usable profile directory wins; the identity itself never leaves this process. */
export function findDesktopIdentity(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): DesktopIdentity | undefined {
  for (const dir of candidateUserDataDirs(env, platform, home)) {
    const found = readLocalStateIdentity(dir)
    if (found) return { ...found, fp: `verify_${found.deviceId}`, webId: found.deviceId }
  }
  return undefined
}
