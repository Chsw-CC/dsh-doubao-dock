/** Persist only the ownership and cursors needed to continue an upstream thread. */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { configDirectory } from './store.js'
import type { Account } from './types.js'

export interface WorkConversation {
  conversationId: string
  /** Local protocol selection; never inferred from an upstream payload. */
  requestMode?: 'chat' | 'task'
  sectionId?: string
  messageIndex?: number
  localConversationId?: string
  context?: { systemHash: string; toolsHash: string; messageHashes: string[] }
}

export interface ConversationStore {
  get(sessionId: string, account: Account): WorkConversation | undefined
  set(sessionId: string, account: Account, value: WorkConversation): void
  /** Remove a rejected cloud cursor while retaining unrelated account bindings. */
  forget(sessionId: string, account: Account): void
}

interface Binding {
  sessionId: string
  accountId: string
  userId?: string
  conversation: WorkConversation
}

const MAX_BINDINGS = 4096
const MAX_FILE_BYTES = 4_000_000
const INVALID_BINDING = '豆包会话绑定参数无效。'
const READ_FAILURE = '豆包会话绑定无法读取。为避免重复创建云端会话，已停止加载；请备份并检查 conversation-bindings.json 后重试。'
const CAPACITY_FAILURE = '豆包会话绑定已达到本机保存上限，已有绑定已保留；请备份并整理 conversation-bindings.json 后重试。'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(INVALID_BINDING)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(INVALID_BINDING)
}

function ownerId(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || !value || value.length > maxLength || /[\s\u0000-\u001f\u007f-\u009f]/u.test(value)) throw new Error(INVALID_BINDING)
  return value
}

function threadId(value: unknown, allowZero = true): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value) || (!allowZero && value === '0')) throw new Error(INVALID_BINDING)
  return value
}

function conversation(value: unknown): WorkConversation {
  const row = object(value)
  exactKeys(row, ['conversationId', 'requestMode', 'sectionId', 'messageIndex', 'localConversationId', 'context'])
  const result: WorkConversation = { conversationId: threadId(row.conversationId, false) }
  if (row.requestMode !== undefined) {
    if (row.requestMode !== 'chat' && row.requestMode !== 'task') throw new Error(INVALID_BINDING)
    result.requestMode = row.requestMode
  }
  if (row.sectionId !== undefined) result.sectionId = threadId(row.sectionId)
  if (row.localConversationId !== undefined) result.localConversationId = threadId(row.localConversationId)
  if (row.messageIndex !== undefined) {
    if (typeof row.messageIndex !== 'number' || !Number.isSafeInteger(row.messageIndex) || row.messageIndex < 0) throw new Error(INVALID_BINDING)
    result.messageIndex = row.messageIndex
  }
  if (row.context !== undefined) {
    const context = object(row.context)
    exactKeys(context, ['systemHash', 'toolsHash', 'messageHashes'])
    const hash = (value: unknown): string => {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new Error(INVALID_BINDING)
      return value
    }
    if (!Array.isArray(context.messageHashes) || context.messageHashes.length > 4096) throw new Error(INVALID_BINDING)
    result.context = { systemHash: hash(context.systemHash), toolsHash: hash(context.toolsHash), messageHashes: context.messageHashes.map(hash) }
  }
  return result
}

function owner(sessionId: unknown, account: Pick<Account, 'id' | 'identity'>): Omit<Binding, 'conversation'> {
  const result: Omit<Binding, 'conversation'> = { sessionId: ownerId(sessionId, 256), accountId: ownerId(account.id, 200) }
  if (account.identity?.userId !== undefined) result.userId = ownerId(account.identity.userId, 200)
  return result
}

function key(value: Omit<Binding, 'conversation'>): string {
  // Tuple encoding prevents separator collisions and isolates unverified owners.
  return JSON.stringify([value.sessionId, value.accountId, value.userId ?? null])
}

const serialize = (bindings: readonly unknown[]): string => JSON.stringify({ version: 1, bindings }, null, 2) + '\n'
const serializedBytes = (bindings: readonly unknown[]): number => Buffer.byteLength(serialize(bindings), 'utf8')
// The wrapper around a nonempty array has a fixed size; rows are separated by ",\n".
const ENVELOPE_BYTES = serializedBytes([null]) - Buffer.byteLength('    null')

export class MemoryConversationStore implements ConversationStore {
  protected bindings = new Map<string, Binding>()
  protected readonly bindingBytes = new Map<string, number>()
  protected bytes = serializedBytes([])

  get(sessionId: string, account: Account): WorkConversation | undefined {
    const found = this.bindings.get(key(owner(sessionId, account)))
    return found ? structuredClone(found.conversation) : undefined
  }

  set(sessionId: string, account: Account, value: WorkConversation): void {
    const identity = owner(sessionId, account)
    const entryKey = key(identity), binding = { ...identity, conversation: conversation(value) }
    const previous = this.bindings.get(entryKey)?.conversation
    if (previous?.messageIndex === binding.conversation.messageIndex && isDeepStrictEqual(previous, binding.conversation)) return
    const previousBytes = this.bindingBytes.get(entryKey), singleBytes = serializedBytes([binding])
    const bytes = previousBytes !== undefined ? this.bytes + singleBytes - previousBytes
      : this.bindings.size ? this.bytes + singleBytes - ENVELOPE_BYTES + 2 : singleBytes
    // Apply the same limits in memory so tests and installed adapters agree.
    if ((previousBytes === undefined && this.bindings.size >= MAX_BINDINGS) || bytes > MAX_FILE_BYTES) throw new Error(CAPACITY_FAILURE)
    this.commit(entryKey, binding, bytes, singleBytes)
  }

  forget(sessionId: string, account: Account): void {
    const entryKey = key(owner(sessionId, account))
    if (!this.bindings.delete(entryKey)) return
    this.bindingBytes.delete(entryKey)
    this.bytes = serializedBytes([...this.bindings.values()])
  }

  protected commit(entryKey: string, binding: Binding, bytes: number, singleBytes: number): void {
    this.bindings.set(entryKey, binding)
    this.bindingBytes.set(entryKey, singleBytes)
    this.bytes = bytes
  }
}

export class FileConversationStore extends MemoryConversationStore {
  readonly file: string

  constructor(readonly directory = configDirectory()) {
    super()
    this.file = join(directory, 'conversation-bindings.json')
    if (!existsSync(this.file)) return
    try {
      if (statSync(this.file).size > MAX_FILE_BYTES) throw new Error(READ_FAILURE)
      const raw = object(JSON.parse(readFileSync(this.file, 'utf8')))
      exactKeys(raw, ['version', 'bindings'])
      if (raw.version !== 1 || !Array.isArray(raw.bindings) || raw.bindings.length > MAX_BINDINGS) throw new Error(READ_FAILURE)
      const restored = new Map<string, Binding>()
      for (const entry of raw.bindings) {
        const row = object(entry)
        exactKeys(row, ['sessionId', 'accountId', 'userId', 'conversation'])
        const identity = owner(row.sessionId, { id: row.accountId as string, identity: row.userId === undefined ? undefined : { userId: row.userId as string } })
        const binding = { ...identity, conversation: conversation(row.conversation) }
        const entryKey = key(binding)
        if (restored.has(entryKey)) throw new Error(READ_FAILURE)
        restored.set(entryKey, binding)
        this.bindingBytes.set(entryKey, serializedBytes([binding]))
      }
      this.bindings = restored
      this.bytes = serializedBytes([...restored.values()])
    } catch { throw new Error(READ_FAILURE) }
  }

  protected override commit(entryKey: string, binding: Binding, bytes: number, singleBytes: number): void {
    const draft = new Map(this.bindings)
    draft.set(entryKey, binding)
    this.persist([...draft.values()])
    super.commit(entryKey, binding, bytes, singleBytes)
  }

  override forget(sessionId: string, account: Account): void {
    const entryKey = key(owner(sessionId, account))
    if (!this.bindings.has(entryKey)) return
    const draft = new Map(this.bindings)
    draft.delete(entryKey)
    this.persist([...draft.values()])
    super.forget(sessionId, account)
  }

  private persist(bindings: readonly Binding[]): void {
    const serialized = serialize(bindings)
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    chmodSync(this.directory, 0o700)
    const temporary = join(this.directory, `.conversation-bindings-${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' })
      chmodSync(temporary, 0o600)
      renameSync(temporary, this.file)
    } finally {
      try { rmSync(temporary, { force: true }) } catch { /* Preserve the committed replacement or original write error. */ }
    }
  }
}
