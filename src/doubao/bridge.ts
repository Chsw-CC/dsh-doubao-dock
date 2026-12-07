/**
 * Signed-request bridge through the official Doubao desktop client.
 *
 * Doubao's risk engine wants an `a_bogus` + `msToken` pair on every request once
 * the account is under scrutiny. Both are minted by native code inside the
 * official client: its page's own `fetch` is wrapped by a preload hook that
 * appends them, and no script on disk carries the algorithm. A plain Node request
 * is therefore refused with 710022004 no matter how closely it imitates the
 * client's payload.
 *
 * This module drives the client over the DevTools protocol and lets the page
 * perform the fetch itself, so its own hook adds the signature. Each body chunk
 * is pushed back through a Runtime binding as soon as it arrives, which keeps
 * streaming intact. The bridge is optional infrastructure: when no client is
 * reachable the caller keeps the direct request and reports the refusal.
 */
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { join, posix } from 'node:path'
import { record } from './protocol.js'

export const DEFAULT_BRIDGE_PORT = 9222
/** A human confirmation must not consume the whole generation deadline. */
const BRIDGE_CONFIRM_TIMEOUT_MS = 30_000
const PUSH_BINDING = '__dshDoubaoDockPush'
const SESSION_VAR = '__dshDoubaoDockSession'

export interface BridgeJsonResult { status: number; text: string }

export interface BridgeTransport {
  available(port: number): Promise<boolean>
  ensure(port: number, options?: BridgeEnsureOptions): Promise<boolean>
  stream(url: string, body: string, port: number, signal?: AbortSignal): AsyncIterable<string>
  json(url: string, body: string | undefined, port: number, signal?: AbortSignal): Promise<BridgeJsonResult>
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

/** A running process is the best source; install records and known paths follow. */
export async function discoverClientExe(platform = process.platform, env = process.env): Promise<string | undefined> {
  if (env.DOUBAO_DOCK_CLIENT_PATH && existsSync(env.DOUBAO_DOCK_CLIENT_PATH)) return env.DOUBAO_DOCK_CLIENT_PATH
  if (platform === 'darwin') {
    try {
      const { stdout } = await run('mdfind', ['kMDItemFSName == "Doubao.app"'], 6000)
      for (const app of stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
        const executable = posix.join(app, 'Contents', 'MacOS', 'Doubao')
        if (existsSync(executable)) return executable
      }
    } catch { /* Spotlight unavailable; try the running process. */ }
    try {
      const { stdout } = await run('ps', ['-axo', 'command='], 6000)
      const match = stdout.match(/(\/[^\n ]*Doubao\.app\/Contents\/MacOS\/Doubao)(?=\s|$)/)
      if (match && existsSync(match[1])) return match[1]
    } catch { /* Not running; probe the default location below. */ }
  } else if (platform === 'linux') {
    for (const [file, args] of [['which', ['doubao']], ['pgrep', ['-a', 'doubao']]] as const) {
      try {
        const { stdout } = await run(file, [...args], 6000)
        const line = stdout.split(/\r?\n/).map(value => value.trim()).find(Boolean)
        const executable = line?.split(/\s+/)[0]
        if (executable && existsSync(executable)) return executable
      } catch { /* Try the next probe. */ }
    }
  } else {
    const roots = [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)']].filter((value): value is string => Boolean(value))
    for (const root of roots) {
      for (const executable of [join(root, 'Doubao', 'app', 'Doubao.exe'), join(root, 'Doubao', 'Doubao.exe')]) if (existsSync(executable)) return executable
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
  const executable = await discoverClientExe(platform, env).catch(() => undefined)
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

/** The program that runs inside the client page; the preload hook signs this fetch. */
export function streamPageProgram(url: string, body: string, binding = PUSH_BINDING, session = SESSION_VAR): string {
  return `(() => {
  const push = window.${binding}
  const send = (o) => { try { push(JSON.stringify(o)) } catch (e) {} }
  const ctl = new AbortController()
  window.${session} = { cancel: () => ctl.abort() }
  const timer = setTimeout(() => ctl.abort(), 180000)
  ;(async () => {
    try {
      const res = await fetch(${JSON.stringify(url)}, { method: 'POST', headers: { 'Content-Type': 'application/json', 'agw-js-conv': 'str' }, body: ${JSON.stringify(body)}, signal: ctl.signal })
      if (!res.ok || !res.body) { send({ t: 'x', m: 'http ' + res.status }); return }
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        send({ t: 'c', d: dec.decode(value, { stream: true }) })
      }
      const tail = dec.decode()
      if (tail) send({ t: 'c', d: tail })
      reader.cancel().catch(() => {})
      send({ t: 'e' })
    } catch (e) { send({ t: 'x', m: String(e) }) }
    finally { clearTimeout(timer); delete window.${session} }
  })()
  return 'ok'
})()`
}

export function jsonPageProgram(url: string, body?: string, session = SESSION_VAR): string {
  const init = body === undefined
    ? `{ method: 'GET', headers: {}, signal: ctl.signal }`
    : `{ method: 'POST', headers: ${JSON.stringify({ 'Content-Type': 'application/json', 'agw-js-conv': 'str' })}, body: ${JSON.stringify(body)}, signal: ctl.signal }`
  return `(async () => {
  const ctl = new AbortController()
  window.${session} = { cancel: () => ctl.abort() }
  const timer = setTimeout(() => ctl.abort(), 30000)
  try {
    const res = await fetch(${JSON.stringify(url)}, ${init})
    const text = await res.text()
    return { status: res.status, text }
  } catch (e) { return { status: 0, text: String(e) } }
  finally { clearTimeout(timer); delete window.${session} }
})()`
}

export async function* bridgeStream({ url, body, port = DEFAULT_BRIDGE_PORT, signal }: { url: string; body: string; port?: number; signal?: AbortSignal }): AsyncIterable<string> {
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
    if (payload?.t === 'c' && typeof payload.d === 'string') queue.push(payload.d)
    else if (payload?.t === 'e') { finished = true; wake() }
    else if (payload?.t === 'x') { finished = true; failure = new Error(String(payload.m ?? 'client request failed')); wake() }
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
    const started = await cdp.send('Runtime.evaluate', { expression: streamPageProgram(url, body, binding, session), returnByValue: true }, signal)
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

export async function bridgeJson({ url, body, port = DEFAULT_BRIDGE_PORT, signal }: { url: string; body?: string; port?: number; signal?: AbortSignal }): Promise<BridgeJsonResult> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  const cdp = await connect(port, signal)
  if (!cdp) throw new Error('no doubao client listening')
  const session = `${SESSION_VAR}_${randomUUID().replaceAll('-', '')}`
  let cleanupSent: Promise<void> | undefined
  const cleanup = (): Promise<void> => cleanupSent ??= cleanupPageRequest(cdp, session)
  const onAbort = (): void => { void cleanup() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await cdp.send('Runtime.evaluate', { expression: jsonPageProgram(url, body, session), awaitPromise: true, returnByValue: true }, signal)
    const value = record(result.result)?.value as BridgeJsonResult | undefined
    if (!value || typeof value.status !== 'number' || typeof value.text !== 'string') throw new Error('client bridge returned no result')
    return value
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await cleanup()
    cdp.close()
  }
}

export const liveBridge: BridgeTransport = {
  available: bridgeAvailable,
  ensure: ensureBridge,
  stream: async function* (url, body, port, signal) { yield* bridgeStream({ url, body, port, signal }) },
  json: (url, body, port, signal) => bridgeJson({ url, body, port, signal }),
}
