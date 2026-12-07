import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { afterEach, test, vi } from 'vitest'
import { bridgeJson, bridgeStream, liveBridge, type BridgeJsonProtocol, type BridgeResponseMetadata } from '../src/doubao/bridge.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

afterEach(() => vi.unstubAllGlobals())

/** A CDP peer that runs the real page programs in an isolated JavaScript context. */
function fixture(pageFetch: typeof fetch, autoOpen = true) {
  const sockets: Socket[] = []
  const commands: Array<{ method: string; params?: Record<string, unknown> }> = []
  const created = deferred<void>()
  const context = createContext({ window: {}, fetch: pageFetch, AbortController, TextDecoder, setTimeout, clearTimeout })
  class Socket extends EventTarget {
    closed = false
    constructor(_url: string) {
      super()
      sockets.push(this)
      created.resolve()
      if (autoOpen) queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    close() { this.closed = true; this.dispatchEvent(new Event('close')) }
    emit(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
    send(raw: string) {
      const request = JSON.parse(raw)
      commands.push(request)
      const reply = (result: unknown) => this.emit({ id: request.id, result })
      if (request.method === 'Runtime.addBinding') {
        context.window[request.params.name] = (payload: string) => this.emit({ method: 'Runtime.bindingCalled', params: { name: request.params.name, payload } })
        queueMicrotask(() => reply({}))
      } else if (request.method === 'Runtime.evaluate') {
        const value = runInContext(request.params.expression, context)
        if (request.params.awaitPromise) void Promise.resolve(value).then(value => reply({ result: { value } }))
        else queueMicrotask(() => reply({ result: { value } }))
      } else queueMicrotask(() => reply({}))
    }
  }
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', async () => Response.json([{ type: 'page', url: 'doubao://doubao-chat', webSocketDebuggerUrl: 'ws://fixture/chat' }]))
  return { sockets, commands, created, pageWindow: context.window }
}

const request = (kind: 'stream' | 'json', signal: AbortSignal) => kind === 'stream'
  ? bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', signal })[Symbol.asyncIterator]().next()
  : bridgeJson({ url: 'https://www.doubao.com/request', signal })

test.each(['/im/project/list', '/im/project/create', '/im/message/break_stream_msg'])('signed IM JSON %s retains its protocol headers and the page-owned session', async path => {
  let dispatched = 0
  const body = JSON.stringify({ cmd: 4605, uplink_body: {} })
  const responseText = JSON.stringify({ status_code: 710022004 })
  const f = fixture(async (url, init) => {
    dispatched++
    assert.equal(String(url), `https://www.doubao.com${path}`)
    assert.equal(init?.method, 'POST')
    assert.equal(init?.body, body)
    assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), {
      'agw-js-conv': 'str', 'content-type': 'application/json; encoding=utf-8',
    })
    assert.equal(init?.credentials, undefined, 'the official page retains its own session defaults')
    return new Response(responseText, { status: 403 })
  })
  const result = await liveBridge.json(`https://www.doubao.com${path}`, body, 9222, undefined, 'im')
  assert.deepEqual(result, { status: 403, text: responseText })
  assert.equal(dispatched, 1)
  assert.equal(f.sockets[0]?.closed, true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
})

test.each([
  ['https://www.doubao.com/request', '{}', undefined, 'application/json', null],
  ['https://www.doubao.com/im/project/list', '{}', undefined, 'application/json', null],
  ['https://www.doubao.com/request', '{}', 'im', 'application/json', null],
  ['https://www.doubao.com.attacker.invalid/im/project/list', '{}', 'im', 'application/json', null],
  ['https://www.doubao.com/im/project/list', undefined, 'im', null, null],
] as const)('the JSON header profile stays scoped to IM POST requests (%s, %s, %s)', async (url, body, protocol, contentType, encoding) => {
  const f = fixture(async (_url, init) => {
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('content-type'), contentType)
    assert.equal(headers.get('is_use_enc'), encoding)
    assert.equal(init?.method, body === undefined ? 'GET' : 'POST')
    assert.equal(headers.get('cookie'), null)
    assert.equal(headers.get('authorization'), null)
    assert.equal(headers.get('origin'), null)
    return Response.json({ code: 0 })
  })
  assert.deepEqual(await bridgeJson({ url, body, protocol }), { status: 200, text: '{"code":0}' })
  assert.equal(f.sockets[0]?.closed, true)
})

test('an untyped JSON protocol cannot inject session or arbitrary headers into the page', async () => {
  const privateHeaders = { cookie: 'private-session-cookie', authorization: 'private-authorization', origin: 'https://private.invalid', 'content-type': 'application/private' }
  const f = fixture(async (_url, init) => {
    assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), { 'agw-js-conv': 'str', 'content-type': 'application/json' })
    return Response.json({ code: 0 })
  })
  await liveBridge.json('https://www.doubao.com/im/project/list', '{}', 9222, undefined, privateHeaders as unknown as BridgeJsonProtocol)
  assert.doesNotMatch(JSON.stringify(f.commands), /private-session|private-authorization|private\.invalid|application\/private/)
})

test.each([200, 403, 429])('stream preserves HTTP %s JSON response metadata and the original body', async status => {
  const body = JSON.stringify({ code: 710022004, decision: { type: 'verify' }, message: '安全校验' })
  const f = fixture(async () => new Response(body, { status, headers: { 'content-type': 'application/json; charset=utf-8' } }))
  const metadata: BridgeResponseMetadata[] = []
  const chunks: string[] = []
  for await (const chunk of liveBridge.stream('https://www.doubao.com/request', '{}', 9222, undefined, response => metadata.push(response))) {
    assert.equal(metadata.length, 1, 'headers must arrive before the first body chunk')
    chunks.push(chunk)
  }
  assert.deepEqual(metadata, [{ status, contentType: 'application/json; charset=utf-8' }])
  assert.equal(chunks.join(''), body)
  assert.equal(f.sockets[0]?.closed, true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
  assert.equal(f.commands.filter(command => command.method === 'Runtime.removeBinding').length, 1)
})

test('stream reports HTTP 429 headers while the response body is still stalled', async () => {
  const headers = deferred<BridgeResponseMetadata>()
  const started = deferred<AbortSignal>()
  const f = fixture(async (_url, init) => {
    const signal = init!.signal!
    started.resolve(signal)
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }) },
    }), { status: 429, headers: { 'content-type': 'application/json' } })
  })
  const controller = new AbortController()
  const iterator = bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', signal: controller.signal, onResponse: response => headers.resolve(response) })[Symbol.asyncIterator]()
  let settled = false
  const pending = iterator.next().finally(() => { settled = true })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  try {
    assert.deepEqual(await headers.promise, { status: 429, contentType: 'application/json' })
    assert.equal(settled, false, 'response metadata must not wait for a body chunk')
  } finally { controller.abort() }
  await rejected
  assert.equal((await started.promise).aborted, true)
  assert.equal(f.sockets[0]?.closed, true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
})

test('a response without a body completes with its metadata and releases page state', async () => {
  const f = fixture(async () => new Response(null, { status: 204 }))
  const metadata: BridgeResponseMetadata[] = []
  const chunks: string[] = []
  for await (const chunk of bridgeStream({ url: 'https://www.doubao.com/request', body: '{}', onResponse: response => metadata.push(response) })) chunks.push(chunk)
  assert.deepEqual(metadata, [{ status: 204, contentType: '' }])
  assert.deepEqual(chunks, [])
  assert.equal(f.sockets[0]?.closed, true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
})

test.each(['stream', 'json'] as const)('%s cancelled during target discovery never opens a connection or sends a request', async kind => {
  const f = fixture(async () => { throw new Error('must not reach the page') })
  const discovered = deferred<Response>()
  vi.stubGlobal('fetch', () => discovered.promise)
  const controller = new AbortController()
  const pending = request(kind, controller.signal)
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  controller.abort()
  discovered.resolve(Response.json([{ type: 'page', url: 'doubao://doubao-chat', webSocketDebuggerUrl: 'ws://fixture/chat' }]))
  await rejected
  assert.equal(f.sockets.length, 0)
  assert.equal(f.commands.length, 0)
})

test.each(['stream', 'json'] as const)('%s cancelled during the WebSocket handshake closes the socket without dispatch', async kind => {
  const f = fixture(async () => { throw new Error('must not reach the page') }, false)
  const controller = new AbortController()
  const pending = request(kind, controller.signal)
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await f.created.promise
  controller.abort()
  await rejected
  assert.equal(f.sockets[0]?.closed, true)
  assert.equal(f.commands.length, 0)
})

test('cancelling a JSON request aborts the page fetch and releases the connection', async () => {
  const started = deferred<AbortSignal>()
  const f = fixture(async (_url, init) => {
    const signal = init!.signal!
    started.resolve(signal)
    return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const controller = new AbortController()
  const pending = bridgeJson({ url: 'https://www.doubao.com/request', body: '{}', signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  const pageSignal = await started.promise
  controller.abort()
  await rejected
  assert.equal(pageSignal.aborted, true)
  assert.equal(f.sockets[0]?.closed, true)
})

test('closing one stream aborts only its page fetch while a second stream stays usable', async () => {
  const requests = new Map<string, { signal: AbortSignal; controller: ReadableStreamDefaultController<Uint8Array> }>()
  const f = fixture(async (url, init) => {
    const signal = init!.signal!
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        requests.set(String(url), { signal, controller })
        controller.enqueue(new TextEncoder().encode(String(url)))
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      },
    }))
  })
  const first = bridgeStream({ url: 'https://www.doubao.com/first', body: '{}' })[Symbol.asyncIterator]()
  const second = bridgeStream({ url: 'https://www.doubao.com/second', body: '{}' })[Symbol.asyncIterator]()
  try {
    assert.equal((await first.next()).value, 'https://www.doubao.com/first')
    assert.equal((await second.next()).value, 'https://www.doubao.com/second')
    await first.return?.()
    assert.equal(requests.get('https://www.doubao.com/first')?.signal.aborted, true)
    assert.equal(Object.keys(f.pageWindow).filter(key => key.startsWith('__dshDoubaoDockPush_')).length, 1)
    assert.equal(f.commands.filter(command => command.method === 'Runtime.removeBinding').length, 1)
    const remaining = requests.get('https://www.doubao.com/second')!
    assert.equal(remaining.signal.aborted, false)
    remaining.controller.enqueue(new TextEncoder().encode('second tail'))
    remaining.controller.close()
    assert.equal((await second.next()).value, 'second tail')
    assert.equal((await second.next()).done, true)
  } finally {
    await first.return?.()
    await second.return?.()
  }
  assert.equal(f.sockets.every(socket => socket.closed), true)
  assert.deepEqual(Object.keys(f.pageWindow), [])
  const added = f.commands.filter(command => command.method === 'Runtime.addBinding').map(command => command.params?.name).sort()
  const removed = f.commands.filter(command => command.method === 'Runtime.removeBinding').map(command => command.params?.name).sort()
  assert.deepEqual(removed, added)
})

test('an unresponsive page cannot hold cancellation cleanup past its independent deadline', async () => {
  const started = deferred<void>()
  const f = fixture(async (_url, init) => {
    started.resolve()
    return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }))
  })
  const controller = new AbortController()
  const pending = bridgeJson({ url: 'https://www.doubao.com/request', signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await started.promise
  f.sockets[0].send = () => { /* The page stops answering all CDP commands. */ }
  const at = Date.now()
  controller.abort()
  await rejected
  // The real client owns this fetch after a lost CDP connection. Release the
  // isolated page's timer explicitly so the test leaves no background work.
  for (const key of Object.keys(f.pageWindow)) f.pageWindow[key]?.cancel?.()
  assert.ok(Date.now() - at < 3000, 'cleanup must use its own short deadline')
  assert.equal(f.sockets[0].closed, true)
})
