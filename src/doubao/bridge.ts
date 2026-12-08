/**
 * Signed-request bridge through the official Doubao desktop client.
 *
 * The official client's own fetch hook supplies its runtime request signature;
 * this plugin does not implement that algorithm. A signed page request can
 * resolve a direct-request refusal, but does not guarantee upstream acceptance.
 *
 * This module drives the client over the DevTools protocol and lets the page
 * perform the fetch itself, so its own hook adds the signature. Each body chunk
 * is pushed back through a Runtime binding as soon as it arrives, which keeps
 * streaming intact. The caller supplies the expected account; guarded requests
 * verify it in the same page execution context before dispatching business work.
 */
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { posix, win32 } from 'node:path'
import { PATHS, record } from './protocol.js'

export const DEFAULT_BRIDGE_PORT = 9222
/** A human confirmation must not consume the whole generation deadline. */
const BRIDGE_CONFIRM_TIMEOUT_MS = 30_000
const PUSH_BINDING = '__dshDoubaoDockPush'
const SESSION_VAR = '__dshDoubaoDockSession'

export interface BridgeJsonResult { status: number; text: string }
export interface BridgeResponseMetadata { status: number; contentType: string }
/** Fixed page-request header profiles; session headers are never forwarded. */
export type BridgeJsonProtocol = 'json' | 'im'
export type BridgeIdentityErrorCode = 'BRIDGE_ACCOUNT_MISMATCH' | 'BRIDGE_IDENTITY_UNCONFIRMED'

/** Fixed diagnostics only: page identities and response bodies never cross this boundary. */
export class BridgeIdentityError extends Error {
  constructor(readonly code: BridgeIdentityErrorCode) {
    super(code === 'BRIDGE_ACCOUNT_MISMATCH'
      ? '官方页面当前账号与所选账号不一致，本轮未发送业务请求。'
      : '无法核验实际代发页面的登录账号，本轮未发送业务请求。')
    this.name = 'BridgeIdentityError'
  }
}

function identityErrorCode(value: unknown): BridgeIdentityErrorCode | undefined {
  return value === 'BRIDGE_ACCOUNT_MISMATCH' || value === 'BRIDGE_IDENTITY_UNCONFIRMED' ? value : undefined
}

export interface BridgeTransport {
  available(port: number): Promise<boolean>
  ensure(port: number, options?: BridgeEnsureOptions): Promise<boolean>
  stream(url: string, body: string, port: number, signal?: AbortSignal, onResponse?: (response: BridgeResponseMetadata) => void, expectedUserId?: string): AsyncIterable<string>
  json(url: string, body: string | undefined, port: number, signal?: AbortSignal, protocol?: BridgeJsonProtocol, expectedUserId?: string): Promise<BridgeJsonResult>
}

interface Target { type?: unknown; url?: unknown; webSocketDebuggerUrl?: unknown }

/** The client opens background targets too; only the chat surface has a cookie jar. */
export function pickTarget(list: unknown): Target | undefined {
  if (!Array.isArray(list)) return undefined
  return list.find(item => {
    const target = record(item) as Target | undefined
    if (target?.type !== 'page' || typeof target.url !== 'string') return false
    try {
      const url = new URL(target.url)
      if (url.username || url.password) return false
      return url.origin === 'https://www.doubao.com'
        || (url.protocol === 'doubao:' && url.hostname === 'doubao-chat' && !url.port)
    } catch { return false }
  }) as Target | undefined
}

async function listTargets(port: number, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: probeSignal(signal) })
  if (!response.ok) return undefined
  return response.json()
}

export async function bridgeAvailable(port = DEFAULT_BRIDGE_PORT, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  const targets = await listTargets(port, signal).catch(() => undefined)
  signal?.throwIfAborted()
  return Boolean(pickTarget(targets))
}

export interface BridgeEnsureOptions {
  /** Only an explicit true (or the legacy environment opt-in) skips the dialog. */
  autoRestartRunning?: boolean
  /** Background operations cannot ask the user to restart their client. */
  interactive?: boolean
  signal?: AbortSignal
}

export class BridgeStartupError extends Error {
  constructor(message: string, readonly code: 'BRIDGE_RESTART_REQUIRED' | 'BRIDGE_QUIT_FAILED' = 'BRIDGE_RESTART_REQUIRED') {
    super(message)
    this.name = 'BridgeStartupError'
  }
}

const RESTART_MESSAGE = '检测到豆包已在运行但未开启调试端口。当前签名桥模式需要通过该端口连接豆包，由官方客户端为请求签名。调试端口需要在豆包启动时开启，因此需要退出并重新启动豆包。是否现在重启？'
const MANUAL_MESSAGE = '请保存未完成的内容并手动退出豆包，再重新发起会话；插件会带调试端口启动豆包。'
const RESTART_CHOICE = '退出并重启（带调试端口）'
const MANUAL_CHOICE = '我自己手动退出'
const CONFIRM_TIMEOUT_MESSAGE = `未在 ${BRIDGE_CONFIRM_TIMEOUT_MS / 1000} 秒内确认重启豆包。本轮未发送聊天请求。请先保存内容，再完全退出豆包后重试；或再次发起并点击「${RESTART_CHOICE}」。`

function isConfirmationTimeout(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && ((error as { killed?: unknown }).killed === true || (error as { code?: unknown }).code === 'ETIMEDOUT'))
}

function probeSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(1200)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function debugPortAvailable(port: number, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: probeSignal(signal) }).catch(() => undefined)
  await response?.body?.cancel().catch(() => {})
  signal?.throwIfAborted()
  return response?.ok === true
}

function run(file: string, args: string[], timeout: number, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => execFile(file, args, { timeout, signal, windowsHide: true }, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout: String(stdout), stderr: String(stderr) })))
}

/** Windows PowerShell otherwise writes paths in the console's legacy code page. */
function runWindowsDiscovery(script: string, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ${script}`], 6000, signal)
}

/** A running process is the best source; install records and known paths follow. */
async function windowsRunningClient(signal?: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await runWindowsDiscovery('Get-Process -Name Doubao -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path', signal)
    const executable = stdout.split(/\r?\n/).map(value => value.trim()).find(Boolean)
    if (executable && /(?:^|[\\/])Doubao\.exe$/i.test(executable) && existsSync(executable)) return executable
  } catch { signal?.throwIfAborted() }
  return undefined
}

function registryPath(value: string): string {
  const trimmed = value.trim()
  const quoted = trimmed.match(/^"([^"]+)"/)?.[1]
  return (quoted ?? trimmed.split(/\s+/)[0] ?? '').replace(/,\d+$/, '')
}

/** The uninstall entry survives after the client is closed and may live on any drive. */
async function windowsInstalledClient(signal?: AbortSignal): Promise<string | undefined> {
  try {
    const script = "$keys=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Doubao','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Doubao','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Doubao'); foreach($k in $keys){$p=Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue; if($p){if($p.DisplayIcon){$p.DisplayIcon};if($p.UninstallString){$p.UninstallString};break}}"
    const { stdout } = await runWindowsDiscovery(script, signal)
    for (const line of stdout.split(/\r?\n/)) {
      const raw = registryPath(line)
      if (!raw) continue
      const candidates = /(?:^|[\\/])Doubao\.exe$/i.test(raw)
        ? [raw]
        : [win32.join(win32.dirname(raw), 'app', 'Doubao.exe'), win32.join(win32.dirname(raw), 'Doubao.exe')]
      for (const executable of candidates) if (existsSync(executable)) return executable
    }
  } catch { signal?.throwIfAborted() }
  return undefined
}

export async function discoverClientExe(platform = process.platform, env = process.env, signal?: AbortSignal): Promise<string | undefined> {
  if (env.DOUBAO_DOCK_CLIENT_PATH && existsSync(env.DOUBAO_DOCK_CLIENT_PATH)) return env.DOUBAO_DOCK_CLIENT_PATH
  if (platform === 'darwin') {
    try {
      const { stdout } = await run('mdfind', ['kMDItemFSName == "Doubao.app"'], 6000, signal)
      for (const app of stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
        const executable = posix.join(app, 'Contents', 'MacOS', 'Doubao')
        if (existsSync(executable)) return executable
      }
    } catch { /* Spotlight unavailable; try the running process. */ }
    try {
      const { stdout } = await run('ps', ['-axo', 'command='], 6000, signal)
      const match = stdout.match(/(\/[^\n ]*Doubao\.app\/Contents\/MacOS\/Doubao)(?=\s|$)/)
      if (match && existsSync(match[1])) return match[1]
    } catch { /* Not running; probe the default location below. */ }
  } else if (platform === 'linux') {
    for (const [file, args] of [['which', ['doubao']], ['pgrep', ['-a', 'doubao']]] as const) {
      try {
        const { stdout } = await run(file, [...args], 6000, signal)
        const line = stdout.split(/\r?\n/).map(value => value.trim()).find(Boolean)
        const executable = line?.split(/\s+/)[0]
        if (executable && existsSync(executable)) return executable
      } catch { /* Try the next probe. */ }
    }
  } else if (platform === 'win32') {
    // Doubao may be installed on D: or another custom drive. The running process
    // path and the uninstall record are authoritative; Program Files roots are
    // only a fallback.
    const running = await windowsRunningClient(signal)
    if (running) return running
    const installed = await windowsInstalledClient(signal)
    if (installed) return installed
    const roots = [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, 'C:\\Program Files', 'C:\\Program Files (x86)'].filter((value): value is string => Boolean(value))
    for (const root of new Set(roots)) {
      for (const executable of [win32.join(root, 'Doubao', 'app', 'Doubao.exe'), win32.join(root, 'Doubao', 'Doubao.exe')]) if (existsSync(executable)) return executable
    }
  }
  const fallback = platform === 'darwin' ? '/Applications/Doubao.app/Contents/MacOS/Doubao' : platform === 'linux' ? '/opt/Doubao/doubao' : undefined
  return fallback && existsSync(fallback) ? fallback : undefined
}

/** Restarting the client is opt-in: a plugin hosted inside it would quit too. */
export function bridgeRestartAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.DOUBAO_DOCK_BRIDGE_RESTART ?? '').trim())
}

async function clientRunning(platform = process.platform, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  let running = false
  if (platform === 'win32') {
    try { const { stdout } = await run('tasklist', ['/FI', 'IMAGENAME eq Doubao.exe', '/NH'], 5000, signal); running = /Doubao\.exe/i.test(stdout) }
    catch { signal?.throwIfAborted(); throw new BridgeStartupError('无法确认豆包是否已在运行，已停止自动启动。请检查系统进程查询权限后重试。') }
  } else {
    try { await run('pgrep', ['-x', platform === 'linux' ? 'doubao' : 'Doubao'], 5000, signal); running = true }
    catch (error) {
      signal?.throwIfAborted()
      if ((error as { code?: unknown }).code !== 1) throw new BridgeStartupError('无法确认豆包是否已在运行，已停止自动启动。请检查系统进程查询权限后重试。')
    }
  }
  signal?.throwIfAborted()
  return running
}

async function confirmRestart(platform: NodeJS.Platform, signal?: AbortSignal): Promise<boolean> {
  const message = `${RESTART_MESSAGE}\n请先保存未完成的内容；退出会影响豆包中的其他会话。`
  try {
    if (platform === 'darwin') {
      const script = `button returned of (display dialog ${JSON.stringify(message)} with title "豆包驿站" buttons {${JSON.stringify(MANUAL_CHOICE)}, ${JSON.stringify(RESTART_CHOICE)}} default button ${JSON.stringify(MANUAL_CHOICE)} cancel button ${JSON.stringify(MANUAL_CHOICE)})`
      const { stdout } = await run('osascript', ['-e', script], BRIDGE_CONFIRM_TIMEOUT_MS, signal)
      return stdout.trim() === RESTART_CHOICE
    }
    if (platform === 'win32') {
      // All strings are constants; the process path and user input never enter code.
      const script = `Add-Type -AssemblyName System.Windows.Forms; $form = New-Object System.Windows.Forms.Form; $form.Text = '豆包驿站'; $form.Width = 570; $form.Height = 250; $form.StartPosition = 'CenterScreen'; $form.TopMost = $true; $form.ShowInTaskbar = $true; $label = New-Object System.Windows.Forms.Label; $label.Text = '${message}'; $label.SetBounds(20,20,520,120); $form.Controls.Add($label); $manual = New-Object System.Windows.Forms.Button; $manual.Text = '${MANUAL_CHOICE}'; $manual.SetBounds(20,150,180,35); $manual.DialogResult = 'Cancel'; $form.Controls.Add($manual); $restart = New-Object System.Windows.Forms.Button; $restart.Text = '${RESTART_CHOICE}'; $restart.SetBounds(220,150,290,35); $restart.DialogResult = 'OK'; $form.Controls.Add($restart); $form.AcceptButton = $manual; $form.CancelButton = $manual; if ($form.ShowDialog() -eq 'OK') { Write-Output 'restart' }`
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], BRIDGE_CONFIRM_TIMEOUT_MS, signal)
      return stdout.trim() === 'restart'
    }
    for (const [file, args] of [
      ['zenity', ['--question', '--title=豆包驿站', `--text=${message}`, `--ok-label=${RESTART_CHOICE}`, `--cancel-label=${MANUAL_CHOICE}`, '--default-cancel']],
      ['kdialog', ['--title', '豆包驿站', '--yesno', message, '--yes-label', RESTART_CHOICE, '--no-label', MANUAL_CHOICE, '--defaultno']],
    ] as const) {
      try { await run(file, [...args], BRIDGE_CONFIRM_TIMEOUT_MS, signal); return true }
      catch (error) {
        signal?.throwIfAborted()
        if (isConfirmationTimeout(error)) throw new BridgeStartupError(CONFIRM_TIMEOUT_MESSAGE, 'BRIDGE_RESTART_REQUIRED')
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
      }
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof BridgeStartupError) throw error
    if (isConfirmationTimeout(error)) throw new BridgeStartupError(CONFIRM_TIMEOUT_MESSAGE, 'BRIDGE_RESTART_REQUIRED')
  }
  return false
}

async function stopExistingClient(platform: NodeJS.Platform, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  try {
    if (platform === 'darwin') await run('osascript', ['-e', 'tell application "Doubao" to quit'], 5000, signal)
    else if (platform === 'win32') await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process -Name Doubao -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }'], 5000, signal)
    else await run('pkill', ['-TERM', '-x', 'doubao'], 5000, signal)
  } catch { signal?.throwIfAborted() }
  for (let index = 0; index < 25; index++) {
    if (!await clientRunning(platform, signal)) return
    await delay(200, undefined, { signal })
  }
  throw new BridgeStartupError('豆包尚未退出，已停止重启。请先保存内容并手动退出豆包，再重新发起会话。', 'BRIDGE_QUIT_FAILED')
}

async function waitForClient(port: number, tries: number, signal?: AbortSignal): Promise<boolean> {
  for (let index = 0; index < tries; index++) {
    signal?.throwIfAborted()
    if (await bridgeAvailable(port, signal)) return true
    await delay(400, undefined, { signal })
  }
  return false
}

/** Probe before discovery or process changes, and ask before restarting by default. */
export async function launchClient(port = DEFAULT_BRIDGE_PORT, platform = process.platform, env = process.env, options: BridgeEnsureOptions = {}): Promise<boolean> {
  const { signal } = options
  signal?.throwIfAborted()
  if (await debugPortAvailable(port, signal)) return waitForClient(port, 30, signal)
  let approvedRestart = false
  if (await clientRunning(platform, signal)) {
    const autoRestart = options.autoRestartRunning ?? bridgeRestartAllowed(env)
    if (!autoRestart) {
      if (options.interactive === false) return false
      if (!await confirmRestart(platform, signal)) throw new BridgeStartupError(`${RESTART_MESSAGE}${MANUAL_MESSAGE}`)
    }
    approvedRestart = true
  }
  signal?.throwIfAborted()
  // Discover before requesting exit, so a missing executable never leaves the app closed.
  const executable = await discoverClientExe(platform, env, signal).catch(() => undefined)
  signal?.throwIfAborted()
  if (!executable) return false
  // The user may have quit or reopened the app while the dialog was visible.
  if (await debugPortAvailable(port, signal)) return waitForClient(port, 30, signal)
  if (approvedRestart && await clientRunning(platform, signal)) await stopExistingClient(platform, signal)
  signal?.throwIfAborted()
  if (await debugPortAvailable(port, signal)) return waitForClient(port, 30, signal)
  // Never race a still-running client, including one opened during discovery.
  if (await clientRunning(platform, signal)) {
    if (options.interactive === false) return false
    throw new BridgeStartupError(`${RESTART_MESSAGE}${MANUAL_MESSAGE}`)
  }
  signal?.throwIfAborted()
  try {
    const child = spawn(executable, ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`], { detached: true, stdio: 'ignore', windowsHide: false, shell: false })
    child.on('error', () => { /* waitForClient reports a launch failure. */ })
    child.unref()
  } catch { return false }
  return waitForClient(port, 30, signal)
}

type BridgeAttempt = { promise: Promise<boolean>; at: number; pending: boolean; interactive: boolean; autoRestart: boolean; signal?: AbortSignal }
const attempts = new Map<number, BridgeAttempt>()

export function forgetBridgeAttempts(): void { attempts.clear() }

type EnsureBridgeOptions = BridgeEnsureOptions & {
  launch?: (port: number, options?: BridgeEnsureOptions) => Promise<boolean>
  available?: (port: number) => Promise<boolean>
  retryMs?: number
}

function awaitAttempt(promise: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** Share an in-flight dialog/launch; an interactive retry can follow a background miss. */
export async function ensureBridge(port = DEFAULT_BRIDGE_PORT, options: EnsureBridgeOptions = {}): Promise<boolean> {
  options.signal?.throwIfAborted()
  if (options.available) {
    if (await options.available(port).catch(() => false)) return true
  } else if (await debugPortAvailable(port, options.signal)) return waitForClient(port, 30, options.signal)
  options.signal?.throwIfAborted()
  const interactive = options.interactive !== false
  const autoRestart = options.autoRestartRunning ?? bridgeRestartAllowed()
  const now = Date.now()
  let cached = attempts.get(port)
  // A failed launch does not describe a client the user opened since then.
  // Interactive sessions must detect that state and offer the restart choices.
  if (cached && !cached.pending && interactive && !options.available) {
    const running = await clientRunning(process.platform, options.signal)
    // Another session may already have replaced the failed attempt while the
    // process query was running. Join that attempt instead of opening a dialog twice.
    if (attempts.get(port) !== cached) return ensureBridge(port, options)
    if (running) { attempts.delete(port); cached = undefined }
  }
  if (cached && (cached.pending || (now - cached.at < (options.retryMs ?? 30_000) && (!interactive || cached.interactive) && (!autoRestart || cached.autoRestart)))) {
    let ready: boolean
    try { ready = await awaitAttempt(cached.promise, options.signal) }
    catch (error) {
      options.signal?.throwIfAborted()
      // A different session owned the shared launch and cancelled it. The live
      // session still needs its own preflight before it can dispatch a request.
      if (cached.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return ensureBridge(port, { ...options, retryMs: 0 })
      if (!interactive && error instanceof BridgeStartupError) return false
      throw error
    }
    options.signal?.throwIfAborted()
    if (!ready && interactive && !cached.interactive) return ensureBridge(port, { ...options, retryMs: 0 })
    return ready
  }
  const entry: BridgeAttempt = { promise: Promise.resolve(false), at: now, pending: true, interactive, autoRestart, signal: options.signal }
  // Defer until the map entry exists, including when an injected launcher throws synchronously.
  entry.promise = Promise.resolve().then(async () => {
    try {
      const ready = await (options.launch ?? ((value, launchOptions) => launchClient(value, process.platform, process.env, launchOptions)))(port, options)
      if (ready && attempts.get(port) === entry) attempts.delete(port)
      return ready
    } catch (error) {
      if (error instanceof BridgeStartupError || options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        if (attempts.get(port) === entry) attempts.delete(port)
        throw error
      }
      return false
    } finally { entry.pending = false; entry.at = Date.now() }
  })
  attempts.set(port, entry)
  return awaitAttempt(entry.promise, options.signal)
}

interface CdpMessage { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; params?: Record<string, unknown> }

class Cdp {
  private nextId = 0
  private closed = false
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; cleanup: () => void }>()
  private readonly listeners = new Set<(message: CdpMessage) => void>()
  constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return
      let message: CdpMessage
      try { message = JSON.parse(event.data) as CdpMessage } catch { return }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const request = this.pending.get(message.id)!
        this.pending.delete(message.id); request.cleanup()
        if (message.error) request.reject(new Error(message.error.message ?? 'cdp error'))
        else request.resolve(message.result ?? {})
        return
      }
      for (const listener of this.listeners) listener(message)
    })
    socket.addEventListener('close', () => {
      this.closed = true
      for (const request of this.pending.values()) { request.cleanup(); request.reject(new Error('cdp socket closed')) }
      this.pending.clear()
      for (const listener of this.listeners) listener({ method: '__closed' })
    })
  }
  send(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted()
    if (this.closed) return Promise.reject(new Error('cdp socket closed'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
      const abort = (): void => { this.pending.delete(id); cleanup(); reject(signal?.reason ?? new Error('aborted')) }
      const timer = setTimeout(() => { this.pending.delete(id); cleanup(); reject(new Error(`cdp timeout: ${method}`)) }, 15_000)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, cleanup })
      signal?.addEventListener('abort', abort, { once: true })
      try { this.socket.send(JSON.stringify({ id, method, params })) }
      catch (error) { this.pending.delete(id); cleanup(); reject(error as Error) }
    })
  }
  on(listener: (message: CdpMessage) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  close(): void { try { this.socket.close() } catch { /* already gone */ } }
}

async function connect(port: number, signal?: AbortSignal): Promise<Cdp | undefined> {
  signal?.throwIfAborted()
  const list = await listTargets(port, signal)
  signal?.throwIfAborted()
  const target = pickTarget(list)
  const url = target?.webSocketDebuggerUrl
  if (typeof url !== 'string' || !url) return undefined
  const socket = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort); socket.removeEventListener('open', opened); socket.removeEventListener('error', failed) }
    const abort = (): void => { cleanup(); socket.close(); reject(signal?.reason ?? new Error('aborted')) }
    const opened = (): void => { cleanup(); resolve() }
    const failed = (): void => { cleanup(); socket.close(); reject(new Error('cdp connect failed')) }
    const timer = setTimeout(() => { cleanup(); socket.close(); reject(new Error('cdp connect timeout')) }, 5000)
    socket.addEventListener('open', opened, { once: true })
    socket.addEventListener('error', failed, { once: true })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
  if (signal?.aborted) { socket.close(); signal.throwIfAborted() }
  return new Cdp(socket)
}

/** Release only this request's page state, even when its caller has cancelled. */
async function cleanupPageRequest(cdp: Cdp, session: string, binding?: string): Promise<void> {
  const signal = AbortSignal.timeout(1000)
  try {
    const expression = `try { window.${session}?.cancel?.() } finally { delete window.${session}; ${binding ? `delete window.${binding};` : ''} }`
    await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, signal)
  } catch { /* A closed or unresponsive page must not delay generation cleanup. */ }
  if (binding) {
    try { await cdp.send('Runtime.removeBinding', { name: binding }, signal) }
    catch { /* Closing the CDP session also releases its native bindings. */ }
  }
}

/** Runs in the very execution context that will dispatch the business fetch. */
function pageIdentityGuard(url: string, expectedUserId?: string, preserveRefusal = false): { program: string; reuse: boolean } {
  if (expectedUserId === undefined) return { program: '', reuse: false }
  let official = false, reuse = false
  const identityUrl = new URL(PATHS.identity, 'https://www.doubao.com')
  try {
    const target = new URL(url)
    official = target.origin === 'https://www.doubao.com' && !target.username && !target.password
    reuse = official && target.pathname === PATHS.identity
    const aid = target.searchParams.get('aid')
    if (aid) identityUrl.searchParams.set('aid', aid)
    identityUrl.searchParams.set('device_platform', 'web')
  } catch { /* A guarded request with an invalid URL stops before any fetch. */ }
  const expectedValid = typeof expectedUserId === 'string' && expectedUserId.length > 0 && expectedUserId.length <= 200 && !/[\u0000-\u001f\u007f]/.test(expectedUserId)
  return { reuse, program: `
    const identityFailure = (code = 'BRIDGE_IDENTITY_UNCONFIRMED') => { const error = new Error(code); error.bridgeIdentityCode = code; return error }
    let page
    try { page = new URL(window.location.href) } catch { throw identityFailure() }
    const officialPage = !page.username && !page.password && (page.origin === 'https://www.doubao.com' || (page.protocol === 'doubao:' && page.hostname === 'doubao-chat' && !page.port))
    if (!${JSON.stringify(official && expectedValid)} || !officialPage) throw identityFailure()
    let verifiedIdentityResult
    try {
      ctl.signal.throwIfAborted()
      const identityResponse = await fetch(${JSON.stringify(reuse ? url : identityUrl.toString())}, { method: 'GET', headers: {}, signal: ctl.signal, redirect: 'error' })
      const identityText = await identityResponse.text()
      ctl.signal.throwIfAborted()
      if (identityResponse.redirected || window.location.href !== page.href) throw identityFailure()
      const identityResult = { status: identityResponse.status, text: identityText }
      if (identityResponse.status !== 200) {
        if (${JSON.stringify(preserveRefusal && reuse)} && identityResponse.status >= 100 && identityResponse.status <= 599) return identityResult
        throw identityFailure()
      }
      const identityPayload = JSON.parse(identityText)
      const identityData = identityPayload && typeof identityPayload === 'object' && !Array.isArray(identityPayload) ? identityPayload.data : undefined
      if (!identityPayload || typeof identityPayload !== 'object' || Array.isArray(identityPayload)) throw identityFailure()
      const codes = [identityPayload.code, identityPayload.error_code, identityPayload.status_code, identityData?.code, identityData?.error_code, identityData?.status_code]
      if (codes.some(code => code !== undefined && code !== 0 && code !== '0')) {
        const refusal = codes.some(code => (typeof code === 'number' && Number.isSafeInteger(code) && code !== 0) || (typeof code === 'string' && /^-?\\d+$/.test(code) && Number.isSafeInteger(Number(code)) && Number(code) !== 0))
        if (${JSON.stringify(preserveRefusal && reuse)} && refusal) return identityResult
        throw identityFailure()
      }
      if (!identityData || typeof identityData !== 'object' || Array.isArray(identityData)) throw identityFailure()
      const rawUserId = identityData.user_id_str ?? identityData.user_id ?? identityData.uid
      const actualUserId = typeof rawUserId === 'string' ? rawUserId : typeof rawUserId === 'number' && Number.isSafeInteger(rawUserId) && rawUserId >= 0 ? String(rawUserId) : undefined
      if (!actualUserId || actualUserId.length > 200 || /[\\u0000-\\u001f\\u007f]/.test(actualUserId) || typeof identityData.name !== 'string' || !identityData.name.trim()) throw identityFailure()
      if (actualUserId !== ${JSON.stringify(expectedUserId)}) throw identityFailure('BRIDGE_ACCOUNT_MISMATCH')
      verifiedIdentityResult = { status: identityResponse.status, text: identityText }
    } catch (error) {
      if (error && error.bridgeIdentityCode === 'BRIDGE_ACCOUNT_MISMATCH') throw error
      throw identityFailure()
    }
    ctl.signal.throwIfAborted()
` }
}

/** The program that runs inside the client page; the preload hook signs this fetch. */
export function streamPageProgram(url: string, body: string, binding = PUSH_BINDING, session = SESSION_VAR, expectedUserId?: string): string {
  const identity = pageIdentityGuard(url, expectedUserId)
  return `(() => {
  const push = window.${binding}
  const send = (o) => { try { push(JSON.stringify(o)) } catch (e) {} }
  const ctl = new AbortController()
  window.${session} = { cancel: () => ctl.abort() }
  const timer = setTimeout(() => ctl.abort(), 180000)
  ;(async () => {
    let reader
    try {
      ${identity.program}
      const res = await fetch(${JSON.stringify(url)}, { method: 'POST', headers: { 'Content-Type': 'application/json', 'agw-js-conv': 'str' }, body: ${JSON.stringify(body)}, signal: ctl.signal, redirect: 'error' })
      send({ t: 'h', s: res.status, c: res.headers.get('content-type') ?? '' })
      if (!res.body) { send({ t: 'e' }); return }
      reader = res.body.getReader()
      const dec = new TextDecoder()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        send({ t: 'c', d: dec.decode(value, { stream: true }) })
      }
      const tail = dec.decode()
      if (tail) send({ t: 'c', d: tail })
      send({ t: 'e' })
    } catch (e) { send(e && (e.bridgeIdentityCode === 'BRIDGE_ACCOUNT_MISMATCH' || e.bridgeIdentityCode === 'BRIDGE_IDENTITY_UNCONFIRMED') ? { t: 'x', c: e.bridgeIdentityCode } : { t: 'x', m: String(e) }) }
    finally { reader?.cancel().catch(() => {}); clearTimeout(timer); delete window.${session} }
  })()
  return 'ok'
})()`
}

export function jsonPageProgram(url: string, body?: string, session = SESSION_VAR, protocol: BridgeJsonProtocol = 'json', expectedUserId?: string): string {
  // Only the identity read itself can return an upstream refusal to the client
  // classifier. A business request's internal guard must always stop dispatch.
  const identity = pageIdentityGuard(url, expectedUserId, body === undefined)
  let im = false
  if (protocol === 'im') {
    try {
      const target = new URL(url)
      im = target.origin === 'https://www.doubao.com' && target.pathname.startsWith('/im/')
    } catch { /* Invalid URLs retain the ordinary JSON profile. */ }
  }
  const headers = im
    ? { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str' }
    : { 'Content-Type': 'application/json', 'agw-js-conv': 'str' }
  const init = body === undefined
    ? `{ method: 'GET', headers: {}, signal: ctl.signal, redirect: 'error' }`
    : `{ method: 'POST', headers: ${JSON.stringify(headers)}, body: ${JSON.stringify(body)}, signal: ctl.signal, redirect: 'error' }`
  return `(async () => {
  const ctl = new AbortController()
  window.${session} = { cancel: () => ctl.abort() }
  const timer = setTimeout(() => ctl.abort(), 30000)
  try {
    ${identity.program}
    ${identity.reuse && body === undefined ? 'return verifiedIdentityResult' : ''}
    const res = await fetch(${JSON.stringify(url)}, ${init})
    const text = await res.text()
    return { status: res.status, text }
  } catch (e) { return e && (e.bridgeIdentityCode === 'BRIDGE_ACCOUNT_MISMATCH' || e.bridgeIdentityCode === 'BRIDGE_IDENTITY_UNCONFIRMED') ? { status: 0, text: '', identityError: e.bridgeIdentityCode } : { status: 0, text: String(e) } }
  finally { clearTimeout(timer); delete window.${session} }
})()`
}

export async function* bridgeStream({ url, body, port = DEFAULT_BRIDGE_PORT, signal, onResponse, expectedUserId }: { url: string; body: string; port?: number; signal?: AbortSignal; onResponse?: (response: BridgeResponseMetadata) => void; expectedUserId?: string }): AsyncIterable<string> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  const cdp = await connect(port, signal)
  if (!cdp) throw new Error('no doubao client listening')
  const requestId = randomUUID().replaceAll('-', '')
  const binding = `${PUSH_BINDING}_${requestId}`
  const session = `${SESSION_VAR}_${requestId}`
  const queue: string[] = []
  let notify: (() => void) | undefined
  let finished = false
  let failure: Error | undefined
  let responseSeen = false
  let cleanupSent: Promise<void> | undefined
  const cleanup = (): Promise<void> => cleanupSent ??= cleanupPageRequest(cdp, session, binding)
  const wake = (): void => { const wake = notify; notify = undefined; wake?.() }
  const off = cdp.on(message => {
    if (message.method === '__closed') { finished = true; failure ??= new Error('client page closed'); wake(); return }
    if (message.method !== 'Runtime.bindingCalled') return
    const params = record(message.params)
    if (params?.name !== binding) return
    let payload: Record<string, unknown> | undefined
    try { payload = record(JSON.parse(String(params.payload ?? 'null'))) } catch { return }
    if (payload?.t === 'h' && !responseSeen && typeof payload.s === 'number' && Number.isInteger(payload.s) && payload.s >= 100 && payload.s <= 599 && typeof payload.c === 'string') {
      responseSeen = true
      try { onResponse?.({ status: payload.s, contentType: payload.c }) }
      catch (error) { finished = true; failure = error instanceof Error ? error : new Error('client response handler failed'); wake() }
    }
    else if (payload?.t === 'c' && typeof payload.d === 'string') queue.push(payload.d)
    else if (payload?.t === 'e') { finished = true; wake() }
    else if (payload?.t === 'x') {
      finished = true
      const code = identityErrorCode(payload.c)
      failure = code ? new BridgeIdentityError(code) : new Error(String(payload.m ?? 'client request failed'))
      wake()
    }
  })
  const onAbort = (): void => {
    finished = true
    failure = signal?.reason ?? new Error('aborted')
    void cleanup()
    wake()
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  let watchdog: ReturnType<typeof setTimeout> | undefined
  try {
    await cdp.send('Runtime.enable', {}, signal)
    await cdp.send('Runtime.addBinding', { name: binding }, signal)
    const started = await cdp.send('Runtime.evaluate', { expression: streamPageProgram(url, body, binding, session, expectedUserId), returnByValue: true }, signal)
    if (started.exceptionDetails) throw new Error('client rejected the request program')
    watchdog = setTimeout(() => { if (finished) return; finished = true; failure = new Error('client bridge timed out waiting for the response to finish'); wake() }, 200_000)
    watchdog.unref?.()
    for (;;) {
      while (queue.length) yield queue.shift()!
      if (finished) break
      await new Promise<void>(resolve => { notify = resolve; const timer = setTimeout(resolve, 250); timer.unref?.() })
    }
    while (queue.length) yield queue.shift()!
    if (failure) throw failure
  } finally {
    if (watchdog) clearTimeout(watchdog)
    signal?.removeEventListener?.('abort', onAbort)
    off()
    await cleanup()
    cdp.close()
  }
}

export async function bridgeJson({ url, body, port = DEFAULT_BRIDGE_PORT, signal, protocol, expectedUserId }: { url: string; body?: string; port?: number; signal?: AbortSignal; protocol?: BridgeJsonProtocol; expectedUserId?: string }): Promise<BridgeJsonResult> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  const cdp = await connect(port, signal)
  if (!cdp) throw new Error('no doubao client listening')
  const session = `${SESSION_VAR}_${randomUUID().replaceAll('-', '')}`
  let cleanupSent: Promise<void> | undefined
  const cleanup = (): Promise<void> => cleanupSent ??= cleanupPageRequest(cdp, session)
  const onAbort = (): void => { void cleanup() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await cdp.send('Runtime.evaluate', { expression: jsonPageProgram(url, body, session, protocol, expectedUserId), awaitPromise: true, returnByValue: true }, signal)
    const value = record(record(result.result)?.value)
    const code = identityErrorCode(value?.identityError)
    if (code) throw new BridgeIdentityError(code)
    if (!value || typeof value.status !== 'number' || typeof value.text !== 'string') throw new Error('client bridge returned no result')
    return { status: value.status, text: value.text }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await cleanup()
    cdp.close()
  }
}

export const liveBridge: BridgeTransport = {
  available: bridgeAvailable,
  ensure: ensureBridge,
  stream: async function* (url, body, port, signal, onResponse, expectedUserId) { yield* bridgeStream({ url, body, port, signal, onResponse, expectedUserId }) },
  json: (url, body, port, signal, protocol, expectedUserId) => bridgeJson({ url, body, port, signal, protocol, expectedUserId }),
}
