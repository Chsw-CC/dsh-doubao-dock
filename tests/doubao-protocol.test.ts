import { test } from 'vitest'
import assert from 'node:assert/strict'
import { blockState, buildWorkBody, collectText, DAILY_CHECKIN_GROUP, parseCheckinResult, parseDailyCheckin, parseFrames, parseModels, parseQuota, record } from '../src/doubao/protocol.js'
import { DEFAULT_CONTEXT_WINDOW } from '../src/model-context.js'
import type { ModelConfig } from '../src/types.js'
const model: ModelConfig = { id: 'auto', modelItemKey: '9', name: '自动', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled', reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '8', name: '中', level: 8 }, { id: '5', name: '高', level: 5 }] }

test('daily check-in discovery requires the actual campaign, task and explicit today state', () => {
  const daily = { checked_in_today: false, continuous_days: 2, reward: { reward_amount: '200' }, reward_status: 1 }
  const payload = { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [
    { campaign_code: 'chat_daily', task_kind: 'chat_activity' },
    { campaign_code: 'daily_signin', campaign_group_code: DAILY_CHECKIN_GROUP, daily_checkin: daily },
  ] } }
  assert.deepEqual(parseDailyCheckin(payload), { scene: DAILY_CHECKIN_GROUP, checkedInToday: false, reward: 200, rewardFailed: false })
  assert.equal(parseDailyCheckin({ data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [] } }), undefined)
  for (const invalid of [undefined, { data: {} }, { data: { tasks: [] } }, { data: { campaign_code: 'other', tasks: [] } }, { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [null] } },
    { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin' }] } },
    { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin', daily_checkin: { checked_in_today: 'false' } }] } },
    { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin', campaign_group_code: 'other', daily_checkin: daily }] } },
  ]) assert.throws(() => parseDailyCheckin(invalid))
  assert.deepEqual(parseDailyCheckin({ data: { campaign_group_code: DAILY_CHECKIN_GROUP, tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: true, reward_status: '4' } }] } }), { scene: DAILY_CHECKIN_GROUP, checkedInToday: true, rewardFailed: true })
})

test('check-in claims require checked_in and distinguish idempotence from a new reward', () => {
  assert.deepEqual(parseCheckinResult({ data: { checked_in: true, reward_amount: '200', reward_status: 3 } }), { status: 'success', reward: 200 })
  assert.deepEqual(parseCheckinResult({ data: { checked_in: true, idempotent: true } }), { status: 'already' })
  assert.deepEqual(parseCheckinResult({ data: { checked_in: true, reward_amount: 'unknown' } }), { status: 'success' })
  for (const data of [undefined, {}, { checked_in: false }, { checked_in: 'true' }, { idempotent: true }, { checked_in: true, reward_status: '4', reward_amount: 200 }]) {
    assert.throws(() => parseCheckinResult({ data }))
  }
})

test('a configured project is attached only to a newly created conversation', () => {
  const options = { model, runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env', project: { projectId: '38437326922973186', projectName: 'dsh-connect-doubao-plus' } }
  const created = buildWorkBody('hello', options)
  const option = record(created.option)!, ext = record(created.ext)!
  assert.equal(record(option.conversation_init_option)?.project_id, '38437326922973186')
  assert.equal(record(JSON.parse(String(ext.conversation_init_option)))?.project_id, '38437326922973186')
  const task = record(option.general_task_param)!
  assert.equal(task.project_id, '38437326922973186')
  assert.equal((record(JSON.parse(String(task.task_input_json)))?.project_context as Record<string, unknown> | undefined)?.project_id, '38437326922973186')
  const continued = buildWorkBody('hello', { ...options, conversation: { conversationId: 'thread-1', requestMode: 'chat' } })
  assert.equal(record(record(continued.option)?.conversation_init_option)?.project_id, undefined)
  assert.equal(record(continued.ext)?.conversation_init_option, undefined)
})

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

test('direct work requests use the saved reasoning default and preserve explicit effort selection', () => {
  const configured = { ...model, defaultReasoningEffort: '8' }
  const options = { model: configured, runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' }
  for (const [body, expected] of [[buildWorkBody('hello', options), 8], [buildWorkBody('hello', { ...options, reasoningEffort: '3' }), 3]] as const) {
    const option = record(body.option)!
    assert.equal(record(option.model_config)?.reasoning_effort, expected)
    assert.equal(record(option.conversation_init_ext)?.reasoning_effort, String(expected))
    assert.equal(record(option.aggregate_params)?.reasoning_effort, String(expected))
  }
})

test.each([{ label: 'missing', reasoningLevels: undefined }, { label: 'empty', reasoningLevels: [] }])('$label effort menus honor the fallback ladder', ({ reasoningLevels }) => {
  const options = { model: { ...model, reasoningLevels }, runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' }
  for (const [requested, expected] of [[undefined, 5], ['3', 3], ['low', 3]] as const) {
    const body = buildWorkBody('summarize the conversation', { ...options, reasoningEffort: requested })
    const option = record(body.option)!
    assert.equal(record(option.model_config)?.reasoning_effort, expected)
    assert.equal(record(option.conversation_init_ext)?.reasoning_effort, String(expected))
    assert.equal(record(option.aggregate_params)?.reasoning_effort, String(expected))
  }
})

test('the last menu effort is the default while explicit named efforts keep their protocol meaning', () => {
  const configured = { ...model, reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '5', name: '高', level: 5 }, { id: '8', name: '中', level: 8 }] }
  const options = { model: configured, runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' }
  assert.equal(record(record(buildWorkBody('hello', options).option)?.model_config)?.reasoning_effort, 8)
  assert.equal(record(record(buildWorkBody('hello', { ...options, reasoningEffort: 'high' }).option)?.model_config)?.reasoning_effort, 5)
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
  assert.equal(models[0].reasoning, true)
  assert.equal(models[1].reasoning, false)
  assert.equal(models[1].thinking, 'disabled')
  assert.equal(models[0].enabled, false)
  assert.equal(models[0].badge, '0.01x')
  assert.equal(models[0].contextWindow, DEFAULT_CONTEXT_WINDOW)
})

test('model discovery deduplicates large reasoning menus in first-seen order', () => {
  const options = Array.from({ length: 2048 }, (_, level) => ({ name: `档位 ${level}`, level }))
  options.push({ name: '重复首项', level: 0 }, { name: '重复末项', level: 2047 })
  const models = parseModels({ data: { entry_list: [{ active_switch_conf: { menu_conf: { item_list: [{
    model_item_key: 'large-menu', name: '大菜单', default_mode: '3', reasoning_effort_config: { option_list: options },
  }] } } }] } })
  assert.equal(models[0].reasoningLevels?.length, 2048)
  assert.equal(models[0].reasoningLevels?.[0].name, '档位 0')
  assert.equal(models[0].reasoningLevels?.at(-1)?.name, '档位 2047')
})

test('model menu preserves current campaign labels and multipliers without inventing missing tags', () => {
  const labels = ['小额免费', '限时优惠 0.01x', '0.65x', '新上线 0.80x']
  const models = parseModels({ data: { entry_list: [{ active_switch_conf: { menu_conf: { item_list: [
    ...labels.map((label, index) => ({ model_item_key: `tag-${index}`, name: `模型 ${index}`, default_mode: '3', tag_list: [{ text: ` ${label} ` }, { text: label }, null, {}, { text: '' }, { text: 123 }] })),
    { model_item_key: 'multiple', name: '多个标签', default_mode: '3', tag_list: [{ text: '新上线' }, { text: '0.47x' }] },
    { model_item_key: 'no-tags', name: '没有活动标签', default_mode: '3' },
  ] } } }] } })
  assert.deepEqual(models.slice(0, labels.length).map(model => model.badge), labels)
  assert.equal(models.at(-2)?.badge, '新上线 · 0.47x')
  assert.equal(models.at(-1)?.badge, undefined)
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

test('quota ignores invalid grouped numbers and out-of-range reset timestamps', () => {
  const quota = parseQuota({ data: { window_limit_section: { window_limit_groups: [{ window_limits: [
    { window_type: 4, total_amount: '1,,000', used_amount: '1,2', end_time: 1e300 },
    { window_type: 4, total_amount: '9,000', used_amount: '449', end_time: 1800000000000 },
  ] }] } } })
  assert.equal(quota.available, 8551)
  assert.equal(quota.windows[0].total, undefined)
  assert.equal(quota.windows[0].used, undefined)
  assert.equal(quota.windows[0].resetAt, undefined)
  assert.equal(quota.windows[1].resetAt, new Date(1800000000000).toISOString())
})

test('soon-expiring points use only actual incentive balances ending within seven days', () => {
  const now = Date.now()
  const quota = parseQuota({ data: {
    window_limit_section: { window_limit_groups: [{ feature_group_name: '套餐积分', window_limits: [{ window_type: 4, total_amount: 100, used_amount: 0, end_time: Math.floor((now + 24 * 60 * 60 * 1000) / 1000) }] }] },
    incentive_quota_section: { window_limit_groups: [{ window_limits: [
      { window_type: 3, total_amount: '50', used_amount: '19.78', end_time: now + 2 * 24 * 60 * 60 * 1000 },
      { window_type: 3, total_amount: 80, used_amount: 20, end_time: Math.floor((now + 9 * 24 * 60 * 60 * 1000) / 1000) },
      { window_type: 1, total_amount: 80, used_amount: 20, end_time: now + 24 * 60 * 60 * 1000 },
      { window_type: 3, used_percent: 25, end_time: now + 24 * 60 * 60 * 1000 },
    ] }] },
  } })
  assert.equal(quota.expiringSoon, 30.22)
  assert.equal(quota.available, 190.22)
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
