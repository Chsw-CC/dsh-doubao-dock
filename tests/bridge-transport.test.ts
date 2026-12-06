import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { afterEach, test, vi } from 'vitest'
import { bridgeJson, bridgeStream } from '../src/doubao/bridge.js'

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
