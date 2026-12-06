import { test } from 'vitest'
import assert from 'node:assert/strict'
import { uploadWorkImagesViaPage } from '../src/doubao/image-page-upload.js'
import type { CheckinBrowserRuntime } from '../src/doubao/browser-checkin.js'
import type { WorkInputImage } from '../src/doubao/image-input.js'

const image: WorkInputImage = { data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), mediaType: 'image/png', name: 'shot:bad?.png', width: 12, height: 8 }
const session = { cookie: 'sessionid=private; csrf_token=visible', userAgent: 'Test Browser', capturedAt: '2026-12-06' }

test('disposable official-page uploader returns the object key after a successful upload response', async () => {
  const calls: string[] = []
  let closed = false
  let dragged = ''
  const cdp: CheckinBrowserRuntime['cdp'] = {
    async call(method, params) {
      calls.push(method)
      if (method === 'Input.dispatchDragEvent') dragged = String((params?.data as { files?: string[] } | undefined)?.files?.[0] ?? '')
      if (method === 'Runtime.evaluate') return { result: { value: { x: 100, y: 200 } } }
      if (method === 'Input.dispatchDragEvent') {
        queueMicrotask(() => {
          cdp.onEvent?.({ method: 'Network.requestWillBeSent', sessionId: 's1', params: { requestId: 'r1', request: { url: 'https://www.doubao.com/upload/v1/tos-cn-i-page/shot.png?x=1', method: 'POST' } } })
          cdp.onEvent?.({ method: 'Network.responseReceived', sessionId: 's1', params: { requestId: 'r1', response: { status: 200 } } })
          cdp.onEvent?.({ method: 'Network.loadingFinished', sessionId: 's1', params: { requestId: 'r1' } })
        })
      }
      return {}
    },
  }
  const runtime: CheckinBrowserRuntime = { cdp, sessionId: 's1', targetId: 't1', isClosed: () => false, close: async () => { closed = true } }
  const result = await uploadWorkImagesViaPage([image], {
    session, directory: process.cwd(), signal: new AbortController().signal, timeoutMs: 3000,
    launch: async () => runtime,
  })
  assert.deepEqual(result, [{ key: 'tos-cn-i-page/shot.png', name: 'shot_bad_.png', size: 8, width: 12, height: 8 }])
  assert.match(dragged, /\/[0-9a-f-]+\.png$/)
  assert.ok(!dragged.includes(':'))
  assert.equal(closed, true)
  assert.ok(calls.includes('Network.setCookies'))
  assert.ok(calls.includes('Page.navigate'))
  assert.ok(calls.includes('Input.dispatchDragEvent'))
})

test('official-page uploader rejects a login shell without a composer and still closes the browser', async () => {
  let closed = false
  const cdp: CheckinBrowserRuntime['cdp'] = {
    async call(method) {
      if (method === 'Runtime.evaluate') return { result: { value: null } }
      return {}
    },
  }
  const runtime: CheckinBrowserRuntime = { cdp, sessionId: 's1', targetId: 't1', isClosed: () => false, close: async () => { closed = true } }
  await assert.rejects(uploadWorkImagesViaPage([image], {
    session, directory: process.cwd(), signal: new AbortController().signal, timeoutMs: 50,
    launch: async () => runtime,
  }), { code: 'IMAGE_UPLOAD_FAILED' })
  assert.equal(closed, true)
}, 10_000)
