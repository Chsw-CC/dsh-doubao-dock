import test from 'node:test'
import assert from 'node:assert/strict'
import { blockState, buildWorkBody, collectText, parseFrames, parseModels, parseQuota, record } from '../src/doubao/protocol.js'
import type { ModelConfig } from '../src/types.js'
const model: ModelConfig = { id: 'auto', modelItemKey: '9', name: '自动', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled', reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '8', name: '中', level: 8 }, { id: '5', name: '高', level: 5 }] }

test('captured work shape mirrors model/effort, keeps private workspace, and invents no location permissions', () => {
  const body = buildWorkBody('hello', { model, reasoningEffort: '8', runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' })
  const option = record(body.option)!
  assert.equal(option.agent_mode, 1)
  assert.equal(option.conversation_mode, 2)
  assert.equal(option.need_deep_think, 10001)
  assert.equal(record(option.model_config)?.model_item_key, '9')
  assert.equal(record(option.model_config)?.reasoning_effort, 8)
  assert.equal(record(option.aggregate_params)?.mode_id, '3')
  assert.equal(record(option.conversation_init_ext)?.reasoning_effort, '8')
  const task = record(option.general_task_param)!
  assert.equal(task.runtime_type, 2)
  assert.equal(record(task.client_option)?.workspace, '/private/task')
  assert.equal(record(body.ext)?.general_task_param, JSON.stringify(task))
  assert.deepEqual(record(body.client_meta)?.local_permissions, [])
})

test('model discovery exposes only work entries, literal keys and menu-order effort ladders', () => {
  const models = parseModels({ data: { entry_list: [{ active_switch_conf: { menu_conf_v2: { model_list: { item_list: [
    { model_item_key: '3', name: '聊天', default_mode: '1' },
    { model_item_key: 'seed-lite-7b', name: 'Lite', default_mode: '3', reasoning_effort_config: { option_list: [{ name: '低', level: 3 }, { name: '中', level: 8 }, { name: '高', level: 5 }] }, tag_list: [{ text: '0.01x' }] },
    { model_item_key: 'person-kimi', name: 'Kimi', default_mode: 3 },
    { model_item_key: '4', name: '已下线', default_mode: '3' },
  ] } } } }] } })
  assert.deepEqual(models.map(m => m.modelItemKey), ['seed-lite-7b', 'person-kimi'])
  assert.deepEqual(models[0].reasoningLevels?.map(level => level.level), [3, 8, 5])
  assert.equal(models[0].enabled, false)
  assert.equal(models[0].badge, '0.01x')
})

test('quota preserves true amounts and unknown reset times instead of fabricating a balance', () => {
  const quota = parseQuota({ data: { current_subscription: { display: { short_name: '标准套餐' } }, window_limit_section: { window_limit_groups: [{ feature_group_name: '套餐积分', window_limits: [{ window_type: 4, total_amount: '9,000', used_amount: '449', end_time: 0 }] }] }, incentive_quota_section: { window_limit_groups: [{ window_limits: [{ window_type: 3, used_percent: 25, end_time: 1800000000000 }] }] } } })
  assert.equal(quota.planName, '标准套餐')
  assert.equal(quota.available, 8551)
  assert.equal(quota.windows[0].resetAt, undefined)
  assert.equal(quota.windows[1].remaining, 75)
  assert.equal(quota.windows[1].unit, '%')
  const unknown = parseQuota({ data: { window_limit_section: { window_limit_groups: [{ window_limits: [{ window_type: 4 }] }] } } })
  assert.equal(unknown.available, undefined)
  assert.equal(unknown.windows[0].remaining, undefined)
})

test('SSE frame parser retains event names, CRLF, partial tails and reasoning parent linkage', () => {
  const result = parseFrames(':heartbeat\r\n\r\nevent: CHUNK_DELTA\r\ndata: {"text":"好"}\r\n\r\nevent: SSE_')
  assert.equal(result.frames[0].event, 'CHUNK_DELTA')
  assert.equal(result.rest, 'event: SSE_')
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'think' }, state)
  assert.deepEqual(collectText({ block_type: 10000, block_id: 'child', parent_id: 'think', content: { text_block: { text: '公开思考摘要' } } }, state), { text: '', reasoning: '公开思考摘要' })
  assert.deepEqual(collectText({ id: 'child', text: '补充' }, state), { text: '', reasoning: '补充' })
  assert.deepEqual(collectText({ block_type: 10000, block_id: 'answer', content: { text_block: { text: '答案' } } }, state), { text: '答案', reasoning: '' })
})

test('late thinking finish titles never hijack id-less answer deltas; cumulative summaries deduplicate', () => {
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'thinking', is_finish: false }, state)
  assert.equal(collectText({ text: '公开摘要' }, state).reasoning, '公开摘要')
  collectText({ block_type: 10000, block_id: 'answer', content: { text_block: { text: '' } } }, state)
  collectText({ block_type: 10040, block_id: 'thinking', is_finish: true, content: { thinking_block: { finish_title: '核对完成' } } }, state)
  assert.equal(collectText({ text: '最终答案' }, state).text, '最终答案')
  const summary = (text: string) => collectText({ block_type: 10000, block_id: 'sum', parent_id: 'thinking', is_finish: true, content: { text_block: { summary: text } } }, state).reasoning
  assert.equal(summary('第一步'), '第一步')
  assert.equal(summary('第一步；第二步'), '；第二步')
  assert.equal(summary('第一步；第二步'), '')
})
