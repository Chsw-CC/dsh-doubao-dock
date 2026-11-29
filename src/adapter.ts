/** Native Harness adapter for the Doubao subscription account's Work mode. */
import { createHash, randomUUID } from 'node:crypto'
import type { Account, ModelConfig } from './types.js'
import { DoubaoClient, DoubaoError } from './doubao/client.js'
import { buildToolContract, parseToolCalls, type InboundTool, type EmulatedToolCall } from './doubao/tools.js'
import { LlmAdapterBase } from './protocol/host.js'

export const PROVIDER_ID = 'doubao'
export const PROVIDER_NAME = '豆包工作 · Doubao Work'
interface Block { type: string; text?: string; id?: string; name?: string; arguments?: string; [key: string]: unknown }
interface Message { role: string; content: Block[] | string; toolCallId?: string; source?: { callId?: string } }
interface Tool { name: string; description?: string; parameters?: unknown }
export interface GenerateOptions {
  model: string; messages?: Message[]; system?: string; maxTokens?: number; temperature?: number
  stop?: string[]; tools?: Tool[]; reasoningEffort?: string; signal?: AbortSignal
}
export type HostChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta' | 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: Block }
  | { type: 'finish'; reason: { kind: string; failure?: { message: string; code: string; status?: number } } }
export interface AdapterDeps {
  getAccount: () => Account | undefined
  getModels: () => ModelConfig[]
  attachments?: () => unknown
  onError?: (error: unknown) => void
  createClient?: (account: Account) => DoubaoClient
}

function flatten(content: Block[] | string): string {
  return typeof content === 'string' ? content : content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}
/** Tool call/result pairings are explicitly replayed; fresh upstream threads never mix accounts. */
export function buildWorkPrompt(options: GenerateOptions, tools: readonly InboundTool[]): string {
  const lines: string[] = []
  if (options.system) lines.push(`[system] ${options.system}`)
  for (const message of options.messages ?? []) {
    options.signal?.throwIfAborted()
    const text = flatten(message.content)
    if (message.role === 'tool') {
      lines.push(`[tool result ${message.toolCallId ?? message.source?.callId ?? ''}] ${text}`)
    } else if (message.role === 'assistant') {
      const calls = Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool-call').map(block => {
        let args: unknown = block.arguments ?? '{}'
        try { args = JSON.parse(String(args)) } catch { /* Preserve historical error as data. */ }
        return '```doubao-tool\n' + JSON.stringify({ name: block.name, arguments: args }) + '\n```'
      }).join('\n') : ''
      if (text || calls) lines.push(`[assistant] ${[text, calls].filter(Boolean).join('\n')}`)
    } else if (['system', 'developer', 'user'].includes(message.role) && text) {
      lines.push(`[${message.role}] ${text}`)
    }
  }
  const contract = buildToolContract(tools)
  const workspaceRule = tools.length
    ? '\n\n当前真实工作区由 Harness 工具管理；豆包本地运行时只保存临时任务元数据，不是真实项目。对用户文件的读取、编辑、命令执行必须输出上述 doubao-tool 调用，等待 [tool result] 后继续。不要直接使用本地运行时中的项目副本。'
    : '\n\n本轮未声明 Harness 工作区工具。请仅回答问题，不要声称已修改用户文件或执行命令。'
  return lines.join('\n\n') + contract + workspaceRule
}

function modelInfo(provider: string, model: ModelConfig): Record<string, unknown> {
  const levels = model.reasoningLevels?.length ? model.reasoningLevels : [
    { id: '3', name: '低', level: 3 }, { id: '4', name: '中', level: 4 }, { id: '5', name: '高', level: 5 },
  ]
  return {
    provider, id: model.id, name: model.name, inputModalities: ['text'],
    context: { contextWindow: model.contextWindow }, defaultMaxTokens: model.maxTokens,
    ...(model.badge ? { description: model.badge } : {}),
    ...(model.reasoning ? { reasoning: { efforts: levels.map(level => ({ id: level.id, name: level.name })), defaultEffort: levels.find(level => level.id === model.defaultReasoningEffort)?.id ?? levels.at(-1)?.id } } : {}),
  }
}

export class DoubaoAdapter extends LlmAdapterBase {
  private readonly clients = new Map<string, DoubaoClient>()
  constructor(private readonly deps: AdapterDeps) { super() }
  providerInfo(provider: string): object { return { id: provider, name: PROVIDER_NAME } }
  /** Work requests can consume quota or hand off tools; never automatically repeat them. */
  providerRetryPolicy(): object {
    return { mode: 'normal', maxRetries: 0, retryableCodes: ['TRANSPORT', 'SERVER'], initialDelayMs: 1000, maxDelayMs: 15000, jitterRatio: 0.2 }
  }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: { width: number; height: number; bytes: number }): object {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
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
    const signature = `${account.id}:${createHash('sha256').update(JSON.stringify(account.session)).digest('hex')}`
    const old = this.clients.get(signature)
    if (old) return old
    this.clients.clear()
    const client = this.deps.createClient?.(account) ?? new DoubaoClient({ session: account.session })
    this.clients.set(signature, client)
    return client
  }
  private async *run(options: GenerateOptions, model?: ModelConfig): AsyncGenerator<HostChunk> {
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
      const current = this.deps.getAccount()
      if (!current) throw new DoubaoError('请先在豆包驿站登录豆包账号。', 'MISSING_CREDENTIAL', 401)
      if (!model || model.mode !== 'work') throw new DoubaoError('请选择已配置的豆包工作模型。', 'UNKNOWN_MODEL', 422)
      const client = this.client(structuredClone(current))
      const tools: InboundTool[] = model.tools ? (options.tools ?? []).map(tool => ({ type: 'function', function: {
        name: tool.name, description: tool.description ?? '', parameters: typeof tool.parameters === 'object' && tool.parameters !== null ? tool.parameters as Record<string, unknown> : { type: 'object', properties: {} },
      } })) : []
      const prompt = buildWorkPrompt(options, tools)
      let pendingText = ''
      let fenceSeen = false
      let ended = false
      let localCalls: EmulatedToolCall[] = []
      for await (const event of client.streamWorkChat(prompt, { model, reasoningEffort: options.reasoningEffort ?? model.defaultReasoningEffort, declaredTools: tools, signal: options.signal })) {
        options.signal?.throwIfAborted()
        if (event.reasoning) {
          if (!reasoningBlock) { reasoningBlock = { index: nextIndex++, text: '' }; yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' } }
          reasoningBlock.text += event.reasoning
          yield { type: 'reasoning-delta', index: reasoningBlock.index, text: event.reasoning }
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
        if (event.toolCalls) localCalls = event.toolCalls
        if (event.handoff && event.toolCalls?.length) ended = true
        if (event.done) ended = true
      }
      if (!ended) throw new DoubaoError('工作响应未完成，未执行模型提出的工具调用。', 'STREAM_CLOSED', 502)
      const parsed = tools.length ? parseToolCalls(pendingText, tools, () => `doubao-${randomUUID()}`) : { text: '', calls: [], rejectedCalls: false }
      yield* emitText(parsed.text)
      if (parsed.rejectedCalls && !parsed.calls.length && !localCalls.length) throw new DoubaoError('模型提出的工具未在本轮声明，或参数不符合声明，调用未执行。', 'INVALID_TOOL_CALL', 422)
      // Native local-command handoff wins to avoid executing the same action twice.
      const calls = localCalls.length ? localCalls : parsed.calls
      yield* closeText()
      for (const call of calls) {
        const index = nextIndex++
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments } }
      }
      yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
    } catch (error) {
      const aborted = options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')
      if (!aborted) { try { void Promise.resolve(this.deps.onError?.(error)).catch(() => {}) } catch { /* Diagnostics are best effort. */ } }
      yield* closeText()
      yield { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure: {
        message: aborted ? '请求已取消。' : error instanceof Error ? error.message : '豆包工作请求失败。',
        code: aborted ? 'ABORTED' : error instanceof DoubaoError ? error.code : 'UNKNOWN',
        ...(error instanceof DoubaoError && error.status ? { status: error.status } : {}),
      } } }
    }
  }
}
export function createDoubaoAdapter(deps: AdapterDeps): DoubaoAdapter { return new DoubaoAdapter(deps) }
