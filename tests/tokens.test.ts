import { test } from 'vitest'
import assert from 'node:assert/strict'
import { estimateTextTokens } from '../src/doubao/tokens.js'

test('token estimation is deterministic and prices CJK above ASCII', () => {
  assert.equal(estimateTextTokens(''), 0)
  assert.equal(estimateTextTokens('hello'), 2)
  assert.ok(estimateTextTokens('你好世界') >= 4)
  assert.ok(estimateTextTokens('你好世界') > estimateTextTokens('hello'))
  assert.equal(estimateTextTokens('hello'), estimateTextTokens('hello'))
})

test('token estimation never exceeds the host four-characters-per-token floor', () => {
  for (const text of ['a', 'hello world', '你好', '😀😀', 'line\n'.repeat(1000)]) {
    assert.ok(estimateTextTokens(text) >= Math.ceil(text.length / 4))
  }
})
