import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DoubaoClient, DoubaoError, WorkRiskDiagnosticError, type WorkStreamEvent } from '../src/doubao/client.js'
import { candidateUserDataDirs, findDesktopIdentity, readLocalStateIdentity } from '../src/doubao/desktop-identity.js'
import { BridgeStartupError, bridgeRestartAllowed, ensureBridge, forgetBridgeAttempts, jsonPageProgram, pickTarget, streamPageProgram, type BridgeEnsureOptions, type BridgeTransport } from '../src/doubao/bridge.js'
import { publicError } from '../src/service.js'
import { PATHS } from '../src/doubao/protocol.js'
import type { DoubaoSessionSecret, ModelConfig } from '../src/types.js'

const session: DoubaoSessionSecret = { cookie: 'sessionid=private-session', userAgent: 'Own Browser/1', referer: 'https://www.doubao.com/chat/', secChUa: '"Chromium";v="147"', query: { aid: 'own-aid', device_id: 'own-device', fp: 'own-fp' }, capturedAt: '2026-12-06' }
const model: ModelConfig = { id: 'seed-lite-7b', modelItemKey: 'seed-lite-7b', name: 'Lite', mode: 'work', source: 'fallback', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const frame = (event: string, data: unknown): string => `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const textBlock = (text: string, id = 'answer', parent = '', type = 10000): unknown => ({ block_type: type, block_id: id, parent_id: parent, content: { text_block: { text } } })
const end = frame('SSE_REPLY_END', { end_type: 3 })
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => { const out: WorkStreamEvent[] = []; for await (const event of stream) out.push(event); return out }
const riskResponse = (): Response => Response.json({ code: 710022004, msg: 'verify', decision: { type: 'verify' } }, { status: 429, headers: { 'content-type': 'application/json' } })
const identityText = (userId: string): string => JSON.stringify({ data: { name: '测试账号', user_id_str: userId, error_code: 0 } })

test('desktop identity reads only aha.device.device_id and derives the client fingerprint', () => {
  const home = mkdtempSync(join(tmpdir(), 'doubao-identity-'))
  try {
    const config = join(home, 'config')
    mkdirSync(join(config, 'doubao'), { recursive: true })
    writeFileSync(join(config, 'doubao', 'Local State'), JSON.stringify({ aha: { device: { device_id: '1234567890123456' } } }))
    assert.deepEqual(readLocalStateIdentity(join(config, 'doubao')), { deviceId: '1234567890123456', source: join(config, 'doubao', 'Local State') })
    assert.deepEqual(findDesktopIdentity({ XDG_CONFIG_HOME: config }, 'linux', home), { deviceId: '1234567890123456', fp: 'verify_1234567890123456', webId: '1234567890123456', source: join(config, 'doubao', 'Local State') })
    assert.equal(readLocalStateIdentity(home), undefined)
    assert.ok(candidateUserDataDirs({}, 'darwin', home).includes(join(home, 'Library', 'Application Support', 'Doubao')))
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('bridge target selection and page programs keep the request explicit', () => {
  const list = [
    { type: 'page', url: 'devtools://devtools/bundled/toolbox.html', webSocketDebuggerUrl: 'ws://devtools' },
    { type: 'page', url: 'doubao://doubao-chat', webSocketDebuggerUrl: 'ws://chat' },
  ]
  assert.equal(pickTarget(list)?.webSocketDebuggerUrl, 'ws://chat')
  assert.equal(pickTarget([{ type: 'page', url: 'https://example.com/' }]), undefined)
  const stream = streamPageProgram('https://www.doubao.com/chat/completion?aid=1', '{"a":1}')
  assert.match(stream, /fetch\("https:\/\/www\.doubao\.com\/chat\/completion\?aid=1"/)
  assert.match(stream, /agw-js-conv/)
  assert.match(stream, /AbortController/)
  assert.match(jsonPageProgram('https://www.doubao.com/x', '{}'), /method: 'POST'/)
  assert.match(jsonPageProgram('https://www.doubao.com/x'), /method: 'GET'/)
})

test.each([
  'https://www.doubao.com.attacker.invalid/chat/',
  'https://www.doubao.com@attacker.invalid/chat/',
  'https://www.doubao.com:8443/chat/',
  'http://www.doubao.com/chat/',
  'doubao://doubao-chat.attacker.invalid/',
  'doubao://doubao-chat@attacker.invalid/',
  'doubao://doubao-chat:9222/',
  'not a URL',
])('bridge target selection rejects a lookalike or nonofficial page: %s', url => {
  const fake = { type: 'page', url, webSocketDebuggerUrl: 'ws://untrusted-page' }
  const official = { type: 'page', url: 'https://www.doubao.com/chat/', webSocketDebuggerUrl: 'ws://official-page' }
  assert.equal(pickTarget([fake]), undefined)
  assert.equal(pickTarget([fake, official]), official)
})

test.each(['doubao://doubao-chat', 'doubao://doubao-chat/chat?source=dock#work', 'https://www.doubao.com/chat/', 'https://www.doubao.com:443/chat/'])('bridge target selection accepts an official page: %s', url => {
  const target = { type: 'page', url, webSocketDebuggerUrl: 'ws://official-page' }
  assert.equal(pickTarget([target]), target)
})

test('a failed bridge launch is attempted once per port until its retry window passes', async () => {
  forgetBridgeAttempts()
  let launches = 0
  const options = { available: async () => false, launch: async () => { launches++; return false } }
  assert.equal(await ensureBridge(9333, options), false)
  assert.equal(await ensureBridge(9333, options), false)
  assert.equal(launches, 1)
})

test('a risk refusal is retried through the signed client bridge before it can pause the account', async () => {
  let direct = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: identityText('u1') }),
    stream: async function * () { yield frame('STREAM_CHUNK', textBlock('好')); yield end },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1', nickname: '测试账号' }, bridge: true, bridgeTransport, fetch: async () => { direct++; return riskResponse() } })
  const events = await collect(client.streamWorkChat('hi', { model, requestMode: 'chat' }))
  assert.equal(events.map(event => event.text ?? '').join(''), '好')
  assert.equal(direct, 1)
})

test('the bridge is used directly for the rest of the process after one signed success', async () => {
  let direct = 0
  let streamed = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: identityText('u1') }),
    stream: async function * () { streamed++; yield frame('STREAM_CHUNK', textBlock('好')); yield end },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1', nickname: '测试账号' }, bridge: true, bridgeTransport, fetch: async () => { direct++; return riskResponse() } })
  await collect(client.streamWorkChat('hi', { model, requestMode: 'chat' }))
  await collect(client.streamWorkChat('again', { model, requestMode: 'chat' }))
  assert.equal(direct, 1)
  assert.equal(streamed, 2)
})

test('a client signed in to a different account never receives the request', async () => {
  let direct = 0
  let streamed = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: identityText('someone-else') }),
    stream: async function * () { streamed++; yield frame('STREAM_CHUNK', textBlock('好')); yield end },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1', nickname: '测试账号' }, bridge: true, bridgeTransport, fetch: async () => { direct++; return riskResponse() } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), (error: unknown) => error instanceof WorkRiskDiagnosticError && error.code === 'RISK_CHALLENGE')
  assert.equal(direct, 1)
  assert.equal(streamed, 0)
})

test('a bridge transport failure keeps the original risk refusal instead of masking it', async () => {
  let direct = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: identityText('u1') }),
    stream: async function * () { throw new Error('bridge socket closed') },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1', nickname: '测试账号' }, bridge: true, bridgeTransport, fetch: async () => { direct++; return riskResponse() } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), (error: unknown) => error instanceof WorkRiskDiagnosticError && error.code === 'RISK_CHALLENGE')
  assert.equal(direct, 1)
})

test('an SSE risk frame on HTTP 200 is retried through the signed bridge with a fresh idempotency key', async () => {
  let direct = 0
  let directKey = ''
  let bridgeKey = ''
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: identityText('u1') }),
    stream: async function * (_url: string, body: string) {
      bridgeKey = String(JSON.parse(body).option.unique_key)
      yield frame('STREAM_CHUNK', textBlock('好'))
      yield end
    },
  }
  const client = new DoubaoClient({
    session, identity: { userId: 'u1', nickname: '测试账号' }, bridge: true, bridgeTransport,
    fetch: async (_url, init) => {
      direct++
      directKey = String(JSON.parse(String(init?.body)).option.unique_key)
      return new Response(frame('STREAM_ERROR', { error_code: 710022004, decision: { type: 'verify' } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const events = await collect(client.streamWorkChat('hi', { model, requestMode: 'chat' }))
  assert.equal(events.map(event => event.text ?? '').join(''), '好')
  assert.equal(direct, 1)
  assert.notEqual(directKey, bridgeKey)
})

test.each(['http-risk', 'sse-risk', 'json-risk'] as const)('task polling follows the bridge retry key after %s', async refusal => {
  let directKey = ''
  let bridgeKey = ''
  const polledIds: string[] = []
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async (url, body) => {
      if (new URL(url).pathname === PATHS.identity) return { status: 200, text: identityText('u1') }
      assert.equal(new URL(url).pathname, PATHS.ack)
      polledIds.push(...JSON.parse(body!).msg_ids)
      return { status: 200, text: JSON.stringify({ code: 0, data: { msgs: [{ body: { agent_finished: true } }] } }) }
    },
    stream: async function * (_url, body) {
      bridgeKey = String(JSON.parse(body).option.unique_key)
      yield frame('STREAM_CHUNK', textBlock('好')) + end
    },
  }
  const client = new DoubaoClient({
    session, identity: { userId: 'u1' }, bridge: true, bridgeTransport,
    fetch: async (_url, init) => {
      directKey = String(JSON.parse(String(init?.body)).option.unique_key)
      if (refusal === 'http-risk') return riskResponse()
      if (refusal === 'json-risk') return Response.json({ code: 710022004, decision: { type: 'verify' } })
      return new Response(frame('STREAM_ERROR', { error_code: 710022004, decision: { type: 'verify' } }), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const events = await collect(client.streamWorkChat('hi', { model, requestMode: 'task' }))
  assert.equal(events.at(-1)?.done, true)
  assert.notEqual(bridgeKey, directKey)
  assert.deepEqual(polledIds, [`${bridgeKey}:own-device:own-aid:message:0`])
})

test('restarting the official client is opt-in', () => {
  assert.equal(bridgeRestartAllowed({}), false)
  assert.equal(bridgeRestartAllowed({ DOUBAO_DOCK_BRIDGE_RESTART: '0' }), false)
  assert.equal(bridgeRestartAllowed({ DOUBAO_DOCK_BRIDGE_RESTART: '1' }), true)
})

test('every generation prepares the bridge before sending and passes its explicit restart preference', async () => {
  for (const autoRestartRunning of [undefined, false, true]) {
    const order: string[] = []
    const bridgeTransport: BridgeTransport = {
      available: async () => true,
      ensure: async (port, options) => {
        order.push('preflight')
        assert.equal(port, 9339)
        assert.equal(options?.autoRestartRunning, autoRestartRunning)
        assert.equal(options?.interactive, true)
        assert.ok(options?.signal instanceof AbortSignal)
        return true
      },
      json: async () => { throw new Error('direct success needs no bridge request') },
      stream: async function* () { throw new Error('direct success needs no bridge request') },
    }
    const client = new DoubaoClient({ session, bridge: true, bridgePort: 9339, bridgeTransport, autoRestartRunning,
      fetch: async () => { order.push('request'); return new Response(frame('STREAM_CHUNK', textBlock('好')) + end) },
    })
    await collect(client.streamWorkChat('first', { model, requestMode: 'chat' }))
    await collect(client.streamWorkChat('next', { model, requestMode: 'chat' }))
    assert.deepEqual(order, ['preflight', 'request', 'preflight', 'request'])
  }
})

test('manual exit and failed graceful quit stop the turn before dispatch and permit a fresh retry', async () => {
  for (const code of ['BRIDGE_RESTART_REQUIRED', 'BRIDGE_QUIT_FAILED'] as const) {
    let preparations = 0, requests = 0
    const message = '请保存内容并手动退出豆包，再重新发起会话。'
    const bridgeTransport: BridgeTransport = {
      available: async () => true,
      ensure: async () => { if (++preparations === 1) throw new BridgeStartupError(message, code); return true },
      json: async () => { throw new Error('must not send through bridge') },
      stream: async function* () { throw new Error('must not send through bridge') },
    }
    const client = new DoubaoClient({ session, bridge: true, bridgeTransport,
      fetch: async () => { requests++; return new Response(frame('STREAM_CHUNK', textBlock('好')) + end) },
    })
    await assert.rejects(collect(client.streamWorkChat('first', { model, requestMode: 'chat' })), (error: unknown) => {
      assert.ok(error instanceof DoubaoError)
      assert.equal(error.local, true)
      assert.deepEqual(publicError(error), { status: 409, code, error: message })
      return error.code === code
    })
    assert.equal(requests, 0)
    await collect(client.streamWorkChat('retry after exit', { model, requestMode: 'chat' }))
    assert.equal(preparations, 2)
    assert.equal(requests, 1)
  }
})

test('cancelling a pending startup prevents dispatch even if preflight finishes late', async () => {
  const controller = new AbortController()
  let requests = 0
  let finish!: () => void
  let seenOptions: BridgeEnsureOptions | undefined
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async (_port, options) => { seenOptions = options; await new Promise<void>(resolve => { finish = resolve }); return true },
    json: async () => { throw new Error('must not send through bridge') },
    stream: async function* () { throw new Error('must not send through bridge') },
  }
  const client = new DoubaoClient({ session, bridge: true, bridgeTransport,
    fetch: async () => { requests++; return new Response(frame('STREAM_CHUNK', textBlock('好')) + end) },
  })
  const pending = collect(client.streamWorkChat('cancelled', { model, requestMode: 'chat', signal: controller.signal }))
  assert.ok(finish)
  controller.abort()
  assert.equal(seenOptions?.signal?.aborted, true)
  finish()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(requests, 0)
})

test('a stalled bridge confirmation fails fast without dispatching a work request', async () => {
  let requests = 0
  let preflightSignal: AbortSignal | undefined
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async (_port, options) => {
      preflightSignal = options?.signal
      // Simulates a confirmation dialog that never receives an answer.
      await new Promise<boolean>(() => {})
      return true
    },
    json: async () => { throw new Error('must not send through bridge') },
    stream: async function* () { throw new Error('must not send through bridge') },
  }
  const client = new DoubaoClient({ session, bridge: true, bridgeTransport, bridgePrepareTimeoutMs: 20,
    fetch: async () => { requests++; return new Response(frame('STREAM_CHUNK', textBlock('好')) + end) },
  })
  await assert.rejects(collect(client.streamWorkChat('blocked', { model, requestMode: 'chat' })), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'BRIDGE_RESTART_REQUIRED')
    assert.equal(error.status, 409)
    assert.equal(error.local, true)
    assert.match(error.message, /签名桥准备超时/)
    assert.match(error.message, /本轮未发送聊天请求/)
    return true
  })
  assert.equal(preflightSignal?.aborted, true)
  assert.equal(requests, 0)
})

test('an unavailable optional bridge keeps direct requests usable', async () => {
  let requests = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => false, ensure: async () => false,
    json: async () => { throw new Error('unavailable') },
    stream: async function* () { throw new Error('unavailable') },
  }
  const client = new DoubaoClient({ session, bridge: true, bridgeTransport,
    fetch: async () => { requests++; return new Response(frame('STREAM_CHUNK', textBlock('好')) + end) },
  })
  await collect(client.streamWorkChat('hi', { model, requestMode: 'chat' }))
  assert.equal(requests, 1)
})

test('background account checks never launch or ask to restart the desktop client', async () => {
  let preparations = 0, probes = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => { probes++; return false },
    ensure: async () => { preparations++; throw new Error('background checks must not prepare the client') },
    json: async () => { throw new Error('unavailable') },
    stream: async function* () { throw new Error('unavailable') },
  }
  const client = new DoubaoClient({ session, bridge: true, bridgeTransport, autoRestartRunning: true, fetch: async () => riskResponse() })
  await assert.rejects(client.getIdentity(), (error: unknown) => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE')
  assert.equal(preparations, 0)
  assert.equal(probes, 1)
})
