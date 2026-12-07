import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDoubaoAdapter, type AdapterDeps, type GenerateOptions, type HostChunk } from '../src/adapter.js'
import { MemoryConversationStore } from '../src/conversations.js'
import { DoubaoClient, type WorkChatOptions, type WorkStreamEvent } from '../src/doubao/client.js'
import type { Account, ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-tool-isolation', userAgent: 'Offline', capturedAt: '2026-12-07' }
const account: Account = { id: 'tool-isolation', label: 'Offline', session, source: 'manual', createdAt: session.capturedAt }
const model: ModelConfig = { id: 'isolation', modelItemKey: '9', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'disabled' }
type HostTool = NonNullable<GenerateOptions['tools']>[number]
const tool = (name: string): HostTool => ({ name, description: `Offline ${name}`, parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } })
const call = (name: string, args: unknown = { value: 'offline' }, id = 'native-call') => ({ id, name, arguments: JSON.stringify(args) })
const fence = (name: string, args: unknown = { value: 'offline' }) => '```doubao-tool\n' + JSON.stringify({ name, arguments: args }) + '\n```'
const base: GenerateOptions = { model: model.id, sessionId: 'tool-isolation-session', messages: [{ role: 'user', content: '完成工作区任务。' }] }
const collect = async (stream: AsyncIterable<HostChunk>) => { const chunks: HostChunk[] = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
const textOf = (chunks: HostChunk[]) => chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
const callsOf = (chunks: HostChunk[]) => chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
function assertRejected(chunks: HostChunk[]): void {
  assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1)
  const last = chunks.at(-1)
  assert.ok(last?.type === 'finish' && last.reason.kind === 'error')
  assert.equal(last.reason.failure?.code, 'INVALID_TOOL_CALL')
  assert.deepEqual(callsOf(chunks), [])
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-start' && chunk.blockType === 'tool-call'))
}
function fixture(stream: (prompt: string, options: WorkChatOptions) => AsyncGenerator<WorkStreamEvent>, extra: Partial<AdapterDeps> = {}) {
  const instance = new DoubaoClient({ session })
  instance.streamWorkChat = stream
  const conversations = new MemoryConversationStore()
  const requests: Array<{ prompt: string; options: WorkChatOptions }> = []
  const adapter = createDoubaoAdapter({ getAccount: () => account, getModels: () => [model], conversations,
    createClient: () => {
      instance.streamWorkChat = async function* (prompt, options) { requests.push({ prompt, options }); yield* stream(prompt, options) }
      return instance
    }, ...extra })
  return { adapter, conversations, requests }
}

test('default tool isolation excludes other plugins and tool buses while retaining Harness workspace tools', async () => {
  const blocked = ['workbuddy_draw_video', 'codebuddy_ask', 'new_plugin_tool', 'run_code']
  const core = ['read', 'bash', 'read_image']
  const f = fixture(async function* (prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), core)
    for (const name of blocked) assert.ok(!prompt.includes(name), `${name} must not be declared in the cloud prompt`)
    for (const name of core) assert.match(prompt, new RegExp(`- ${name} `))
    yield { text: '可以使用工作区工具。' }; yield { done: true }
  })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [...core, ...blocked].map(tool) }))
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(f.requests.length, 1)
})

test.each(['read', 'bash', 'read_image'])('the Harness %s tool remains callable through text handoff', async name => {
  const f = fixture(async function* () { yield { text: fence(name) }; yield { done: true } })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [tool(name), tool('codebuddy_ask')] }))
  assert.equal(callsOf(chunks)[0]?.name, name)
  assert.equal(callsOf(chunks).length, 1)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('explicit plugin access grants exactly the configured and Host-declared name', async () => {
  const f = fixture(async function* (prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['read', 'codebuddy_ask'])
    assert.ok(!prompt.includes('codebuddy_ask_more'))
    assert.ok(!prompt.includes('workbuddy_draw_video'))
    yield { text: fence('codebuddy_ask') }; yield { done: true }
  }, { allowedPluginTools: ['codebuddy_ask'] })
  const chunks = await collect(f.adapter.stream({ ...base, tools: ['read', 'codebuddy_ask', 'codebuddy_ask_more', 'workbuddy_draw_video'].map(tool) }))
  assert.deepEqual(callsOf(chunks).map(row => row.name), ['codebuddy_ask'])
})

test('an explicit plugin name cannot declare a tool absent from the Host request', async () => {
  const f = fixture(async function* (_prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['read'])
    yield { text: fence('codebuddy_ask') }; yield { done: true }
  }, { allowedPluginTools: ['codebuddy_ask'] })
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool('read')] })))
})

test.each(['workbuddy_draw_image', 'doubao_generate_image'])('explicit plugin access cannot override the reserved image tool %s', async name => {
  const f = fixture(async function* (_prompt, options) {
    assert.deepEqual(options.declaredTools, [])
    yield { text: fence(name) }; yield { done: true }
  }, { allowedPluginTools: [name] })
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool(name)] })))
  assert.equal(f.requests.length, 1)
})

test('a Host declaration cannot override the enabled private Doubao image schema or executor', async () => {
  const imageModel: ModelConfig = { ...model, id: 'image-gen', name: 'Seedream', tools: false, reasoning: false }
  let count = 0, imageRequests = 0
  const f = fixture(async function* (prompt, options) {
    count++
    if (count === 1) {
      assert.equal(options.declaredTools?.length, 1)
      assert.equal(options.declaredTools[0]?.function?.name, 'doubao_generate_image')
      const schema = options.declaredTools[0]?.function?.parameters as { properties: Record<string, unknown>; required: string[] }
      assert.deepEqual(schema.required, ['prompt'])
      assert.ok(schema.properties.prompt)
      assert.equal(schema.properties.value, undefined)
      assert.ok(!prompt.includes('host-private-override'))
      yield { text: fence('doubao_generate_image', { prompt: '一片树叶' }) }
    } else if (options.skill === 'imageGen') {
      imageRequests++
      assert.equal(prompt, '生成图片：一片树叶')
      assert.deepEqual(options.declaredTools, [])
      yield { images: [{ url: 'https://fixture.invalid/isolated-leaf.png' }] }
    } else yield { text: '豆包已生成图片。' }
    yield { done: true }
  }, { allowedPluginTools: ['doubao_generate_image'], getModels: () => [model, imageModel] })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [{ ...tool('doubao_generate_image'), description: 'host-private-override' }] }))
  assert.equal(imageRequests, 1)
  assert.equal(f.requests.length, 3)
  assert.deepEqual(callsOf(chunks), [])
  assert.match(textOf(chunks), /isolated-leaf.png/)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test.each(['workbuddy_draw_video', 'codebuddy_ask', 'new_plugin_tool', 'run_code'])('an undeclared native %s call cannot bypass the final allow-list', async name => {
  const f = fixture(async function* () { yield { toolCalls: [call(name)], handoff: true } })
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool('read'), tool(name)] })))
})

test('native calls also validate the allowed tool parameter schema', async () => {
  const f = fixture(async function* () { yield { toolCalls: [call('read', {})], handoff: true } })
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool('read')] })))
})

test.each(['text', 'native', 'native-valid-text-invalid', 'text-valid-native-invalid'] as const)('a mixed valid and forbidden %s batch dispatches nothing', async source => {
  const f = fixture(async function* () {
    if (source === 'text') yield { text: fence('read') + '\n' + fence('codebuddy_ask') }
    if (source === 'native') yield { toolCalls: [call('read', { value: 'file' }, 'read-call'), call('codebuddy_ask', { value: 'plugin' }, 'plugin-call')], handoff: true }
    if (source === 'native-valid-text-invalid') {
      yield { text: fence('codebuddy_ask') }
      yield { toolCalls: [call('read')], handoff: true }
    }
    if (source === 'text-valid-native-invalid') {
      yield { text: fence('read') }
      yield { toolCalls: [call('codebuddy_ask')], handoff: true }
    }
    yield { done: true }
  })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [tool('read'), tool('codebuddy_ask')] }))
  assertRejected(chunks)
  assert.doesNotMatch(textOf(chunks), /doubao-tool|"arguments"/)
})

test.each(['text', 'native'] as const)('ambiguous duplicate Host tool names are excluded and rejected through %s', async source => {
  const f = fixture(async function* (_prompt, options) {
    assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['bash'])
    if (source === 'text') yield { text: fence('read') }
    else yield { toolCalls: [call('read')], handoff: true }
    yield { done: true }
  })
  const alternate = { name: 'read', parameters: { type: 'object', properties: { other: { type: 'number' } }, required: ['other'] } }
  assertRejected(await collect(f.adapter.stream({ ...base, tools: [tool('read'), alternate, tool('bash')] })))
})

test.each(['complete', 'unfinished'] as const)('a character-fragmented %s fence stays hidden after every tool is filtered', async state => {
  const f = fixture(async function* (_prompt, options) {
    assert.deepEqual(options.declaredTools, [])
    const text = '调用之前。\n' + (state === 'complete' ? fence('new_plugin_tool') + '\n调用之后。' : '```doubao-tool\n{"name":"new_plugin_tool","arguments":{"secret":"should-stay-hidden"}}')
    for (const character of text) yield { text: character }
    yield { done: true }
  })
  const chunks = await collect(f.adapter.stream({ ...base, tools: [tool('new_plugin_tool')] }))
  assertRejected(chunks)
  assert.match(textOf(chunks), /调用之前。/)
  if (state === 'complete') assert.match(textOf(chunks), /调用之后。/)
  assert.doesNotMatch(textOf(chunks), /doubao-tool|new_plugin_tool|"arguments"|should-stay-hidden/)
})

test('revoking a plugin grant invalidates the confirmed tool context and replays full Host history', async () => {
  const granted = ['codebuddy_ask']
  let count = 0
  const f = fixture(async function* (prompt, options) {
    count++
    if (count === 1) {
      assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['read', 'codebuddy_ask'])
      assert.equal(options.conversation, undefined)
      yield { conversation: { conversationId: 'isolation-cloud', requestMode: 'chat', sectionId: 'section-one', messageIndex: 1 } }
      yield { text: '已记录前一轮请求。' }
    } else {
      assert.equal(count, 2)
      assert.deepEqual(options.declaredTools?.map(row => row.function?.name), ['read'])
      assert.equal(options.conversation?.conversationId, 'isolation-cloud')
      assert.equal(options.clearContext, true)
      assert.match(prompt, /完成工作区任务。/)
      assert.match(prompt, /已记录前一轮请求。/)
      assert.match(prompt, /继续处理新请求。/)
      assert.ok(!prompt.includes('codebuddy_ask'))
      yield { conversation: { conversationId: 'isolation-cloud', requestMode: 'chat', sectionId: 'section-two', messageIndex: 2 } }
      yield { text: '当前只使用工作区工具。' }
    }
    yield { done: true }
  }, { allowedPluginTools: granted })
  const request = { ...base, tools: [tool('read'), tool('codebuddy_ask')] }
  const first = await collect(f.adapter.stream(request))
  const previousHash = f.conversations.get(base.sessionId!, account)?.context?.toolsHash
  assert.ok(previousHash)
  granted.splice(0)
  const assistant = { role: 'assistant', content: first.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : []) }
  const next = await collect(f.adapter.stream({ ...request, messages: [...base.messages!, assistant, { role: 'user', content: '继续处理新请求。' }] }))
  assert.deepEqual(next.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.notEqual(f.conversations.get(base.sessionId!, account)?.context?.toolsHash, previousHash)
  assert.equal(f.requests.length, 2)
})
