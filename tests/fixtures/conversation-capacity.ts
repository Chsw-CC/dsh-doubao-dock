import assert from 'node:assert/strict'
import type { WorkConversation } from '../../src/conversations.js'
import type { Account } from '../../src/types.js'

interface CursorRow { sessionId: string; accountId: string; userId?: string; conversation: WorkConversation }
export const serializeCursorRows = (rows: readonly CursorRow[]): string => JSON.stringify({ version: 1, bindings: rows }, null, 2) + '\n'

/** Fill only necessary, valid cursors; no disposable hashes disguise free space. */
export function filledCursorRows(account: Account, targetBytes: number): CursorRow[] {
  const row = (sessionId: string, conversation: WorkConversation): CursorRow => ({ sessionId, accountId: account.id, ...(account.identity?.userId ? { userId: account.identity.userId } : {}), conversation })
  const full = (index: number) => row(`filled-${index}`.padEnd(256, 'x'), { conversationId: 'c'.repeat(255), requestMode: 'chat', sectionId: 's'.repeat(256), localConversationId: 'l'.repeat(256), messageIndex: Number.MAX_SAFE_INTEGER })
  const bytes = (rows: readonly CursorRow[]) => Buffer.byteLength(serializeCursorRows(rows), 'utf8')
  const envelope = bytes([row('x', { conversationId: 'x' })]) - Buffer.byteLength(JSON.stringify(row('x', { conversationId: 'x' }), null, 2).split('\n').map(line => `    ${line}`).join('\n'))
  const single = bytes([full(0)]), contribution = single - envelope + 2
  const count = Math.floor((targetBytes - envelope + 2) / contribution)
  const rows = Array.from({ length: count }, (_, index) => full(index))
  const tail = row('tail', { conversationId: 'c', requestMode: 'chat', sectionId: 's', localConversationId: 'l', messageIndex: Number.MAX_SAFE_INTEGER })
  let remaining = targetBytes - bytes(rows) - (bytes([tail]) - envelope + 2)
  if (remaining < 0) {
    assert.ok(remaining > -255)
    rows[0]!.conversation.sectionId = 's'.repeat(256 + remaining)
    remaining = 0
  }
  for (const field of ['sectionId', 'localConversationId', 'conversationId'] as const) {
    const extra = Math.min(255, remaining)
    tail.conversation[field] += 'x'.repeat(extra)
    remaining -= extra
  }
  const extra = Math.min(256 - tail.sessionId.length, remaining)
  tail.sessionId += 'x'.repeat(extra)
  remaining -= extra
  assert.equal(remaining, 0)
  rows.push(tail)
  assert.ok(rows.length < 4096)
  assert.equal(bytes(rows), targetBytes)
  return rows
}
