import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseToolCalls } from '../src/doubao/tools.js'

const parse = (parameters: Record<string, unknown>, args: Record<string, unknown>) => parseToolCalls(
  '```doubao-tool\n' + JSON.stringify({ name: 'tool', arguments: args }) + '\n```',
  [{ type: 'function', function: { name: 'tool', parameters } }],
)

test('tool schemas enforce boolean subschemas for properties, arrays and composition', () => {
  for (const [schema, args] of [
    [{ properties: { forbidden: false } }, { forbidden: 'x' }],
    [{ properties: { values: { type: 'array', items: false } } }, { values: [1] }],
    [{ allOf: [true, false] }, {}],
    [{ anyOf: [false, false] }, {}],
    [{ oneOf: [true, true] }, {}],
    [{ properties: { value: null } }, { value: 1 }],
  ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
    const result = parse(schema, args)
    assert.equal(result.calls.length, 0, JSON.stringify(schema))
    assert.equal(result.rejectedCalls, true)
  }
  for (const schema of [{ properties: { value: true } }, { allOf: [true] }, { anyOf: [false, true] }, { oneOf: [false, true] }]) {
    assert.equal(parse(schema, { value: 1 }).calls.length, 1)
  }
})

test('tool schema string lengths count Unicode code points', () => {
  const schema = { properties: { value: { type: 'string', minLength: 1, maxLength: 1 } } }
  assert.equal(parse(schema, { value: '😀' }).calls.length, 1)
  assert.equal(parse(schema, { value: '😀界' }).calls.length, 0)
  assert.equal(parse(schema, { value: '' }).calls.length, 0)
})
