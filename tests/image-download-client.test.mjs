import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { test } from 'vitest'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const generatedUrl = 'https://p3-flow-imagex-sign.byteimg.com/generated.png?signature=fixture-private-signature'

function eventTarget() {
  const listeners = new Map()
  return {
    listeners,
    addEventListener(type, fn) { const entries = listeners.get(type) || new Set(); entries.add(fn); listeners.set(type, entries) },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    emit(type, event = {}) { for (const fn of listeners.get(type) || []) fn(event) },
    get listenerCount() { return [...listeners.values()].reduce((total, entries) => total + entries.size, 0) },
  }
}

function image(overrides = {}) {
  return {
    tagName: 'IMG', src: generatedUrl, currentSrc: '', alt: '生成图片', isConnected: true,
    getAttribute(name) { return this[name] ?? null },
    contains(node) { return node === this },
    getBoundingClientRect() { return { top: 40, left: 160, right: 760, bottom: 440, width: 600, height: 400 } },
    ...overrides,
  }
}

function focusableImage(target, tagName = 'A') {
  const wrapper = {
    tagName, tabIndex: 0,
    matches(selector) {
      return selector.split(',').some((part) => part.trim().toUpperCase() === tagName || part.trim().startsWith('[tabindex]'))
    },
    querySelector() { return target },
    contains(node) { return node === wrapper || node === target },
  }
  target.parentElement = wrapper
  return wrapper
}

function downloadHarness(saveImage = async () => ({ status: 'saved' })) {
  const document = Object.assign(eventTarget(), { activeElement: null }), window = Object.assign(eventTarget(), { innerWidth: 1000, innerHeight: 800 })
  const hooks = [], effects = [], timers = new Map()
  let exported, cursor = 0, tree, timerId = 0, scheduled = false, disposed = false, lateUpdates = 0
  const buttonElement = { contains: (node) => node === buttonElement || node?.parentElement === buttonElement }
  const schedule = () => {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; if (!disposed) render() })
  }
  const React = {
    Fragment: Symbol('fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState(initial) {
      const index = cursor++
      hooks[index] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [hooks[index].value, (next) => {
        if (disposed) { lateUpdates++; return }
        const value = typeof next === 'function' ? next(hooks[index].value) : next
        if (!Object.is(value, hooks[index].value)) { hooks[index].value = value; schedule() }
      }]
    },
    useRef(initial) { const index = cursor++; return hooks[index] ??= { current: initial } },
    useCallback(fn) { cursor++; return fn },
    useEffect(fn, deps) {
      const index = cursor++, previous = hooks[index]
      if (!previous || deps.some((value, i) => value !== previous.deps[i])) {
        hooks[index] = { deps }
        effects.push(() => { previous?.cleanup?.(); hooks[index].cleanup = fn() })
      }
    },
  }
  window.document = document
  window.__ModuleLoader__ = { load: (definition) => { exported = definition.factory((id) => id === 'react-dom' ? { createPortal: (node) => node } : React) } }
  vm.runInNewContext(source, {
    window, document, URL, Blob, AbortController,
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timers.delete(id),
  })
  const walk = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.props?.children || []) { const found = walk(child, predicate); if (found) return found }
  }
  const textOf = (node, includeTooltip = true) => !node || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : !includeTooltip && node.props?.role === 'tooltip' ? '' : (node.props?.children || []).map((child) => textOf(child, includeTooltip)).join('')
  function render() {
    cursor = 0
    tree = exported.__test.GeneratedImageDownload({ saveImage })
    const button = walk(tree, (node) => node.type === 'button')
    if (button?.props.ref) button.props.ref.current = buttonElement
    while (effects.length) effects.shift()()
  }
  render()
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
  return {
    exported, document, window, timers, buttonElement, flush,
    get tree() { return tree },
    get overlay() { return walk(tree, (node) => node.props?.className === 'dbd-image-download') },
    get button() { return walk(tree, (node) => node.type === 'button') },
    get buttonText() { return textOf(this.button, false) },
    get spinner() { return walk(this.button, (node) => /spinner/.test(node.props?.className || '')) },
    get tooltip() { return textOf(walk(tree, (node) => node.props?.role === 'tooltip')) },
    get status() { return textOf(walk(tree, (node) => node.props?.role === 'status')) },
    get lateUpdates() { return lateUpdates },
    async hover(target, options = {}) { document.emit('pointerover', { target, pointerType: 'mouse', ...options }); await flush() },
    async move(target, options = {}) { document.emit('pointermove', { target, pointerType: 'mouse', ...options }); await flush() },
    async leave(target, relatedTarget = null) { document.emit('pointerout', { target, relatedTarget, pointerType: 'mouse' }); await flush() },
    async focus(target) {
      const previous = document.activeElement
      document.activeElement = target
      if (previous) document.emit('focusout', { target: previous, relatedTarget: target })
      document.emit('focusin', { target, relatedTarget: previous })
      await flush()
    },
    async blurFocus(relatedTarget = null) {
      const target = document.activeElement
      document.activeElement = relatedTarget
      document.emit('focusout', { target, relatedTarget })
      await flush()
    },
    async runTimers() { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn() } await flush() },
    click(event = { preventDefault() {}, stopPropagation() {} }) { assert.ok(this.button, 'download action should be visible'); return this.button.props.onClick(event) },
    unmount() { if (disposed) return; disposed = true; hooks.forEach((hook) => hook?.cleanup?.()) },
  }
}

test('generated image downloads use only the plugin image marker and trusted HTTPS CDN URLs', () => {
  const app = downloadHarness()
  try {
    const resolve = app.exported.__test.generatedImageSource
    assert.deepEqual(JSON.parse(JSON.stringify(resolve(image()))), { url: generatedUrl, name: 'doubao-image.png' })
    assert.equal(resolve(image({ currentSrc: 'https://p9.byteimg.com/picture.JPEG~original', src: 'https://other.invalid/fallback.png' })).name, 'doubao-image.jpeg')
    for (const invalid of [
      image({ alt: '上传图片' }), image({ tagName: 'A' }), image({ src: 'https://example.com/image.png' }),
      image({ src: 'https://byteimg.com.attacker.invalid/image.png' }), image({ src: 'https://attacker-byteimg.com/image.png' }),
      image({ src: 'http://p3.byteimg.com/image.png' }), image({ src: 'https://user:password@p3.byteimg.com/image.png' }),
      image({ src: 'https://p3.byteimg.com:9443/image.png' }), image({ src: 'data:image/png;base64,AA==' }),
      image({ src: 'blob:https://p3.byteimg.com/fixture' }), null,
    ]) assert.equal(resolve(invalid), null)
  } finally { app.unmount() }
})

test('hovering a generated image reveals its overlay and bottom-left icon action with a tooltip', async () => {
  const app = downloadHarness()
  try {
    assert.equal(app.tree, null)
    await app.hover(image())
    assert.equal(app.button.props['aria-label'], '下载生成图片')
    assert.equal(app.button.props.title, undefined, 'the custom tooltip avoids duplicate browser-native help')
    assert.equal(app.tooltip, '下载原图')
    assert.equal(app.button.props.disabled, false)
    assert.equal(app.buttonText, '', 'the compact image action uses its icon and accessible label without covering the image with text')
    assert.equal(app.overlay.props.style.position, 'fixed')
    assert.equal(app.overlay.props.style.top, 40)
    assert.equal(app.overlay.props.style.left, 160)
    assert.equal(app.overlay.props.style.width, 600)
    assert.equal(app.overlay.props.style.height, 400)
    assert.equal(app.button.props.style.left, 8)
    assert.equal(app.button.props.style.bottom, 8)
  } finally { app.unmount() }
})

test('a 40px image keeps the complete 28px download action within its edges', async () => {
  const app = downloadHarness()
  try {
    await app.hover(image({ getBoundingClientRect: () => ({ top: 100, left: 100, right: 140, bottom: 140, width: 40, height: 40 }) }))
    assert.ok(app.button)
    assert.equal(app.overlay.props.style.top, 100)
    assert.equal(app.overlay.props.style.left, 100)
    assert.equal(app.button.props.style.left, 6)
    assert.equal(app.button.props.style.bottom, 6)
  } finally { app.unmount() }
})

test('a scrollbar does not shift the overlay or its image-relative download action', async () => {
  const app = downloadHarness()
  try {
    app.document.documentElement = { clientWidth: 985, clientHeight: 785 }
    await app.hover(image())
    assert.ok(app.button)
    assert.equal(app.overlay.props.style.left, 160)
    assert.equal(app.overlay.props.style.width, 600)
    assert.equal(app.button.props.style.left, 8, 'the image inset must not include the scrollbar width')
  } finally { app.unmount() }
})

test('partially offscreen images retain their own gradient and button anchor while tiny visible areas are ignored', async () => {
  const app = downloadHarness()
  try {
    await app.hover(image({ getBoundingClientRect: () => ({ top: -100, left: -100, right: 200, bottom: 300, width: 300, height: 400 }) }))
    assert.ok(app.button)
    assert.equal(app.overlay.props.style.top, -100)
    assert.equal(app.overlay.props.style.left, -100)
    assert.equal(app.overlay.props.style.width, 300)
    assert.equal(app.overlay.props.style.height, 400)
    assert.equal(app.button.props.style.left, 8)
    assert.equal(app.button.props.style.bottom, 8)
    await app.leave(app.buttonElement); await app.runTimers()
    await app.hover(image({ getBoundingClientRect: () => ({ top: 770, left: 100, right: 300, bottom: 1000, width: 200, height: 230 }) }))
    assert.equal(app.tree, null, 'an image with less than 40px visible height cannot fit a usable action')
    await app.hover(image({ getBoundingClientRect: () => ({ top: 100, left: 970, right: 1200, bottom: 300, width: 230, height: 200 }) }))
    assert.equal(app.tree, null, 'an image with less than 40px visible width cannot fit a usable action')
  } finally { app.unmount() }
})

test('unrelated, tiny and detached images never reveal a download action', async () => {
  const app = downloadHarness()
  try {
    for (const target of [image({ alt: '用户图片' }), image({ isConnected: false }), image({ getBoundingClientRect: () => ({ top: 40, left: 160, right: 180, bottom: 60, width: 20, height: 20 }) }), { tagName: 'DIV' }]) {
      await app.hover(target)
      assert.equal(app.tree, null)
    }
  } finally { app.unmount() }
})

test('touch pointers neither reveal the hover action nor dismiss an existing mouse hover', async () => {
  const app = downloadHarness(), target = image()
  try {
    await app.hover(target, { pointerType: 'touch' })
    await app.move(target, { pointerType: 'touch' })
    assert.equal(app.tree, null)
    await app.hover(target)
    assert.ok(app.button, 'mouse hover remains available after a touch pointer')
    app.document.emit('pointerout', { target, relatedTarget: null, pointerType: 'touch' })
    await app.flush(); await app.runTimers()
    assert.ok(app.button, 'a touch pointer leaving must not dismiss the separate mouse hover')
  } finally { app.unmount() }
})

test('moving from the image to its download button keeps it visible until the pointer leaves both', async () => {
  const app = downloadHarness(), target = image()
  try {
    await app.hover(target)
    await app.leave(target, app.buttonElement)
    assert.equal(app.timers.size, 0)
    await app.hover({ parentElement: app.buttonElement })
    assert.ok(app.button)
    await app.leave(app.buttonElement)
    assert.equal([...app.timers.values()][0].ms, 120)
    assert.ok(app.button, 'the pointer can cross the small gap before hiding')
    await app.runTimers()
    assert.equal(app.tree, null)
  } finally { app.unmount() }
})

test('reentering the image cancels the pending hide', async () => {
  const app = downloadHarness(), target = image()
  try {
    await app.hover(target)
    await app.leave(target)
    assert.equal(app.timers.size, 1)
    await app.hover(target)
    assert.equal(app.timers.size, 0)
    await app.runTimers()
    assert.ok(app.button)
  } finally { app.unmount() }
})

test.each(['scroll', 'resize', 'blur', 'Escape'])('%s clears the hover overlay', async (type) => {
  const app = downloadHarness()
  try {
    await app.hover(image())
    if (type === 'Escape') app.document.emit('keydown', { key: 'Escape' })
    else app.window.emit(type)
    await app.flush()
    assert.equal(app.tree, null)
  } finally { app.unmount() }
})

test('moving over the image after scrolling restores the action at its new position', async () => {
  const app = downloadHarness(), target = image()
  try {
    await app.hover(target)
    app.window.emit('scroll'); await app.flush()
    assert.equal(app.tree, null)
    target.getBoundingClientRect = () => ({ top: 120, left: 160, right: 760, bottom: 520, width: 600, height: 400 })
    await app.move(target)
    assert.ok(app.button)
    assert.equal(app.overlay.props.style.top, 120)
  } finally { app.unmount() }
})

test.each(['IMG', 'A', 'BUTTON', 'DIV'])('keyboard focus on %s image content exposes the action and keeps it available', async (tagName) => {
  const app = downloadHarness(), target = image()
  const focused = tagName === 'IMG' ? target : focusableImage(target, tagName)
  try {
    await app.focus(focused)
    assert.ok(app.button, 'keyboard users can reach the image action without hovering')
    await app.hover(target)
    await app.leave(target)
    await app.runTimers()
    assert.ok(app.button, 'leaving with the pointer must preserve a focused image action')
    await app.focus(app.buttonElement)
    await app.runTimers()
    assert.ok(app.button, 'moving focus from the image to its action must not remove it')
    await app.blurFocus()
    assert.equal([...app.timers.values()][0]?.ms, 120)
    await app.runTimers()
    assert.equal(app.tree, null)
  } finally { app.unmount() }
})

test('moving keyboard focus away keeps the action visible while the pointer remains over the image', async () => {
  const app = downloadHarness(), target = image()
  try {
    await app.focus(target)
    await app.hover(target)
    await app.blurFocus()
    await app.runTimers()
    assert.ok(app.button)
    await app.leave(target)
    await app.runTimers()
    assert.equal(app.tree, null)
  } finally { app.unmount() }
})

test('download clicks call the host save action once and prevent the image preview from opening', async () => {
  const calls = []
  let finish
  const app = downloadHarness((value) => { calls.push(value); return new Promise((resolve) => { finish = resolve }) })
  try {
    await app.hover(image())
    let prevented = 0, stopped = 0
    const event = { preventDefault: () => prevented++, stopPropagation: () => stopped++ }
    const saving = app.click(event)
    await app.flush()
    assert.equal(app.button.props.disabled, true)
    assert.equal(app.button.props['aria-busy'], true)
    assert.equal(app.button.props['aria-label'], '下载生成图片')
    assert.equal(app.buttonText, '')
    assert.equal(app.spinner, undefined, 'download feedback uses the global toast while the icon stays unchanged')
    assert.equal(app.status, '正在下载...')
    assert.equal(app.timers.size, 0, 'the pending notification stays visible until the host returns a result')
    await app.click(event)
    assert.equal(calls.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { url: generatedUrl, name: 'doubao-image.png' })
    assert.equal(prevented, 2)
    assert.equal(stopped, 2)
    finish({ status: 'saved' })
    await saving; await app.flush()
    assert.equal(app.button.props.disabled, false)
    assert.equal(app.status, '下载完成，已保存到下载文件夹')
    assert.equal([...app.timers.values()].find((timer) => timer.ms === 3000)?.ms, 3000)
  } finally { app.unmount() }
})

test.each([
  { name: 'cancelled', result: { status: 'cancelled' }, expected: '' },
  { name: 'started', result: { status: 'started' }, expected: '已开始下载' },
  { name: 'undefined', result: undefined, expected: '已开始下载' },
])('download result $name has accurate feedback without claiming an unconfirmed save', async ({ result, expected }) => {
  const app = downloadHarness(async () => result)
  try {
    await app.hover(image())
    await app.click(); await app.flush()
    assert.equal(app.status, expected)
    assert.doesNotMatch(app.status, /下载完成|已保存/)
    assert.equal(app.button.props.disabled, false)
    assert.equal(app.timers.size, expected ? 1 : 0)
    if (expected) {
      assert.equal([...app.timers.values()][0].ms, 3000)
      await app.runTimers()
      assert.equal(app.status, '')
    }
  } finally { app.unmount() }
})

test('failed downloads show a retry hint without exposing signed URLs and permit retry', async () => {
  let calls = 0
  const app = downloadHarness(async () => { calls++; if (calls === 1) throw new Error(generatedUrl); return { status: 'saved' } })
  try {
    await app.hover(image())
    await app.click(); await app.flush()
    assert.equal(app.status, '下载失败，请重试')
    assert.doesNotMatch(app.status, /signature|fixture-private/)
    assert.equal(app.button.props.disabled, false)
    await app.click(); await app.flush()
    assert.equal(calls, 2)
    assert.equal(app.status, '下载完成，已保存到下载文件夹')
  } finally { app.unmount() }
})

test('download clicks revalidate image connectivity and its latest source', async () => {
  let calls = 0
  const app = downloadHarness(async () => { calls++; return { status: 'saved' } }), target = image()
  try {
    await app.hover(target)
    target.isConnected = false
    await app.click()
    target.isConnected = true; target.currentSrc = 'https://other.invalid/replaced.png'
    await app.click()
    assert.equal(calls, 0)
  } finally { app.unmount() }
})

test('a slow download stays visible after leaving and switching images, then reports completion for three seconds', async () => {
  let finish
  const app = downloadHarness(() => new Promise((resolve) => { finish = resolve }))
  try {
    await app.hover(image())
    const saving = app.click()
    await app.flush()
    app.window.emit('scroll'); await app.flush()
    assert.equal(app.overlay, undefined)
    assert.equal(app.status, '正在下载...', 'hiding the image controls keeps global download feedback visible')
    await app.runTimers()
    assert.equal(app.status, '正在下载...', 'pending downloads do not disappear while the host is still saving')
    await app.hover(image({ src: 'https://p3.byteimg.com/next.png' }))
    assert.equal(app.status, '正在下载...', 'hovering another image keeps the existing download toast')
    await app.runTimers()
    assert.equal(app.status, '正在下载...')
    finish({ status: 'saved' })
    await saving; await app.flush()
    assert.equal(app.status, '下载完成，已保存到下载文件夹')
    assert.equal(app.button.props.disabled, false)
    assert.equal([...app.timers.values()][0].ms, 3000)
    app.window.emit('scroll'); await app.flush()
    assert.equal(app.overlay, undefined)
    assert.equal(app.status, '下载完成，已保存到下载文件夹')
    await app.runTimers()
    assert.equal(app.tree, null)
  } finally { app.unmount() }
})

test('a download that fails after its image controls close still reports the failure globally', async () => {
  let fail
  const app = downloadHarness(() => new Promise((_resolve, reject) => { fail = reject }))
  try {
    await app.hover(image())
    const saving = app.click()
    await app.flush()
    app.document.emit('keydown', { key: 'Escape' }); await app.flush()
    assert.equal(app.overlay, undefined)
    assert.equal(app.status, '正在下载...')
    fail(new Error(generatedUrl))
    await saving; await app.flush()
    assert.equal(app.overlay, undefined)
    assert.equal(app.status, '下载失败，请重试')
    await app.runTimers()
    assert.equal(app.tree, null)
  } finally { app.unmount() }
})

test('unmount removes delegated listeners and timers and ignores a late download rejection', async () => {
  let fail
  const app = downloadHarness(() => new Promise((_resolve, reject) => { fail = reject })), target = image()
  await app.hover(target)
  const saving = app.click()
  await app.leave(target)
  assert.equal(app.timers.size, 1, 'the hover timer must be cleaned up while the pending toast has no expiration')
  assert.equal(app.document.listenerCount, 6)
  assert.equal(app.window.listenerCount, 3)
  app.unmount()
  assert.equal(app.document.listenerCount, 0)
  assert.equal(app.window.listenerCount, 0)
  assert.equal(app.timers.size, 0)
  fail(new Error('download failed after unmount'))
  await saving; await app.flush()
  assert.equal(app.lateUpdates, 0)
})

test('unmount clears a completed-download notification timer', async () => {
  const app = downloadHarness()
  await app.hover(image())
  await app.click(); await app.flush()
  assert.equal(app.status, '下载完成，已保存到下载文件夹')
  assert.equal(app.timers.size, 1)
  app.unmount()
  assert.equal(app.timers.size, 0)
  await app.runTimers()
  assert.equal(app.lateUpdates, 0)
})

test.each(['saved', 'started'])('unmount ignores a late $0 result without recreating a toast or timer', async (status) => {
  let finish
  const app = downloadHarness(() => new Promise((resolve) => { finish = resolve }))
  await app.hover(image())
  const saving = app.click()
  await app.flush()
  app.unmount()
  finish({ status })
  await saving; await app.flush()
  assert.equal(app.timers.size, 0)
  assert.equal(app.lateUpdates, 0)
})

test('the shell overlay uses Harness fileActions download support when that service is present', async () => {
  const app = downloadHarness(), registrations = [], disposers = [], saves = []
  const styles = new Map()
  app.document.getElementById = (id) => styles.get(id)
  app.document.createElement = () => ({ remove() { styles.delete(this.id) } })
  app.document.head = { appendChild: (tag) => styles.set(tag.id, tag) }
  const ctx = {
    effect: (fn) => disposers.push(fn()),
    inject(names, fn) { assert.deepEqual(Array.from(names), ['fileActions']); fn(this) },
    fileActions: { save: async (...args) => { saves.push(args); return { status: 'saved' } } },
    slots: {
      inject: (_slot, fn) => disposers.push(fn()),
      register(entry, component) { registrations.push({ entry, component }); return () => {} },
    },
  }
  try {
    app.exported.apply(ctx)
    const overlay = registrations.find(({ entry }) => entry.name === 'shell.overlay')
    assert.ok(overlay)
    assert.equal(overlay.component, app.exported.__test.GeneratedImageDownload)
    const value = { url: generatedUrl, name: 'doubao-image.png' }
    await overlay.entry.inject().saveImage(value)
    assert.equal(saves.length, 1)
    assert.equal(saves[0][0], value)
    assert.equal(saves[0][1], 'download')
  } finally { disposers.reverse().forEach((dispose) => dispose?.()); app.unmount() }
})
