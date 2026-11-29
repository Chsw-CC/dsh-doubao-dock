import { test } from 'vitest'
import assert from 'node:assert/strict'
import { buildWorkPrompt, createDoubaoAdapter, type HostChunk } from '../src/adapter.js'
import { DoubaoClient } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=test-session; msToken=test-ms', userAgent: 'Test Browser', referer: 'https://www.doubao.com/chat/', query: { aid: 'test-app', device_id: 'own-device' }, capturedAt: '2026-11-28' }
const account: Account = { id: 'one', label: 'One', session, createdAt: '2026-11-28', source: 'manual' }
const model: ModelConfig = { id: 'seed-lite-7b', modelItemKey: 'seed-lite-7b', mode: 'work', source: 'fallback', name: '豆包工作', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled', reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '8', name: '中', level: 8 }, { id: '5', name: '高', level: 5 }] }
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const block = (text: string): unknown => ({ block_type: 10000, block_id: 'answer', parent_id: '', content: { text_block: { text } } })
const collect = async (stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> => { const rows: HostChunk[] = []; for await (const row of stream) rows.push(row); return rows }
function client(text: string, onBody?: (body: Record<string, unknown>) => void, terminal = true): DoubaoClient {
  return new DoubaoClient({ session, fetch: async (url, init) => {
    if (String(url).includes('/msg/ack')) return Response.json({ code: 0, data: { msgs: [{ body: { agent_finished: {} } }] } })
    onBody?.(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return new Response(frame('STREAM_CHUNK', block(text)) + (terminal ? frame('SSE_REPLY_END', {}) : ''))
  } })
}
const tools = [{ name: 'read_file', description: 'Read the real workspace', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }]

test('native work model metadata uses name and menu-specific effort order', async () => {
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => client('OK') })
  const info = await adapter.resolveModel('doubao', model.id)
  assert.deepEqual(info.reasoning, { efforts: [{ id: '3', name: '低' }, { id: '8', name: '中' }, { id: '5', name: '高' }], defaultEffort: '5' })
  assert.deepEqual(info.inputModalities, ['text'])
  assert.equal((adapter.providerRetryPolicy() as { maxRetries: number }).maxRetries, 0)
  assert.deepEqual(adapter.imageRequestTarget('doubao', model.id, { width: 4, height: 5, bytes: 6 }), { width: 4, height: 5, maxBytes: 6 })
})

test('native selector badges retain upstream text and highlight promotions without changing model routes', async () => {
  for (const [badge, tone] of [['0.01x', 'neutral'], ['新上线', 'info'], ['限时优惠 0.01x', 'info'], ['小额免费', 'info'], ['新上线 · 限时优惠 0.2x', 'info']] as const) {
    const configured = { ...model, badge }
    const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [configured] })
    const [listed] = await adapter.listModels('doubao')
    assert.equal(listed.id, model.id)
    assert.equal(listed.name, model.name)
    assert.equal(listed.description, badge)
    assert.deepEqual(listed.badge, { text: badge, tone })
    const resolved = await adapter.resolveModel('doubao', model.id)
    assert.equal(resolved.id, model.id)
    assert.equal(resolved.name, model.name)
    assert.equal(resolved.description, badge)
    assert.equal(Object.hasOwn(resolved, 'badge'), false, 'selector badges must not enter exact-route resolution or request metadata')
  }
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model, { ...model, id: 'disabled', enabled: false, badge: '新上线' }] })
  const listed = await adapter.listModels('doubao')
  assert.equal(listed.length, 1)
  assert.equal(Object.hasOwn(listed[0], 'badge'), false)
  assert.deepEqual(await adapter.listModels('other'), [])
})

test('saved default reasoning effort is advertised and used unless the call selects another effort', async () => {
  const configured = { ...model, defaultReasoningEffort: '8' }
  const efforts: unknown[] = []
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [configured], createClient: () => client('OK', body => {
    const option = body.option as { model_config: { reasoning_effort: number } }
    efforts.push(option.model_config.reasoning_effort)
  }) })
  const info = await adapter.resolveModel('doubao', model.id)
  assert.equal((info.reasoning as { defaultEffort: string }).defaultEffort, '8')
  await collect(adapter.stream({ model: model.id }))
  await collect(adapter.stream({ model: model.id, reasoningEffort: '3' }))
  assert.deepEqual(efforts, [8, 3])
})

test('current account is resolved per request and rotated identities rebuild the client', async () => {
  let current = account
  const used: string[] = []
  const adapter = createDoubaoAdapter({ getAccount: () => current, getModels: () => [model], createClient: a => { used.push(a.id); return client('OK') } })
  await collect(adapter.stream({ model: model.id }))
  await collect(adapter.stream({ model: model.id }))
  current = { ...account, id: 'two' }
  await collect(adapter.stream({ model: model.id }))
  assert.deepEqual(used, ['one', 'two'])
})

test('streamed tool fence becomes declared Host tool calls and never visible JSON', async () => {
  const text = '我先读取文件。\n```doubao-tool\n{"name":"read_file","arguments":{"path":"a.ts"}}\n```'
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => client(text) })
  const chunks = await collect(adapter.stream({ model: model.id, tools }))
  const visible = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '').join('')
  assert.match(visible, /读取文件/)
  assert.ok(!visible.includes('doubao-tool'))
  const call = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.ok(call?.type === 'block-end' && call.block.name === 'read_file' && call.block.arguments === '{"path":"a.ts"}')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('undeclared tools are rejected, and truncated streams never dispatch tool calls', async () => {
  const wrong = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => client('```doubao-tool\n{"name":"delete_everything","arguments":{}}\n```') })
  const rows = await collect(wrong.stream({ model: model.id, tools }))
  assert.ok(!rows.some(row => row.type === 'tool-call-delta'))
  const end = rows.at(-1)
  assert.ok(end?.type === 'finish' && end.reason.kind === 'error')
  const cut = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], createClient: () => client('```doubao-tool\n{"name":"read_file","arguments":{"path":"a"}}\n```', undefined, false) })
  const partial = await collect(cut.stream({ model: model.id, tools }))
  assert.ok(!partial.some(row => row.type === 'tool-call-delta'))
  const last = partial.at(-1)
  assert.ok(last?.type === 'finish' && last.reason.failure?.code === 'STREAM_CLOSED')
})

test('tool results and actual call pairings remain in the replayed work prompt', () => {
  const prompt = buildWorkPrompt({ model: model.id, system: 'policy', messages: [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'read_file', arguments: '{"path":"a"}' }] },
    { role: 'tool', toolCallId: 'c', content: [{ type: 'text', text: 'actual result' }] },
  ] }, [])
  assert.match(prompt, /policy/)
  assert.match(prompt, /read_file/)
  assert.match(prompt, /tool result c/)
  assert.match(prompt, /actual result/)
})

test('already cancelled and missing-session calls finish honestly', async () => {
  const adapter = createDoubaoAdapter({ getAccount: () => undefined, getModels: () => [model] })
  const absent = await collect(adapter.stream({ model: model.id }))
  const noSession = absent.at(-1)
  assert.ok(noSession?.type === 'finish' && noSession.reason.failure?.code === 'MISSING_CREDENTIAL')
  const controller = new AbortController(); controller.abort()
  const cancelled = await collect(adapter.stream({ model: model.id, signal: controller.signal }))
  const last = cancelled.at(-1)
  assert.ok(last?.type === 'finish' && last.reason.kind === 'aborted')
})
