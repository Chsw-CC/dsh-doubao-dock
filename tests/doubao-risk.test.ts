import { test } from 'vitest'
import assert from 'node:assert/strict'
import { classifyDoubaoRisk, DOUBAO_RISK_DECISION_MAX_BYTES } from '../src/doubao/risk.js'

const challenge = { type: 'verify', subtype: 'slide' }
const restricted = { code: 710022004 }

test('only explicit verify decisions classify a safety challenge, independently of its numeric shell', () => {
  for (const value of [challenge, { type: 'verify' }, { type: 'verify', subtype: 'device' }, { type: 'verify', subtype: 'session' }, { type: 'verify', subtype: 'fingerprint' }]) {
    for (const raw of [value, JSON.stringify(value)]) {
      const risk = classifyDoubaoRisk({ extra: { decision: raw } }, 710022004)!
      assert.equal(risk.code, 'RISK_CHALLENGE')
      assert.equal(risk.status, 429)
      assert.equal(risk.upstreamCode, 710022004)
      assert.match(risk.message, /官方页面/)
      assert.doesNotMatch(risk.message, /重新登录|重新导入/)
      assert.equal(classifyDoubaoRisk({ decision: raw }, 999999)?.code, 'RISK_CHALLENGE')
    }
  }
})

test('known nested error wrappers support object and JSON string decisions and business-code aliases', () => {
  for (const key of ['error', 'error_detail', 'error_details']) {
    for (const field of ['code', 'error_code', 'status_code']) {
      const payload = { code: 0, [key]: { [field]: '710022004', error_details: { extra: { decision: JSON.stringify(challenge) } } } }
      assert.equal(classifyDoubaoRisk(payload)?.code, 'RISK_CHALLENGE')
      assert.equal(classifyDoubaoRisk(payload)?.upstreamCode, 710022004)
    }
  }
  assert.equal(classifyDoubaoRisk({ error: { decision: challenge } }, '710022004')?.upstreamCode, 710022004)
})

test('explicit verification rate subtypes stay request limits rather than account limits or CAPTCHA challenges', () => {
  for (const subtype of ['rate', 'rate_limit', 'rate_limited', 'ratelimit', 'rateLimit', 'request_rate_limit', 'frequency', 'request-frequency', 'speed', 'speed_limit', ' RATE ']) {
    const risk = classifyDoubaoRisk({ ...restricted, extra: { decision: { type: 'verify', subtype } } })!
    assert.equal(risk.code, 'REQUEST_RATE_LIMITED', subtype)
    assert.match(risk.message, /请求频率/)
    assert.doesNotMatch(risk.message, /重新登录|重新导入|额度不足|切换账号/)
  }
  assert.equal(classifyDoubaoRisk({ decision: { type: 'verify', subtype: 'corporate' } })?.code, 'RISK_CHALLENGE')
})

test('a bare 710022004 or an unproven decision stays restricted without inventing verification or quota evidence', () => {
  for (const value of [undefined, null, '', '{invalid', 'null', '[]', '"verify"', [], { type: 'rate' }, { type: 'VERIFY' }, { subtype: 'slide' }]) {
    const result = classifyDoubaoRisk({ ...restricted, msg: '人机验证 账号额度不足 rate limited', extra: { decision: value } })!
    assert.equal(result.code, 'REQUEST_RESTRICTED')
    assert.match(result.message, /具体原因尚未确认/)
    assert.doesNotMatch(result.message, /重新登录|重新导入|额度不足|账号限流/)
  }
  for (const field of ['code', 'error_code', 'status_code']) assert.equal(classifyDoubaoRisk({ [field]: '710022004' })?.code, 'REQUEST_RESTRICTED')
  assert.equal(classifyDoubaoRisk(undefined, 710022004)?.code, 'REQUEST_RESTRICTED')
})

test('unrelated codes, unstructured text and arbitrary response fields cannot prove a risk category', () => {
  for (const payload of [undefined, null, true, 710022004, '710022004', [], { code: 0 }, { code: 200 }, { error_code: 710012001 }, { message: 'type=verify 人机验证 rate limited' }, { data: { decision: challenge } }, { extra: { unrelated: { decision: challenge } } }]) {
    assert.equal(classifyDoubaoRisk(payload), undefined)
  }
  for (const code of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '710022004private', ' 710022004 ', '7.10022004e8', '0x2a520a54']) {
    assert.equal(classifyDoubaoRisk({}, code), undefined)
  }
})

test('JSON decisions enforce a UTF-8 byte bound before parsing', () => {
  const base = JSON.stringify({ ...challenge, padding: '' })
  const atLimit = JSON.stringify({ ...challenge, padding: 'x'.repeat(DOUBAO_RISK_DECISION_MAX_BYTES - Buffer.byteLength(base)) })
  assert.equal(Buffer.byteLength(atLimit), DOUBAO_RISK_DECISION_MAX_BYTES)
  assert.equal(classifyDoubaoRisk({ ...restricted, decision: atLimit })?.code, 'RISK_CHALLENGE')
  const overLimit = atLimit.replace('"padding":"', '"padding":"x')
  const multibyte = JSON.stringify({ ...challenge, padding: '界'.repeat(6000) })
  assert.ok(multibyte.length < DOUBAO_RISK_DECISION_MAX_BYTES && Buffer.byteLength(multibyte) > DOUBAO_RISK_DECISION_MAX_BYTES)
  for (const decision of [overLimit, multibyte]) assert.equal(classifyDoubaoRisk({ ...restricted, decision })?.code, 'REQUEST_RESTRICTED')
})

test('error traversal is bounded and does not follow arrays, arbitrary objects or cycles', () => {
  const cycle: Record<string, unknown> = { ...restricted }
  cycle.error = cycle
  assert.equal(classifyDoubaoRisk(cycle)?.code, 'REQUEST_RESTRICTED')
  let nested: Record<string, unknown> = { decision: challenge }
  for (let i = 0; i < 5; i++) nested = { error_details: nested }
  assert.equal(classifyDoubaoRisk({ ...nested, ...restricted })?.code, 'REQUEST_RESTRICTED')
  assert.equal(classifyDoubaoRisk({ ...restricted, error: [{ decision: challenge }] })?.code, 'REQUEST_RESTRICTED')
  const repeated: Record<string, unknown> = { ...restricted }
  repeated.error = repeated.error_detail = repeated.error_details = repeated
  assert.equal(classifyDoubaoRisk(repeated)?.code, 'REQUEST_RESTRICTED')
})

test('inherited properties and accessors are ignored without executing upstream values', () => {
  const inherited = Object.create({ decision: challenge, code: 710022004 })
  assert.equal(classifyDoubaoRisk(inherited), undefined)
  const payload = { ...restricted }
  for (const key of ['error', 'extra', 'decision']) Object.defineProperty(payload, key, { get() { throw new Error('must not run') } })
  assert.equal(classifyDoubaoRisk(payload)?.code, 'REQUEST_RESTRICTED')
})

test('a confirmed non-rate verification wins over conflicting nested frequency evidence', () => {
  const result = classifyDoubaoRisk({ decision: { type: 'verify', subtype: 'rate_limit' }, error: { extra: { decision: challenge } } })
  assert.equal(result?.code, 'RISK_CHALLENGE')
})

test('classification returns only fixed safe fields and never retains upstream identifiers or payloads', () => {
  const secret = 'private-cookie-device-url-challenge'
  const payload = { code: 710022004, message: secret, url: `https://example.invalid/${secret}`, cookie: secret, device_id: secret,
    extra: { decision: JSON.stringify({ ...challenge, from: secret, verify_scene: secret, challenge: { secret } }) } }
  const result = classifyDoubaoRisk(payload)!
  assert.deepEqual(Object.keys(result).sort(), ['code', 'message', 'status', 'upstreamCode'])
  assert.equal(JSON.stringify(result).includes(secret), false)
  payload.extra.decision = JSON.stringify({ type: 'verify', subtype: 'rate_limit', secret })
  assert.equal(JSON.stringify(classifyDoubaoRisk(payload)).includes(secret), false)
  payload.extra.decision = JSON.stringify({ type: 'unknown', secret })
  assert.equal(JSON.stringify(classifyDoubaoRisk(payload)).includes(secret), false)
  assert.equal(result.code, 'RISK_CHALLENGE', 'the result is independent of later payload mutations')
})
