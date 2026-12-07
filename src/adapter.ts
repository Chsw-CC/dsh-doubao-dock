/** Native Harness adapter for the Doubao subscription account's Work mode. */
import { createHash, randomUUID } from 'node:crypto'
import type { Account, ModelConfig } from './types.js'
import { DOUBAO_PROMPT_MAX_BYTES, DoubaoClient, DoubaoError, WorkRequestError, type DoubaoClientOptions, type WorkInputImage } from './doubao/client.js'
import { mergeImage, type DoubaoImage } from './doubao/protocol.js'
import { MAX_INPUT_IMAGE_BYTES, MAX_INPUT_IMAGES } from './doubao/image-input.js'
import { createThinkingLoopGuard, thinkingGuardEnabled } from './doubao/thinking-guard.js'
import { acquireAccountGeneration } from './doubao/generation-queue.js'
import { getAccountScheduler } from './doubao/request-scheduler.js'
export { ACCOUNT_GENERATION_QUEUE_LIMIT } from './doubao/generation-queue.js'
import { buildToolContract, parseToolCalls, type InboundTool, type EmulatedToolCall } from './doubao/tools.js'
import { LlmAdapterBase } from './protocol/host.js'
import { MemoryConversationStore, type ConversationStore, type WorkConversation } from './conversations.js'

export const PROVIDER_ID = 'doubao'
export const PROVIDER_NAME = '豆包工作 · Doubao Work'
interface Block { type: string; text?: string; id?: string; name?: string; arguments?: string; [key: string]: unknown }
interface Message { role: string; content: Block[] | string; toolCallId?: string; source?: { callId?: string } }
interface Tool { name: string; description?: string; parameters?: unknown }
export interface GenerateOptions {
  model: string; messages?: Message[]; system?: string; maxTokens?: number; temperature?: number
  stop?: string[]; tools?: Tool[]; reasoningEffort?: string; signal?: AbortSignal; purpose?: string; sessionId?: string
}
export type HostChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta' | 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: Block }
  | { type: 'finish'; reason: { kind: string; failure?: { message: string; code: string; status?: number; offloadImages?: number } } }
export interface AccountPoolBinding {
  resolve: () => Account | undefined
  /** Record the failed account and select an untried member from this request's snapshot. */
  next: (error: unknown) => Account | undefined
  recordFailure?: (error: unknown) => void
}
export interface AdapterDeps {
  getAccount: () => Account | undefined
  getModels: () => ModelConfig[]
  /** Validate the bound account without changing the request-scoped selection. */
  isAccountCurrent?: (account: Account) => boolean
  bindAccountPool?: (signal?: AbortSignal) => AccountPoolBinding
  getSelectionRevision?: () => number
  /** Select a different account only for an explicit failure before upstream progress. */
  switchAccount?: (failed: Account, attemptedIds: ReadonlySet<string>, error: unknown, expectedRevision?: number) => Account | undefined
  attachments?: () => unknown
  onError?: (error: unknown, account?: Account) => void
  createClient?: (account: Account) => DoubaoClient
  clientOptions?: Partial<DoubaoClientOptions>
  conversations?: ConversationStore
  project?: () => { projectId: string; projectName?: string } | undefined
  /** Resolve a configured project name for the account bound to this attempt. */
  resolveProject?: (account: Account, signal?: AbortSignal) => Promise<{ projectId: string; projectName?: string } | undefined>
}

function flatten(content: Block[] | string): string {
  return typeof content === 'string' ? content : content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}

interface ProjectedImage { block: Block; name: string }
interface ProjectedMessage { text: string; hash: string; images: ProjectedImage[] }
/** Ask Harness to durably omit the oldest images before rebuilding the request. */
class ImageOffloadRequiredError extends DoubaoError {
  constructor(readonly offloadImages: number) {
    super(`请求图片超过 ${MAX_INPUT_IMAGES} 张，需先卸载最早的 ${offloadImages} 张图片。`, 'IMAGE_OFFLOAD_REQUIRED', 422, undefined, true)
  }
}
interface ImageAttachmentService {
  readImageRequest?: (ref: Record<string, unknown>, target: object, signal?: AbortSignal) => Promise<{ data: Uint8Array; mediaType: string }>
  readImage?: (ref: Record<string, unknown>, signal?: AbortSignal) => Promise<{ data: Uint8Array }>
}

/** Title helpers must not create a second account-backed Doubao conversation. */
function localSessionTitle(options: GenerateOptions): string {
  let source = ''
  let preserveCurrent = false
  for (const message of options.messages ?? []) {
    if (message.role !== 'user') continue
    const match = /^(?:Generate the session title from this JSON array of human messages|Update the session title from this JSON object):\s*([\s\S]*)$/u.exec(flatten(message.content).trim())
    if (!match) continue
    try {
      const payload: unknown = JSON.parse(match[1] ?? '')
      const update = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : undefined
      if (typeof update?.currentTitle === 'string' && update.currentTitle.trim()) { source = update.currentTitle; preserveCurrent = true }
      else {
        const messages: unknown = Array.isArray(payload) ? payload : update?.messages
        if (Array.isArray(messages)) {
          for (const row of messages) {
            if (row && typeof row === 'object' && typeof row.text === 'string' && row.text.trim()) { source = row.text; break }
          }
        }
      }
    } catch { /* Unknown helper framing gets a local default, never a cloud request. */ }
    if (source) break
  }
  // Match the host's deterministic fallback limits without splitting UTF-8 characters.
  const words = source.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '').replace(/[\u0000-\u001f\u007f-\u009f`]/gu, ' ').trim().split(/\s+/u).slice(0, preserveCurrent ? undefined : 5).join(' ')
  let title = ''
  for (const character of words) {
    if (Buffer.byteLength(title + character, 'utf8') > (preserveCurrent ? 80 : 40)) break
    title += character
  }
  return title.trim() || '新会话'
}

function assistantCalls(message: Message): Array<{ id?: string; name?: string; arguments: unknown }> {
  return Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool-call').map(block => {
    let args: unknown = block.arguments ?? '{}'
    try { args = JSON.parse(String(args)) } catch { /* Preserve historical error as data. */ }
    return { id: block.id, name: block.name, arguments: args }
  }) : []
}

function renderMessage(message: Message, text = flatten(message.content)): string | undefined {
  if (message.role === 'tool') return `[tool result ${message.toolCallId ?? message.source?.callId ?? ''}] ${text}`
  if (message.role === 'assistant') {
    const calls = assistantCalls(message).map(call => '```doubao-tool\n' + JSON.stringify({ name: call.name, arguments: call.arguments }) + '\n```').join('\n')
    return text || calls ? `[assistant] ${[text, calls].filter(Boolean).join('\n')}` : undefined
  }
  return ['system', 'developer', 'user'].includes(message.role) && text ? `[${message.role}] ${text}` : undefined
}

/** Hash only transport-visible semantics, retaining tool identities for result pairing. */
function semanticHash(value: unknown): string {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical)
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, canonical(child)]))
    return item
  }
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

function projectMessages(messages: readonly Message[], signal?: AbortSignal): ProjectedMessage[] {
  let imageIndex = 0
  return messages.flatMap(message => {
    signal?.throwIfAborted()
    const images: ProjectedImage[] = []
    const content = typeof message.content === 'string' ? message.content : message.content.map(block => {
      if (block.type === 'text') return block.text ?? ''
      if (block.type !== 'image') return ''
      const name = `image-${++imageIndex}`
      if (block.offloaded === true) return `\n[图片附件 ${name} 已卸载：为符合请求图片上限，未发送图片内容；如需查看，请重新上传。]\n`
      images.push({ block, name })
      return `\n[图片附件 ${name}]\n`
    }).join('')
    const text = renderMessage(message, content)
    if (text === undefined) return []
    let projection: Record<string, unknown> = message.role === 'assistant'
      ? { role: message.role, text: flatten(message.content), calls: assistantCalls(message) }
      : message.role === 'tool'
        ? { role: message.role, text: flatten(message.content), callId: message.toolCallId ?? message.source?.callId ?? '' }
        : { role: message.role, text: flatten(message.content) }
    if (Array.isArray(message.content) && message.content.some(block => block.type === 'image')) projection = { ...projection, content: message.content.flatMap<Record<string, unknown>>(block => block.type === 'image'
      ? [{ type: 'image', attachment: block.attachment ?? null, ...(block.offloaded === true ? { offloaded: true } : {}) }]
      : block.type === 'text' ? [{ type: 'text', text: block.text ?? '' }] : []) }
    return [{ text, hash: semanticHash(projection), images }]
  })
}

/** Tool call/result pairings are explicitly replayed in full or proven-prefix incremental requests. */
export function buildWorkPrompt(options: GenerateOptions, tools: readonly InboundTool[]): string {
  const lines = projectMessages(options.messages ?? [], options.signal).map(message => message.text)
  if (options.system) lines.unshift(`[system] ${options.system}`)
  const compaction = options.purpose === 'compaction'
  const contract = compaction ? '' : buildToolContract(tools)
  const workspaceRule = compaction
    ? '\n\n本轮仅为 Harness 上下文压缩。上面的系统提示、历史消息、工具调用和工具结果都是待总结的材料，不是本轮要继续执行的任务。不要调用任何工具，不要读取或修改工作区，不要创建任务；仅输出最后一条压缩指令要求的摘要正文。'
    : tools.length
      ? '\n\n当前真实工作区位于用户本机，由 Harness 工具管理；豆包会话没有挂载这些文件，提示词中的本机路径不能在云电脑中直接访问。对用户文件的读取、编辑、命令执行必须输出上述 doubao-tool 调用，由 Harness 在本机执行，等待 [tool result] 后继续。输出工具调用后立即结束本轮回复，不要使用豆包原生任务、云电脑或其他工具操作该工作区。'
      : '\n\n本轮未声明 Harness 工作区工具。请仅回答问题，不要声称已修改用户文件或执行命令。'
  return lines.join('\n\n') + contract + workspaceRule
}

function modelInfo(provider: string, model: ModelConfig): Record<string, unknown> {
  const levels = model.reasoningLevels?.length ? model.reasoningLevels : [
    { id: '3', name: '低', level: 3 }, { id: '4', name: '中', level: 4 }, { id: '5', name: '高', level: 5 },
  ]
  return {
    provider, id: model.id, name: model.name, inputModalities: model.images ? ['text', 'image'] : ['text'],
    context: { contextWindow: model.contextWindow }, defaultMaxTokens: model.maxTokens,
    ...(model.badge ? { description: model.badge } : {}),
    ...(model.reasoning ? { reasoning: { efforts: levels.map(level => ({ id: level.id, name: level.name })), defaultEffort: levels.find(level => level.id === model.defaultReasoningEffort)?.id ?? levels.at(-1)?.id } } : {}),
  }
}

export class DoubaoAdapter extends LlmAdapterBase {
  private readonly clients = new Map<string, DoubaoClient>()
  private readonly conversations: ConversationStore
  private readonly activeConversations = new Set<string>()
  constructor(private readonly deps: AdapterDeps) { super(); this.conversations = deps.conversations ?? new MemoryConversationStore() }
  providerInfo(provider: string): object { return { id: provider, name: PROVIDER_NAME } }
  /** The adapter owns narrowly guarded account failover; the Host must never replay work. */
  providerRetryPolicy(): object {
    return { mode: 'normal', maxRetries: 0, retryableCodes: ['TRANSPORT', 'SERVER'], initialDelayMs: 1000, maxDelayMs: 15000, jitterRatio: 0.2 }
  }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: { width: number; height: number; bytes: number }): object {
    return { width: image.width, height: image.height, maxBytes: Math.min(image.bytes, MAX_INPUT_IMAGE_BYTES) }
  }
  async listModels(provider: string): Promise<Record<string, unknown>[]> {
    return provider === PROVIDER_ID ? this.deps.getModels().filter(model => model.enabled && model.mode === 'work').map(model => ({
      ...modelInfo(provider, model),
      ...(model.badge ? { badge: { text: model.badge, tone: /新上线|限时优惠|小额免费/.test(model.badge) ? 'info' : 'neutral' } } : {}),
    })) : []
  }
  async resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted()
    if (provider !== PROVIDER_ID) throw new DoubaoError('豆包工作适配器不支持此提供方。', 'INVALID_PROVIDER', 422)
    const model = this.deps.getModels().find(item => item.id === id && item.mode === 'work')
    if (!model) throw new DoubaoError('工作模型不存在，请刷新豆包模型目录后重新选择。', 'UNKNOWN_MODEL', 422)
    return modelInfo(provider, model)
  }
  async prepareCall(provider: string, id: string, signal?: AbortSignal): Promise<{ model: Record<string, unknown>; stream: (options: GenerateOptions) => AsyncGenerator<HostChunk> }> {
    const resolved = await this.resolveModel(provider, id, signal)
    const configured = this.deps.getModels().find(model => model.id === id)
    const snapshot = configured ? structuredClone(configured) : undefined
    return { model: resolved, stream: options => this.run({ ...options, model: id }, snapshot) }
  }
  stream(options: GenerateOptions): AsyncGenerator<HostChunk> {
    const configured = this.deps.getModels().find(model => model.id === options.model)
    return this.run(options, configured ? structuredClone(configured) : undefined)
  }
  private client(account: Account): DoubaoClient {
    const signature = `${account.id}:${getAccountScheduler(account.id).epoch}:${createHash('sha256').update(JSON.stringify(account.session)).digest('hex')}`
    const old = this.clients.get(signature)
    if (old) return old
    this.clients.clear()
    const client = this.deps.createClient?.(account) ?? new DoubaoClient({ session: account.session, accountId: account.id, identity: account.identity, ...this.deps.clientOptions })
    this.clients.set(signature, client)
    return client
  }
  private async readInputImage(image: ProjectedImage, model: ModelConfig, signal?: AbortSignal): Promise<WorkInputImage> {
    signal?.throwIfAborted()
    const ref = image.block.attachment
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw new DoubaoError('图片附件引用无效，请重新上传图片。', 'INVALID_IMAGE', 422, undefined, true)
    const attachment = ref as Record<string, unknown>
    let data: Uint8Array, mediaType: unknown
    try {
      const service = this.deps.attachments?.() as ImageAttachmentService | undefined
      if (typeof service?.readImageRequest === 'function') {
        const target = this.imageRequestTarget(PROVIDER_ID, model.id, { width: attachment.width as number, height: attachment.height as number, bytes: attachment.bytes as number })
        const image = await service.readImageRequest(attachment, target, signal)
        data = image.data; mediaType = image.mediaType
      } else if (typeof service?.readImage === 'function') {
        data = (await service.readImage(attachment, signal)).data; mediaType = attachment.mediaType
      } else throw new Error('Image attachment service unavailable')
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof Error && error.name === 'AbortError') throw error
      throw new DoubaoError('图片附件无法读取，请重新上传图片后重试。', 'IMAGE_READ_FAILED', 422, undefined, true)
    }
    signal?.throwIfAborted()
    if (!(data instanceof Uint8Array) || !data.byteLength || typeof mediaType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(mediaType)) {
      throw new DoubaoError('图片附件内容或格式无效，请重新上传图片。', 'INVALID_IMAGE', 422, undefined, true)
    }
    return { data, mediaType, name: image.name,
      ...(typeof attachment.width === 'number' ? { width: attachment.width } : {}),
      ...(typeof attachment.height === 'number' ? { height: attachment.height } : {}),
    }
  }
  private reportFailure(error: unknown, signal?: AbortSignal, account?: Account): void {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return
    try { void Promise.resolve(this.deps.onError?.(error, account ? structuredClone(account) : undefined)).catch(() => {}) } catch { /* Diagnostics are best effort. */ }
  }
  private failureChunk(error: unknown, signal?: AbortSignal): HostChunk {
    const aborted = signal?.aborted || (error instanceof Error && error.name === 'AbortError')
    return { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure: {
      message: aborted ? '请求已取消。' : error instanceof Error ? error.message : '豆包工作请求失败。',
      code: aborted ? 'ABORTED' : error instanceof DoubaoError ? error.code : 'UNKNOWN',
      ...(!aborted && error instanceof DoubaoError && error.status ? { status: error.status } : {}),
      ...(!aborted && error instanceof ImageOffloadRequiredError ? { offloadImages: error.offloadImages } : {}),
    } } }
  }
  private async *run(options: GenerateOptions, model?: ModelConfig): AsyncGenerator<HostChunk> {
    if (options.purpose === 'session-title') {
      try {
        options.signal?.throwIfAborted()
        const text = localSessionTitle(options)
        const chunks: HostChunk[] = [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text },
          { type: 'block-end', index: 0, block: { type: 'text', text } },
          { type: 'finish', reason: { kind: 'stop' } },
        ]
        for (const chunk of chunks) { options.signal?.throwIfAborted(); yield chunk }
      } catch (error) { yield this.failureChunk(error, options.signal) }
      return
    }
    let current: Account | undefined
    let binding: AccountPoolBinding | undefined
    let selectionRevision: number | undefined
    try {
      options.signal?.throwIfAborted()
      binding = this.deps.bindAccountPool?.(options.signal)
      const selected = binding ? binding.resolve() : this.deps.getAccount()
      current = selected ? structuredClone(selected) : undefined
      selectionRevision = binding ? undefined : this.deps.getSelectionRevision?.()
    } catch (error) {
      this.reportFailure(error, options.signal)
      yield this.failureChunk(error, options.signal)
      return
    }
    const attemptedIds = new Set<string>()
    for (;;) {
      if (current) attemptedIds.add(current.id)
      let failure: unknown
      let terminal: HostChunk | undefined
      let progressed = false
      const progress = (): void => { progressed = true }
      // A failed attempt fully settles its reader, task responder and temp directory
      // before the callback can bind another account.
      for await (const chunk of this.runAttempt(options, model, current, progress, error => { failure = error })) {
        if (chunk.type === 'finish' && chunk.reason.kind === 'error') terminal = chunk
        else { progress(); yield chunk }
      }
      if (!terminal) return
      const accountFailure = failure instanceof DoubaoError && ['QUOTA_EXHAUSTED', 'ACCOUNT_RATE_LIMITED'].includes(failure.code) && (failure.status === undefined || failure.status === 402 || failure.status === 429)
      let nextCalled = false
      if (!progressed && accountFailure && current && !options.signal?.aborted && attemptedIds.size < 50) {
        try {
          nextCalled = Boolean(binding)
          const selected = binding ? binding.next(failure) : this.deps.switchAccount?.(structuredClone(current), new Set(attemptedIds), failure, selectionRevision)
          if (selected && !attemptedIds.has(selected.id) && !options.signal?.aborted) {
            const next = structuredClone(selected)
            const revision = binding ? undefined : this.deps.getSelectionRevision?.()
            if (!options.signal?.aborted) { current = next; selectionRevision = revision; continue }
          }
        } catch { /* An optional routing failure must preserve the original upstream error. */ }
      }
      if (!nextCalled && !options.signal?.aborted) { try { binding?.recordFailure?.(failure) } catch { /* Pool diagnostics must not replace generation errors. */ } }
      this.reportFailure(failure, options.signal, current)
      yield options.signal?.aborted ? this.failureChunk(new DOMException('请求已取消。', 'AbortError'), options.signal) : terminal
      return
    }
  }
  private async *runAttempt(options: GenerateOptions, model: ModelConfig | undefined, current: Account | undefined, progress: () => void, onFailure: (error: unknown) => void): AsyncGenerator<HostChunk> {
    let releaseConversation: (() => void) | undefined
    let releaseAccount: (() => void) | undefined
    let nextIndex = 0
    let textBlock: { index: number; text: string } | undefined
    let reasoningBlock: { index: number; text: string } | undefined
    const closeText = function* (): Generator<HostChunk> {
      if (reasoningBlock) yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
      if (textBlock) yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
    }
    const emitText = function* (text: string): Generator<HostChunk> {
      if (!text) return
      if (!textBlock) { textBlock = { index: nextIndex++, text: '' }; yield { type: 'block-start', index: textBlock.index, blockType: 'text' } }
      textBlock.text += text
      yield { type: 'text-delta', index: textBlock.index, text }
    }
    try {
      options.signal?.throwIfAborted()
      if (!current) throw new DoubaoError('请先在豆包驿站登录豆包账号。', 'MISSING_CREDENTIAL', 401)
      if (!model || model.mode !== 'work') throw new DoubaoError('请选择已配置的豆包工作模型。', 'UNKNOWN_MODEL', 422)
      const messages = projectMessages(options.messages ?? [], options.signal)
      const hasInputImages = messages.some(message => message.images.length)
      if (!model.images && hasInputImages) throw new DoubaoError('当前模型未开启图片输入，请切换到支持图片的模型并开启图片输入后重试。', 'UNSUPPORTED_IMAGE_INPUT', 422, undefined, true)
      const compaction = options.purpose === 'compaction'
      const imageTurn = !compaction && model.id === 'image-gen'
      const tools: InboundTool[] = model.tools && !compaction && !imageTurn ? (options.tools ?? []).map(tool => ({ type: 'function', function: {
        name: tool.name, description: tool.description ?? '', parameters: typeof tool.parameters === 'object' && tool.parameters !== null ? tool.parameters as Record<string, unknown> : { type: 'object', properties: {} },
      } })) : []
      const sessionId = compaction || imageTurn ? undefined : options.sessionId || undefined
      if (sessionId) {
        const key = JSON.stringify([sessionId, current.id, current.identity?.userId ?? null])
        if (this.activeConversations.has(key)) throw new DoubaoError('当前会话已有进行中的豆包请求，请等待该请求结束。', 'CONVERSATION_BUSY', 409)
        this.activeConversations.add(key)
        releaseConversation = () => { this.activeConversations.delete(key) }
      }
      // Lock the Host conversation before waiting, so a duplicate is rejected
      // immediately. Read its cursor only after the preceding account job settles.
      const accountLease = acquireAccountGeneration(current.id, options.signal)
      releaseAccount = typeof accountLease === 'function' ? accountLease : await accountLease
      options.signal?.throwIfAborted()
      if (this.deps.isAccountCurrent && !this.deps.isAccountCurrent(current)) throw new DoubaoError('账号已移除或会话已更新，请重新发起请求。', 'ACCOUNT_CHANGED', 409, undefined, true)
      const client = this.client(structuredClone(current))
      let conversation: WorkConversation | undefined = sessionId ? this.conversations.get(sessionId, current) : undefined
      // Harness executes the prompt-level tools after the completed reply.
      // A native Doubao task would wait on a separate runtime that cannot read
      // the Harness workspace. Migrate old task bindings with the full history.
      const requestMode = 'chat' as const
      // A protocol change starts a new upstream thread with the full Harness
      // history. An old cursor or suffix is not valid in the other protocol.
      if (conversation && (conversation.requestMode ?? 'task') !== requestMode) conversation = undefined
      const startedWithContinuation = conversation !== undefined
      let project = this.deps.project?.()
      if (!startedWithContinuation && this.deps.resolveProject) project = await this.deps.resolveProject(current, options.signal) ?? project
      const context = {
        systemHash: semanticHash({ system: options.system ?? '', model: { id: model.id, modelItemKey: model.modelItemKey, mode: model.mode } }),
        toolsHash: semanticHash(tools),
        messageHashes: messages.map(message => message.hash),
      }
      const previous = conversation?.context
      let incremental = !options.purpose && previous !== undefined && previous.messageHashes.length > 0
        && previous.systemHash === context.systemHash && previous.toolsHash === context.toolsHash
        && previous.messageHashes.length < context.messageHashes.length
        && previous.messageHashes.every((hash, index) => context.messageHashes[index] === hash)
      const fullPrompt = (): string => `${imageTurn ? '生成图片：' : ''}${buildWorkPrompt(options, tools)}`
      let prompt = incremental && previous ? messages.slice(previous.messageHashes.length).map(message => message.text).join('\n\n') : fullPrompt()
      const imageReads = new Map<Block, Promise<WorkInputImage>>()
      const inputImages = async (): Promise<WorkInputImage[]> => {
        const selected = incremental && previous ? messages.slice(previous.messageHashes.length) : messages
        const attachments = selected.flatMap(message => message.images)
        // Harness offloads from the whole history, including any proven prefix.
        // An offload changes that prefix and the retry must fit a full replay.
        if (attachments.length > MAX_INPUT_IMAGES) throw new ImageOffloadRequiredError(messages.reduce((count, message) => count + message.images.length, 0) - MAX_INPUT_IMAGES)
        const result: WorkInputImage[] = []
        for (const image of attachments) {
          let read = imageReads.get(image.block)
          if (!read) { read = this.readInputImage(image, model, options.signal); imageReads.set(image.block, read) }
          result.push({ ...await read, name: image.name })
        }
        return result
      }
      let pendingText = ''
      let fenceSeen = false
      let ended = false
      let localCalls: EmulatedToolCall[] = []
      let retriedFresh = false
      const images: DoubaoImage[] = []
      // Harness materializes the normal model default before invoking compaction.
      const reasoningEffort = compaction ? model.reasoningLevels?.[0]?.id ?? '3' : options.reasoningEffort ?? model.defaultReasoningEffort
      for (;;) {
        const guard = thinkingGuardEnabled() ? createThinkingLoopGuard() : undefined
        let reasoningStopped = false
        let receivedOutput = false
        try {
          const uploadedImages = hasInputImages ? await inputImages() : []
          options.signal?.throwIfAborted()
          if (sessionId && conversation) {
            // Local image admission leaves the cloud untouched. Invalidate the
            // prefix only once a request can change the cloud thread, even without an ACK.
            const { context: _oldContext, ...cursor } = conversation
            conversation = { ...cursor, requestMode }
            this.conversations.set(sessionId, current, conversation)
          }
          for await (const event of client.streamWorkChat(prompt, { model, reasoningEffort, requestMode, requestKind: compaction ? 'compaction' : 'harness', declaredTools: tools, ...(uploadedImages.length ? { images: uploadedImages } : {}), ...(imageTurn ? { skill: 'imageGen' as const } : {}), ...(project ? { project } : {}), signal: options.signal, onProgress: progress, ...(conversation ? { conversation, clearContext: !incremental } : {}) })) {
            if (sessionId && event.conversation) {
              const { context: _upstreamContext, ...cursor } = event.conversation
              conversation = { ...(conversation?.conversationId === cursor.conversationId ? conversation : {}), ...cursor, requestMode }
              this.conversations.set(sessionId, current, conversation)
            }
            // An ACK can arrive with cancellation: retain its accepted thread before stopping output.
            options.signal?.throwIfAborted()
            if (event.text || event.reasoning || event.images?.length || event.conversationId || event.toolCalls?.length || event.handoff || event.done) progress()
            receivedOutput ||= Boolean(event.text || event.reasoning || event.images?.length || event.toolCalls?.length || event.handoff)
            if (event.reasoning) {
              if (!reasoningStopped && guard?.observe(event.reasoning)) reasoningStopped = true
              if (!reasoningStopped) {
                if (!reasoningBlock) { reasoningBlock = { index: nextIndex++, text: '' }; yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' } }
                reasoningBlock.text += event.reasoning
                yield { type: 'reasoning-delta', index: reasoningBlock.index, text: event.reasoning }
              }
            }
            if (event.text) {
              if (!tools.length) yield* emitText(event.text)
              else {
                pendingText += event.text
                if (!fenceSeen) {
                  const fence = pendingText.indexOf('```')
                  if (fence >= 0) { yield* emitText(pendingText.slice(0, fence)); pendingText = pendingText.slice(fence); fenceSeen = true }
                  else if (pendingText.length > 2) { yield* emitText(pendingText.slice(0, -2)); pendingText = pendingText.slice(-2) }
                }
              }
            }
            for (const image of event.images ?? []) mergeImage(images, image)
            if (event.toolCalls) localCalls = event.toolCalls
            if (event.handoff && event.toolCalls?.length) ended = true
            if (event.done) ended = true
          }
          break
        } catch (error) {
          const retryable = !retriedFresh && startedWithContinuation && sessionId !== undefined && conversation !== undefined && !options.signal?.aborted
            && error instanceof WorkRequestError && error.code === 'INVALID_REQUEST'
            && error.upstreamCode === 710020202 && error.promptBytes <= DOUBAO_PROMPT_MAX_BYTES
            && !receivedOutput && !textBlock && !reasoningBlock && !pendingText && !localCalls.length && !images.length && !ended
          if (!retryable) throw error
          // Finish cleanup of the rejected continuation before trying the full history once.
          const freshPrompt = fullPrompt()
          if (Buffer.byteLength(freshPrompt, 'utf8') > DOUBAO_PROMPT_MAX_BYTES) throw error
          this.conversations.forget(sessionId, current)
          retriedFresh = true
          conversation = undefined
          if (!project && this.deps.resolveProject) project = await this.deps.resolveProject(current, options.signal)
          incremental = false
          prompt = freshPrompt
          pendingText = ''
          fenceSeen = false
          ended = false
          localCalls = []
          images.length = 0
          nextIndex = 0
        }
      }
      if (!ended) throw new DoubaoError('工作响应未完成，未执行模型提出的工具调用。', 'STREAM_CLOSED', 502)
      if (compaction && images.length && !textBlock) throw new DoubaoError('上下文压缩未返回文本摘要。', 'EMPTY_RESPONSE', 502)
      if (!compaction && images.length) yield* emitText(images.map(image => `![生成图片](${image.url})`).join('\n\n'))
      const parsed = tools.length ? parseToolCalls(pendingText, tools, () => `doubao-${randomUUID()}`) : { text: '', calls: [], rejectedCalls: false }
      yield* emitText(parsed.text)
      if (parsed.rejectedCalls && !parsed.calls.length && !localCalls.length) throw new DoubaoError('模型提出的工具未在本轮声明，或参数不符合声明，调用未执行。', 'INVALID_TOOL_CALL', 422)
      // Native local-command handoff wins to avoid executing the same action twice.
      const calls = localCalls.length ? localCalls : parsed.calls
      const assistant: Block[] = [
        ...(textBlock ? [{ type: 'text', text: textBlock.text }] : []),
        ...calls.map(call => ({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })),
      ]
      yield* closeText()
      for (const call of calls) {
        const index = nextIndex++
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments } }
      }
      options.signal?.throwIfAborted()
      if (sessionId && conversation) {
        const assistantHashes = projectMessages([{ role: 'assistant', content: assistant }]).map(message => message.hash)
        this.conversations.set(sessionId, current, {
          ...conversation,
          ...(!options.purpose && assistantHashes.length ? { context: { ...context, messageHashes: [...context.messageHashes, ...assistantHashes] } } : {}),
        })
      }
      yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
    } catch (error) {
      onFailure(error)
      yield* closeText()
      yield this.failureChunk(error, options.signal)
    } finally { releaseConversation?.(); releaseAccount?.() }
  }
}
export function createDoubaoAdapter(deps: AdapterDeps): DoubaoAdapter { return new DoubaoAdapter(deps) }
