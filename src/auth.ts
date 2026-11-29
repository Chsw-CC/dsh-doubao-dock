/** Independent browser sign-in. This module never reads an existing browser/app profile. */
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { DoubaoSessionSecret, SessionIdentity } from './types.js'

export const DOUBAO_LOGIN_URL = 'https://www.doubao.com/chat/'
export const DOUBAO_ACCOUNT_URL = 'https://www.doubao.com/passport/account/info/v2/?aid=497858&device_platform=web'
export type LoginState = 'idle' | 'starting' | 'waiting' | 'success' | 'cancelled' | 'error'
export interface LoginStatus { state: LoginState; message: string; startedAt?: string; expiresAt?: string; accountName?: string }
export type DoubaoIdentity = SessionIdentity
export class AuthError extends Error {
  constructor(message: string, readonly code: string, readonly status = 400) { super(message); this.name = 'AuthError' }
}
interface BrowserSnapshot { cookie: string; userAgent: string; referer?: string; secChUa?: string; query?: Record<string, string>; capturedAt: string }
export interface LoginBrowser {
  snapshot(signal: AbortSignal): Promise<BrowserSnapshot | undefined>
  close(): Promise<void>
  progress?(): string
}
export interface BrowserLoginOptions {
  directory: string
  onSession: (secret: DoubaoSessionSecret, identity: DoubaoIdentity) => void | Promise<void>
  timeoutMs?: number
  pollIntervalMs?: number
  fetch?: typeof fetch
  launch?: (options: { directory: string; signal: AbortSignal }) => Promise<LoginBrowser>
}
const ACTIVE = new Set<LoginState>(['starting', 'waiting'])
const CORE_COOKIES = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt']
const VOLATILE_QUERY = new Set(['mstoken', 'ms_token', 'a_bogus', 'x-bogus', '_signature', 'web_tab_id', 'local_conversation_id', 'conversation_id', 'request_id'])

/** Only stable identity fields survive; signatures, tokens and arbitrary query values do not. */
export function sanitizeIdentityQuery(value: Record<string, unknown> | URLSearchParams): Record<string, string> {
  const entries = value instanceof URLSearchParams ? [...value.entries()] : Object.entries(value)
  return Object.fromEntries(entries.slice(0, 100).filter(([key, v]) => /^[a-zA-Z0-9_-]{1,100}$/.test(key) && !VOLATILE_QUERY.has(key.toLowerCase()) && !/(?:token|secret|password|cookie|authorization|api[_-]?key|sessionid)/i.test(key) && typeof v === 'string' && v.length <= 1024 && !/[\r\n\u0000]/.test(v))) as Record<string, string>
}

/** Accept a Cookie header, never cURL text or another site's stored cookie database. */
export function parseCookieHeader(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 65_536 || /[\r\n\u0000-\u001f\u007f]/.test(raw)) throw new AuthError('Cookie 格式无效，请粘贴完整的 Cookie 请求头值。', 'INVALID_COOKIE')
  const source = raw.trim().replace(/^cookie\s*:\s*/i, '')
  const pairs = new Map<string, string>()
  for (const part of source.split(';')) {
    if (!part.trim()) continue
    const at = part.indexOf('=')
    const name = part.slice(0, at).trim(), value = part.slice(at + 1).trim()
    if (at <= 0 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || !value || /[;\s]/.test(value)) throw new AuthError('Cookie 格式无效，请复制请求头中的 name=value 内容。', 'INVALID_COOKIE')
    pairs.set(name, value)
  }
  if (!pairs.has('sessionid')) throw new AuthError('Cookie 缺少 sessionid，请重新登录豆包并复制完整的 Cookie 请求头值。', 'INVALID_COOKIE')
  return [...pairs].map(([name, value]) => `${name}=${value}`).join('; ')
}

function sessionSecret(raw: BrowserSnapshot): DoubaoSessionSecret {
  const cookie = parseCookieHeader(raw.cookie)
  if (typeof raw.userAgent !== 'string' || !raw.userAgent.trim() || raw.userAgent.length > 1024 || /[\r\n\u0000]/.test(raw.userAgent)) throw new AuthError('请同时提供同一浏览器的 User-Agent，或使用浏览器登录。', 'INVALID_IDENTITY')
  let referer = DOUBAO_LOGIN_URL
  if (raw.referer) {
    try { const url = new URL(raw.referer); if (url.origin !== 'https://www.doubao.com' || url.username || url.password) throw new Error(); url.hash = ''; referer = url.href }
    catch { throw new AuthError('Referer 必须是 https://www.doubao.com 下的页面地址。', 'INVALID_IDENTITY') }
  }
  const query = sanitizeIdentityQuery(raw.query ?? {})
  if (!query.aid || !query.device_id) throw new AuthError('缺少同次登录浏览器的 aid 或 device_id。请使用浏览器登录，并在该窗口的工作模式发送一条自选消息以采集身份。', 'IDENTITY_REQUIRED')
  const secChUa = typeof raw.secChUa === 'string' && raw.secChUa.length <= 1024 && !/[\r\n\u0000]/.test(raw.secChUa) ? raw.secChUa : undefined
  return { cookie, userAgent: raw.userAgent.trim(), referer, ...(secChUa ? { secChUa } : {}), ...(Object.keys(query).length ? { query } : {}), capturedAt: new Date().toISOString() }
}

/** A successful JSON account response, rather than the presence of a cookie, proves sign-in. */
export async function verifySession(secret: DoubaoSessionSecret, options: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<DoubaoIdentity> {
  const signal = AbortSignal.any([AbortSignal.timeout(10_000), ...(options.signal ? [options.signal] : [])])
  let response: Response
  try {
    response = await (options.fetch ?? fetch)(DOUBAO_ACCOUNT_URL, {
      headers: { cookie: secret.cookie, 'user-agent': secret.userAgent, referer: DOUBAO_LOGIN_URL, accept: 'application/json', ...(secret.secChUa ? { 'sec-ch-ua': secret.secChUa } : {}) },
      signal, redirect: 'error',
    })
  } catch {
    if (signal.aborted) throw new AuthError('登录验证已取消或超时，请重试。', options.signal?.aborted ? 'ABORTED' : 'TIMEOUT', 504)
    throw new AuthError('无法验证豆包登录状态，请检查网络后重试。', 'NETWORK', 502)
  }
  if (response.status === 401 || response.status === 403) throw new AuthError('豆包未接受当前登录会话，请重新登录并完成页面验证。', 'SESSION_EXPIRED', 401)
  if (response.status === 429) throw new AuthError('豆包暂时限制了验证请求，请稍后重试。', 'RATE_LIMITED', 429)
  if (!response.ok) throw new AuthError('豆包账号服务暂时不可用，请稍后重试。', 'UPSTREAM_ERROR', 502)
  let payload: Record<string, unknown>
  try {
    const text = await response.text()
    if (text.length > 1_048_576) throw new Error()
    payload = JSON.parse(text) as Record<string, unknown>
  } catch { throw new AuthError('豆包账号服务返回了无法识别的结果，请稍后重试；若持续失败，可能需要更新插件。', 'INVALID_RESPONSE', 502) }
  const data = payload?.data as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.name !== 'string' || !data.name.trim() || (data.error_code !== undefined && Number(data.error_code) !== 0)) throw new AuthError('豆包登录未完成或已失效，请在浏览器中重新登录。', 'SESSION_EXPIRED', 401)
  const id = data.user_id_str ?? data.user_id ?? data.uid
  const avatar = data.avatar_url ?? data.avatar
  return { nickname: data.name.slice(0, 100), ...(typeof id === 'string' || typeof id === 'number' ? { userId: String(id).slice(0, 100) } : {}), ...(typeof avatar === 'string' && /^https:\/\//.test(avatar) ? { avatarUrl: avatar.slice(0, 2048) } : {}) }
}

/** Start is user-triggered; public state contains no credential or browser-debug address. */
export class BrowserLoginManager {
  private current: LoginStatus = { state: 'idle', message: '尚未开始登录' }
  private controller?: AbortController
  private browser?: LoginBrowser
  private generation = 0
  private readonly timeoutMs: number
  private readonly pollMs: number
  constructor(private readonly options: BrowserLoginOptions) {
    this.timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 300_000, 600_000))
    this.pollMs = Math.max(10, options.pollIntervalMs ?? 1500)
  }
  status(): LoginStatus { return { ...this.current } }
  start(): LoginStatus {
    if (ACTIVE.has(this.current.state)) return this.status()
    const generation = ++this.generation
    const controller = new AbortController()
    this.controller = controller
    const startedAt = new Date().toISOString()
    this.current = { state: 'starting', startedAt, expiresAt: new Date(Date.now() + this.timeoutMs).toISOString(), message: '正在打开独立登录浏览器…' }
    void this.run(generation, controller).catch(() => { /* run owns sanitized public error reporting. */ })
    return this.status()
  }
  async cancel(): Promise<LoginStatus> {
    ++this.generation
    this.controller?.abort()
    this.controller = undefined
    const browser = this.browser
    this.browser = undefined
    if (ACTIVE.has(this.current.state)) this.current = { state: 'cancelled', message: '已取消登录，未保存未完成的会话。' }
    await browser?.close().catch(() => {})
    return this.status()
  }
  async importCookie(cookie: string, identity: { userAgent: string; referer?: string; secChUa?: string; query?: Record<string, string> }): Promise<LoginStatus> {
    if (ACTIVE.has(this.current.state)) throw new AuthError('请先完成或取消当前登录。', 'LOGIN_BUSY', 409)
    const secret = sessionSecret({ cookie, ...identity, capturedAt: new Date().toISOString() })
    const generation = ++this.generation
    const controller = new AbortController()
    this.controller = controller
    this.current = { state: 'waiting', message: '正在验证手动导入的豆包会话…', startedAt: new Date().toISOString() }
    try {
      const account = await verifySession(secret, { fetch: this.options.fetch, signal: controller.signal })
      controller.signal.throwIfAborted()
      if (generation !== this.generation) return this.status()
      await this.options.onSession(secret, account)
      if (generation === this.generation) this.current = { state: 'success', message: '豆包账号已连接。', accountName: account.nickname }
    } catch (error) {
      if (generation === this.generation) this.current = { state: 'error', message: safeMessage(error) }
      throw error instanceof AuthError ? error : new AuthError('无法保存豆包会话，请检查本机配置目录后重试。', 'SAVE_FAILED', 500)
    } finally { if (generation === this.generation) this.controller = undefined }
    return this.status()
  }
  private async run(generation: number, controller: AbortController): Promise<void> {
    let browser: LoginBrowser | undefined
    const timed = AbortSignal.timeout(this.timeoutMs)
    const signal = AbortSignal.any([controller.signal, timed])
    try {
      browser = await (this.options.launch ?? launchLoginBrowser)({ directory: this.options.directory, signal })
      signal.throwIfAborted()
      if (generation !== this.generation) return
      this.browser = browser
      this.current = { ...this.current, state: 'waiting', message: '请在弹出的浏览器中扫码或使用手机号登录豆包。' }
      let lastRejectedCookie: string | undefined
      while (!signal.aborted) {
        const snapshot = await browser.snapshot(signal)
        if (!snapshot && browser.progress) this.current = { ...this.current, state: 'waiting', message: browser.progress() }
        if (snapshot && snapshot.cookie !== lastRejectedCookie) {
          let account: DoubaoIdentity
          const secret = sessionSecret(snapshot)
          this.current = { ...this.current, state: 'waiting', message: '已检测到会话，正在验证账号…' }
          try { account = await verifySession(secret, { fetch: this.options.fetch, signal }) }
          catch (error) {
            if (error instanceof AuthError && error.code === 'SESSION_EXPIRED') {
              lastRejectedCookie = snapshot.cookie
              this.current = { ...this.current, state: 'waiting', message: '登录尚未完成，请在浏览器中继续完成验证。' }
              await delay(this.pollMs, undefined, { signal }); continue
            }
            throw error
          }
          signal.throwIfAborted()
          if (generation !== this.generation) return
          await this.options.onSession(secret, account)
          if (generation === this.generation) this.current = { state: 'success', message: '豆包账号已连接，可返回设置查看账号。', accountName: account.nickname }
          return
        }
        await delay(this.pollMs, undefined, { signal })
      }
      signal.throwIfAborted()
    } catch (error) {
      if (generation === this.generation) this.current = { state: controller.signal.aborted ? 'cancelled' : 'error', message: timed.aborted ? '等待登录超时，请重新发起登录。' : safeMessage(error) }
    } finally {
      await browser?.close().catch(() => {})
      if (generation === this.generation) { this.browser = undefined; this.controller = undefined }
    }
  }
}
function safeMessage(error: unknown): string { return error instanceof AuthError ? error.message : '登录过程未完成，请关闭登录窗口后重试。' }

export function browserCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const explicit = env.DOUBAO_BROWSER_PATH && (platform === 'win32' ? win32.isAbsolute(env.DOUBAO_BROWSER_PATH) : isAbsolute(env.DOUBAO_BROWSER_PATH)) ? [env.DOUBAO_BROWSER_PATH] : []
  if (platform === 'darwin') return [...explicit, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'), join(home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')]
  if (platform === 'win32') {
    const roots = [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, 'C:\\Program Files', 'C:\\Program Files (x86)'].filter((v): v is string => Boolean(v))
    return [...new Set([...explicit, ...roots.flatMap(root => [win32.join(root, 'Google/Chrome/Application/chrome.exe'), win32.join(root, 'Microsoft/Edge/Application/msedge.exe')])])]
  }
  return [...explicit, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/opt/google/chrome/chrome']
}

interface CdpFrame { id?: number; result?: Record<string, unknown>; error?: unknown; method?: string; sessionId?: string; params?: Record<string, unknown> }
class CdpConnection {
  private next = 0
  private pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  readonly socket: WebSocket
  onEvent?: (frame: CdpFrame) => void
  private constructor(url: string) {
    this.socket = new WebSocket(url)
    this.socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return
      let frame: CdpFrame
      try { frame = JSON.parse(event.data) as CdpFrame } catch { return }
      if (frame.id !== undefined) {
        const request = this.pending.get(frame.id)
        if (!request) return
        this.pending.delete(frame.id); clearTimeout(request.timer)
        if (frame.error) request.reject(new AuthError('无法读取独立登录浏览器的状态。', 'BROWSER_PROTOCOL', 502))
        else request.resolve(frame.result ?? {})
      } else { this.onEvent?.(frame) }
    })
    this.socket.addEventListener('close', () => this.rejectPending())
    this.socket.addEventListener('error', () => this.rejectPending())
  }
  static async connect(url: string, signal: AbortSignal): Promise<CdpConnection> {
    const connection = new CdpConnection(url)
    await new Promise<void>((resolve, reject) => {
      const abort = () => { cleanup(); connection.close(); reject(new AuthError('登录已取消。', 'ABORTED')) }
      const timer = setTimeout(() => { cleanup(); connection.close(); reject(new AuthError('独立登录浏览器连接超时。', 'BROWSER_TIMEOUT', 504)) }, 10_000)
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort) }
      connection.socket.addEventListener('open', () => { cleanup(); resolve() }, { once: true })
      connection.socket.addEventListener('error', () => { cleanup(); reject(new AuthError('无法连接独立登录浏览器。', 'BROWSER_PROTOCOL', 502)) }, { once: true })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    return connection
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++this.next
      const timer = setTimeout(() => { this.pending.delete(id); reject(new AuthError('读取登录浏览器超时。', 'BROWSER_TIMEOUT', 504)) }, 5000)
      this.pending.set(id, { resolve, reject, timer })
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) }
      catch { this.pending.delete(id); clearTimeout(timer); reject(new AuthError('登录浏览器已经关闭。', 'BROWSER_CLOSED')) }
    })
  }
  close(): void { this.rejectPending(); try { this.socket.close() } catch { /* socket already closed */ } }
  private rejectPending(): void {
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new AuthError('独立登录浏览器已经关闭。', 'BROWSER_CLOSED')) }
    this.pending.clear()
  }
}

/** Native launcher is called only by an explicit login action, never at module load. */
export async function launchLoginBrowser(options: { directory: string; signal: AbortSignal }): Promise<LoginBrowser> {
  const executable = browserCandidates().find(path => existsSync(path))
  if (!executable) throw new AuthError('未找到 Chrome 或 Edge。请安装其中一个浏览器，或通过 DOUBAO_BROWSER_PATH 指定浏览器。', 'BROWSER_NOT_FOUND')
  options.signal.throwIfAborted()
  mkdirSync(options.directory, { recursive: true, mode: 0o700 })
  const profile = mkdtempSync(join(options.directory, 'login-browser-'))
  const child = spawn(executable, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--new-window', DOUBAO_LOGIN_URL], { stdio: 'ignore', windowsHide: false, detached: false, shell: false })
  let exited = false
  child.once('exit', () => { exited = true })
  child.once('error', () => { exited = true })
  let cdp: CdpConnection | undefined
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await cdp?.call('Browser.close').catch(() => {})
    cdp?.close()
    await terminateBrowser(child)
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await delay(200) }
    }
  }
  const abort = () => { void close() }
  options.signal.addEventListener('abort', abort, { once: true })
  try {
    let wsUrl: string | undefined
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline && !exited) {
      options.signal.throwIfAborted()
      try {
        const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/)
        if (/^[0-9]+$/.test(port ?? '') && Number(port) > 0 && Number(port) < 65536 && /^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(path ?? '')) { wsUrl = `ws://127.0.0.1:${port}${path}`; break }
      } catch { /* The newly launched browser has not written its own port yet. */ }
      await delay(100, undefined, { signal: options.signal })
    }
    if (!wsUrl) throw new AuthError('独立登录浏览器未能启动，请关闭登录窗口后重试。', 'BROWSER_START_FAILED')
    cdp = await CdpConnection.connect(wsUrl, options.signal)
    const version = await cdp.call('Browser.getVersion')
    const userAgent = typeof version.userAgent === 'string' ? version.userAgent : ''
    let identity: Pick<BrowserSnapshot, 'userAgent' | 'referer' | 'secChUa' | 'query'> = { userAgent, referer: DOUBAO_LOGIN_URL }
    const sessions = new Set<string>()
    let identityPriority = 0
    let identityPending = false
    cdp.onEvent = frame => {
      if (frame.method !== 'Network.requestWillBeSent' || !frame.sessionId || !sessions.has(frame.sessionId)) return
      const request = frame.params?.request as { url?: unknown; headers?: Record<string, unknown> } | undefined
      if (!request || typeof request.url !== 'string') return
      let url: URL
      try { url = new URL(request.url) } catch { return }
      if (url.origin !== 'https://www.doubao.com' || !url.searchParams.has('aid')) return
      const priority = url.pathname === '/chat/completion' ? 3 : url.pathname.startsWith('/alice/') ? 2 : url.searchParams.has('device_id') ? 1 : 0
      if (priority === 0) return
      const query = sanitizeIdentityQuery(url.searchParams)
      const complete = Boolean(query.aid && query.device_id)
      if (identity.query?.aid && identity.query.device_id && (!complete || priority < identityPriority)) return
      identityPriority = complete ? priority : 0
      const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
      const observedUa = headers['user-agent']
      const secChUa = headers['sec-ch-ua']
      const observedReferer = headers.referer
      let referer = DOUBAO_LOGIN_URL
      if (typeof observedReferer === 'string') { try { const parsed = new URL(observedReferer); if (parsed.origin === 'https://www.doubao.com' && !parsed.username && !parsed.password) { parsed.hash = ''; referer = parsed.href } } catch { /* Keep the fixed official page. */ } }
      identity = { userAgent: typeof observedUa === 'string' ? observedUa : userAgent, referer, query: { ...(identity.query ?? {}), ...query }, ...(typeof secChUa === 'string' ? { secChUa } : {}) }
    }
    const attachPages = async () => {
      const result = await cdp!.call('Target.getTargets')
      const targets = Array.isArray(result.targetInfos) ? result.targetInfos as Array<{ targetId?: unknown; type?: unknown; url?: unknown }> : []
      for (const target of targets) {
        if (target.type !== 'page' || typeof target.targetId !== 'string' || typeof target.url !== 'string' || !/^https:\/\/www\.doubao\.com\//.test(target.url)) continue
        if (attachedTargets.has(target.targetId)) continue
        const attached = await cdp!.call('Target.attachToTarget', { targetId: target.targetId, flatten: true })
        if (typeof attached.sessionId !== 'string') continue
        attachedTargets.add(target.targetId); sessions.add(attached.sessionId)
        await cdp!.call('Network.enable', {}, attached.sessionId)
        await cdp!.call('Page.reload', { ignoreCache: false }, attached.sessionId)
      }
    }
    const attachedTargets = new Set<string>()
    return {
      async snapshot(signal) {
        signal.throwIfAborted()
        if (exited) throw new AuthError('登录浏览器已关闭，登录未完成。', 'BROWSER_CLOSED')
        await attachPages()
        const result = await cdp!.call('Storage.getCookies')
        const rows = Array.isArray(result.cookies) ? result.cookies as Array<{ name?: unknown; value?: unknown; domain?: unknown; expires?: unknown }> : []
        const cookies = new Map<string, string>()
        rows.sort((a, b) => String(b.domain).length - String(a.domain).length)
        for (const row of rows) {
          const domain = typeof row.domain === 'string' ? row.domain.replace(/^\./, '') : ''
          if (!(domain === 'doubao.com' || domain === 'www.doubao.com') || typeof row.name !== 'string' || typeof row.value !== 'string' || (typeof row.expires === 'number' && row.expires > 0 && row.expires * 1000 < Date.now())) continue
          if (!cookies.has(row.name)) cookies.set(row.name, row.value)
        }
        if (!CORE_COOKIES.every(name => Boolean(cookies.get(name)))) return undefined
        if (!identity.query?.aid || !identity.query.device_id) { identityPending = true; return undefined }
        identityPending = false
        return { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '), ...identity, capturedAt: new Date().toISOString() }
      },
      async close() { options.signal.removeEventListener('abort', abort); await close() },
      progress: () => identityPending ? '已检测到登录会话，仍需获取工作模式的请求参数。请在此浏览器切到「工作」并手动发送一条消息，插件不会自动发送。' : '请在弹出的独立浏览器中扫码或使用手机号登录豆包。',
    }
  } catch (error) { options.signal.removeEventListener('abort', abort); await close(); throw error }
}
async function terminateBrowser(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    await new Promise<void>(resolve => { execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolve()) })
  } else {
    try { child.kill('SIGTERM') } catch { /* already closed */ }
    await Promise.race([new Promise<void>(resolve => { child.once('exit', () => resolve()) }), delay(1000)])
    if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL') } catch { /* already closed */ } }
  }
}
