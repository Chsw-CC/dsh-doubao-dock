import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkBody, collectImages, record, type DoubaoImage } from '../src/doubao/protocol.js'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { ModelConfig } from '../src/types.js'

const model: ModelConfig = { id: '9', modelItemKey: '9', name: 'Work', enabled: true, mode: 'work', source: 'remote', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const options = { model, runtimeRoot: '/private/offline-task', deviceId: 'offline-device', aid: 'offline-app', clientEnvId: 'offline-env', project: { projectId: '12345678901234567890', projectName: 'Review' } }

test.each(['chat', 'task'] as const)('project binds only a new %s conversation in both mirrored fields', requestMode => {
  const body = buildWorkBody('hello', { ...options, requestMode })
  assert.equal(record(record(body.option)?.conversation_init_option)?.project_id, options.project.projectId)
  assert.equal(record(JSON.parse(String(record(body.ext)?.conversation_init_option)))?.project_id, options.project.projectId)
  if (requestMode === 'task') {
    const task = record(record(body.option)?.general_task_param)!
    assert.equal(task.project_id, options.project.projectId)
    assert.equal(record(record(JSON.parse(String(task.task_input_json)))?.project_context)?.project_name, 'Review')
  }
  const continued = buildWorkBody('more', { ...options, requestMode, conversation: { conversationId: 'existing' } })
  assert.equal(record(continued.option)?.conversation_init_option, undefined)
  assert.equal(record(continued.ext)?.conversation_init_option, undefined)
  assert.equal(record(record(continued.option)?.general_task_param)?.project_id, undefined)
})

test('invalid project ids are never mirrored into the request', () => {
  const body = buildWorkBody('hello', { ...options, project: { projectId: 'bad-project' } })
  assert.equal(record(record(body.option)?.conversation_init_option)?.project_id, undefined)
})

test.each(['', 'not-a-number', '1'.repeat(33)] as const)('service ignores invalid project configuration %s', projectId => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-project-'))
  const service = new DockService({ store: new DockStore(directory), projectId })
  try { assert.equal(service.project(), undefined) } finally { void service.dispose(); rmSync(directory, { recursive: true, force: true }) }
})

test('project settings trim ids and bound display names', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-project-'))
  const service = new DockService({ store: new DockStore(directory), projectId: ' 123 ', projectName: 'x'.repeat(220) })
  try { assert.deepEqual(service.project(), { projectId: '123', projectName: 'x'.repeat(200) }) } finally { void service.dispose(); rmSync(directory, { recursive: true, force: true }) }
})

const creation = (image: unknown, id = 'task') => ({ block_type: 2074, block_id: 'creation', content: { creation_block: { creations: [{ id, image }] } } })
test('images choose the first usable URL and upgrade previews without accepting later downgrades', () => {
  const images: DoubaoImage[] = []
  collectImages(creation({ image_ori_raw: {}, image_preview: { url: 'https://fixture.invalid/preview', width: 256 } }), images)
  assert.equal(images[0].url, 'https://fixture.invalid/preview')
  collectImages(creation({ image_ori_raw: { url: 'https://fixture.invalid/original', width: 2048 } }), images)
  collectImages(creation({ image_thumb: { url: 'https://fixture.invalid/thumb', width: 64 } }), images)
  assert.equal(images.length, 1)
  assert.equal(images[0].url, 'https://fixture.invalid/original')
  assert.equal(images[0].width, 2048)
  collectImages(creation({ image_ori: { url: 'https://fixture.invalid/second' } }, 'other-task'), images)
  assert.equal(images.length, 2)
})
