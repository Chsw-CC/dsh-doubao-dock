/**
 * Upload inbound images through the official Doubao page.
 *
 * The page owns the uploader: it obtains its own short-lived upload token and
 * sends the resulting object key with the chat message. Reproducing that
 * signature outside the page has repeatedly produced rejected uploads, so this
 * path is deliberately a browser-first fallback rather than another signer.
 */
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launchCheckinBrowser, type CheckinBrowserRuntime } from './browser-checkin.js'
import { DOUBAO_ORIGIN } from './protocol.js'
import type { DoubaoSessionSecret } from '../types.js'
import { ImageInputError, MAX_INPUT_IMAGE_BYTES, MAX_INPUT_IMAGES, validateWorkImages, type UploadedWorkImage, type WorkInputImage } from './image-input.js'

const UPLOAD_PATH = '/upload/v1/'
const DEFAULT_TIMEOUT_MS = 45_000
const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/avif': 'avif', 'image/heic': 'heic' }
const extensionOf = (mediaType: string): string | undefined => EXTENSIONS[mediaType.toLowerCase()]

export interface PageImageUploadOptions {
  session: DoubaoSessionSecret
  directory: string
  signal: AbortSignal
  timeoutMs?: number
  /** @internal Deterministic offline browser tests. */
  launch?: typeof launchCheckinBrowser
}

/** Extract the object key the chat attachment block expects from an upload URL. */
export function pageUploadUri(value: string): string | undefined {
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  if (url.origin !== DOUBAO_ORIGIN) return undefined
  const at = url.pathname.indexOf(UPLOAD_PATH)
  if (at < 0) return undefined
  let uri: string
  try { uri = decodeURIComponent(url.pathname.slice(at + UPLOAD_PATH.length)) } catch { return undefined }
  if (!uri || uri.length > 2048 || !/^[A-Za-z0-9][\w./~-]*$/.test(uri)) return undefined
  if (uri.split('/').some(part => part === '.' || part === '..')) return undefined
  return uri
}

function filename(image: WorkInputImage, index: number): string {
  const extension = extensionOf(image.mediaType)
  if (!extension) throw new ImageInputError('图片格式无效。', 'INVALID_IMAGE', 400)
  const base = (image.name?.split(/[\\/]/).at(-1) || `image-${index + 1}`)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').slice(0, 180) || `image-${index + 1}`
  return base.toLowerCase().endsWith(`.${extension}`) ? base : `${base}.${extension}`
}

function pageFailure(detail: string): ImageInputError {
  return new ImageInputError(`无法通过豆包官方页面上传图片。${detail}`, 'IMAGE_UPLOAD_FAILED', 502)
}

interface DragRect { x: number; y: number }

/** Upload images sequentially so each object key is matched to exactly one input image. */
export async function uploadWorkImagesViaPage(images: readonly WorkInputImage[], options: PageImageUploadOptions): Promise<UploadedWorkImage[]> {
  validateWorkImages(images)
  if (!images.length) return []
  if (images.length > MAX_INPUT_IMAGES) throw new ImageInputError(`单轮最多支持 ${MAX_INPUT_IMAGES} 张图片。`, 'INVALID_IMAGE', 400)
  if (images.some(image => image.data.byteLength > MAX_INPUT_IMAGE_BYTES)) throw new ImageInputError('图片超过 20 MiB。', 'INVALID_IMAGE', 400)

  options.signal.throwIfAborted()
  let runtime: CheckinBrowserRuntime | undefined
  const temp = await mkdtemp(join(tmpdir(), 'dsh-doubao-image-'))
  try {
    await chmod(temp, 0o700)
    runtime = await (options.launch ?? launchCheckinBrowser)({ directory: options.directory, signal: options.signal })
    const call = (method: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<Record<string, unknown>> =>
      runtime!.cdp.call(method, params, runtime!.sessionId, timeoutMs)
    await call('Page.enable')
    await call('Runtime.enable')
    await call('Network.enable', { maxTotalBufferSize: 16_000_000, maxResourceBufferSize: 4_000_000, enableDurableMessages: true })
    await call('Network.setUserAgentOverride', { userAgent: options.session.userAgent, acceptLanguage: 'zh-CN,zh;q=0.9' })
    const cookies = options.session.cookie.split(';').map(pair => {
      const at = pair.indexOf('='), name = pair.slice(0, at).trim(), value = pair.slice(at + 1).trim()
      return { name, value, domain: '.doubao.com', path: '/', secure: true, httpOnly: !/(?:csrf|xsrf)/i.test(name) && /^(?:session|sid(?:_|$)|uid(?:_|$)|passport)/i.test(name), sameSite: 'Lax' }
    }).filter(cookie => cookie.name && cookie.value)
    await call('Network.setCookies', { cookies })
    const navigation = await call('Page.navigate', { url: `${DOUBAO_ORIGIN}/chat/` }, 20_000)
    if (typeof navigation.errorText === 'string' && navigation.errorText) throw pageFailure('官方页面未能打开。')

    const timeoutMs = Math.max(5_000, Math.min(120_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS))
    const deadline = Date.now() + timeoutMs
    const composerRect = async (): Promise<DragRect | undefined> => {
      const probe = await call('Runtime.evaluate', {
        expression: `(() => {
          const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]')
          if (!el) return null
          const r = el.getBoundingClientRect()
          if (!r.width || !r.height) return null
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        })()`,
        returnByValue: true,
      }).catch(() => ({} as Record<string, unknown>))
      const value = (probe.result as { value?: DragRect | null } | undefined)?.value
      if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y)) return undefined
      return value
    }

    let rect: DragRect | undefined
    while (Date.now() < deadline && !rect) {
      options.signal.throwIfAborted()
      rect = await composerRect()
      if (!rect) await delay(200, undefined, { signal: options.signal })
    }
    if (!rect) throw pageFailure('未找到对话输入框；请确认本机已安装 Chrome/Edge/Chromium，并保持豆包登录。')

    const uploaded: UploadedWorkImage[] = []
    for (const [index, image] of images.entries()) {
      const name = filename(image, index)
      // Keep the temporary path independent of the user-visible name: Windows
      // rejects reserved characters that a server-side display name may contain.
      const path = join(temp, `${randomUUID()}.${extensionOf(image.mediaType)}`)
      await writeFile(path, image.data, { mode: 0o600 })
      try {
        // The composer can move after the first thumbnail is attached.
        const currentRect = await composerRect() ?? rect
        const key = await dropOne(runtime.cdp, runtime.sessionId, path, currentRect, timeoutMs, options.signal, call)
        uploaded.push({
          key, name, size: image.data.byteLength,
          ...(image.width ? { width: image.width } : {}),
          ...(image.height ? { height: image.height } : {}),
        })
      } finally {
        await rm(path, { force: true }).catch(() => {})
      }
    }
    return uploaded
  } catch (error) {
    options.signal.throwIfAborted()
    if (error instanceof ImageInputError) throw error
    throw pageFailure('请确认本机浏览器可用并保持豆包登录后重试。')
  } finally {
    if (runtime) await runtime.close().catch(() => {})
    await rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}

async function dropOne(
  cdp: CheckinBrowserRuntime['cdp'],
  sessionId: string,
  path: string,
  rect: DragRect,
  timeoutMs: number,
  signal: AbortSignal,
  call: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<string> {
  let requestId: string | undefined
  let objectKey: string | undefined
  let succeeded = false
  let finished = false
  let failure: string | undefined
  cdp.onEvent = frame => {
    if (frame.sessionId !== sessionId) return
    const params = frame.params ?? {}
    if (frame.method === 'Network.requestWillBeSent') {
      const request = params.request as { url?: unknown; method?: unknown } | undefined
      if (typeof request?.url !== 'string' || (request.method !== 'POST' && request.method !== 'PUT') || requestId) return
      const uri = pageUploadUri(request.url)
      if (!uri) return
      requestId = typeof params.requestId === 'string' ? params.requestId : undefined
      objectKey = uri
      return
    }
    if (!requestId || params.requestId !== requestId) return
    if (frame.method === 'Network.responseReceived') {
      const response = params.response as { status?: unknown } | undefined
      if (typeof response?.status === 'number' && response.status >= 200 && response.status < 300) { succeeded = true; return }
      failure = `上传请求返回 HTTP ${typeof response?.status === 'number' ? response.status : '未知'}`
    } else if (frame.method === 'Network.loadingFinished') {
      finished = true
    } else if (frame.method === 'Network.loadingFailed') {
      failure = '上传请求被浏览器中止'
    }
  }

  const data = { items: [], files: [path], dragOperationsMask: 1 }
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    signal.throwIfAborted()
    await call('Input.dispatchDragEvent', { type, x: rect.x, y: rect.y, data })
    await delay(150, undefined, { signal })
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    if (failure) throw pageFailure(failure)
    if (objectKey && requestId && succeeded && finished) {
      // Both headers and the response body must settle before the chat body
      // references the object key.
      await delay(150, undefined, { signal })
      if (failure) throw pageFailure(failure)
      if (objectKey && succeeded && finished) return objectKey
    }
    await delay(100, undefined, { signal })
  }
  throw pageFailure('上传超时，官方页面没有完成图片上传。')
}
