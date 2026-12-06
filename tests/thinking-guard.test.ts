import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createThinkingLoopGuard } from '../src/doubao/thinking-guard.js'

test('repeated reasoning lines trigger the loop guard exactly once', () => {
  const guard = createThinkingLoopGuard()
  const line = '同一句话反复出现，没有任何新的信息。\n'
  let hits = 0
  for (let index = 0; index < 400; index += 1) if (guard.observe(line)) hits += 1
  assert.equal(hits, 1)
  assert.equal(guard.detected, true)
  assert.ok((guard.diagnostics?.distinctCharRatio ?? 1) < 0.35)
})

test('ordinary varied reasoning never triggers the guard', () => {
  const guard = createThinkingLoopGuard()
  const text = Array.from({ length: 120 }, (_, index) => `第 ${index} 步：检查文件、运行测试并记录不同的结果。\n`).join('')
  assert.equal(guard.observe(text), false)
  assert.equal(guard.detected, false)
})

test('a short repeated burst below the sustained floor is allowed', () => {
  const guard = createThinkingLoopGuard()
  for (let index = 0; index < 30; index += 1) assert.equal(guard.observe('嗯。\n'), false)
  assert.equal(guard.detected, false)
})
