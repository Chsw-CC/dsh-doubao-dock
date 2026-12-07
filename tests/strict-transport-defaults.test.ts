import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, vi } from 'vitest'
import { DoubaoClient, DoubaoError, type DoubaoClientOptions } from '../src/doubao/client.js'
import { BridgeIdentityError, type BridgeTransport } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'
import { getAccountScheduler, RequestCooldownError, resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=private-default-fixture', userAgent: 'Offline', query: { aid: 'fixture', device_id: 'fixture' }, capturedAt: '2026-12-07' }
const identity = { userId: 'private-selected-user' }
const model: ModelConfig = { id: '9', modelItemKey: '9', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const operations = ['identity', 'quota', 'models', 'projects', 'create-project', 'chat', 'model-test'] as const
async function operate(client: DoubaoClient, kind: typeof operations[number]): Promise<unknown> {
  if (kind === 'identity') return client.getIdentity()
  if (kind === 'quota') return client.getQuota()
  if (kind === 'models') return client.listModels()
  if (kind === 'projects') return client.listProjects(new AbortController().signal)
  if (kind === 'create-project') return client.createProject('Alpha', new AbortController().signal)
  for await (const _event of client.streamWorkChat('offline', { model, requestMode: 'chat', requestKind: kind === 'model-test' ? 'model-test' : 'harness' })) { /* Drain. */ }
}

function fixture(extra: Partial<DoubaoClientOptions> = {}) {
  const calls = { direct: 0, business: 0, identity: 0, prepare: 0 }
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => { calls.prepare++; return true },
    json: async (url, _body, _port, _signal, _protocol, expectedUserId) => {
      assert.equal(expectedUserId, identity.userId, 'the actual dispatch must receive the selected identity')
      if (new URL(url).pathname === PATHS.identity) {
        calls.identity++
        return { status: 200, text: JSON.stringify({ code: 0, data: { name: 'Offline', user_id_str: identity.userId } }) }
      }
      calls.business++
      throw new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH')
    },
    stream: async function* (_url, _body, _port, _signal, _onResponse, expectedUserId) {
      assert.equal(expectedUserId, identity.userId)
      calls.business++
      throw new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH')
    },
  }
  return { calls, client: new DoubaoClient({ session, identity, bridgeTransport, fetch: async () => { calls.direct++; throw new Error('unsigned account request') }, ...extra }) }
}

test.each(operations)('default %s requires the bridge even without an explicit bridge option', async operation => {
  const f = fixture({ bridgeTransport: { available: async () => false, ensure: async () => false, json: async () => { throw new Error('must not dispatch') }, stream: async function* () { throw new Error('must not dispatch') } } })
  await assert.rejects(operate(f.client, operation), { code: 'BRIDGE_UNAVAILABLE', local: true })
  assert.equal(f.calls.direct, 0)
})

test.each(operations)('disabling the bridge blocks %s locally instead of enabling direct HTTP', async operation => {
  const f = fixture({ bridge: false })
  await assert.rejects(operate(f.client, operation), { code: 'BRIDGE_DISABLED', local: true })
  assert.deepEqual(f.calls, { direct: 0, business: 0, identity: 0, prepare: 0 })
})

test.each(operations.filter(operation => operation !== 'identity'))('default %s preserves a dispatch-page mismatch after a successful precheck', async operation => {
  const f = fixture()
  await assert.rejects(operate(f.client, operation), error => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'BRIDGE_ACCOUNT_MISMATCH')
    assert.equal(error.local, true)
    assert.doesNotMatch(error.message, /private|sessionid|https:/)
    return true
  })
  assert.equal(f.calls.identity, 1)
  assert.equal(f.calls.business, 1, 'one guarded attempt only; no replay after its account check fails')
  assert.equal(f.calls.direct, 0)
})

test.each([200, 403, 429])('identity HTTP %s verification refusals retain the shared pause and never reach business APIs', async status => {
  vi.useFakeTimers()
  const accountId = randomUUID()
  let probes = 0
  const f = fixture({ accountId, bridgeTransport: {
    available: async () => true, ensure: async () => true,
    json: async url => {
      assert.equal(new URL(url).pathname, PATHS.identity)
      probes++
      return { status, text: JSON.stringify({ code: 710022004, decision: { type: 'verify' } }) }
    },
    stream: async function* () { assert.fail('identity refusals must stop before generation') },
  } })
  try {
    await assert.rejects(f.client.getQuota(), { code: 'RISK_CHALLENGE' })
    assert.throws(() => getAccountScheduler(accountId).assertAvailable(), error => error instanceof RequestCooldownError && error.retryAfterMs > 0)
    await vi.advanceTimersByTimeAsync(120_000)
    const next = fixture({ accountId })
    await assert.rejects(next.client.listModels(), { code: 'RISK_CHALLENGE', local: true })
    assert.deepEqual(next.calls, { direct: 0, business: 0, identity: 0, prepare: 0 })
    assert.equal(probes, 1)
    assert.equal(f.calls.direct, 0)
  } finally { resetAccountScheduler(accountId); vi.useRealTimers() }
})

test.each(['code', 'error_code', 'status_code'])('identity validation rejects malformed or refused %s fields', async field => {
  for (const value of [null, false, '', 42]) {
    const f = fixture({ bridgeTransport: {
      available: async () => true, ensure: async () => true,
      json: async url => {
        assert.equal(new URL(url).pathname, PATHS.identity)
        return { status: 200, text: JSON.stringify({ [field]: value, data: { user_id_str: identity.userId, name: 'Offline' } }) }
      },
      stream: async function* () { assert.fail('invalid identity must not dispatch') },
    } })
    await assert.rejects(f.client.getQuota(), { code: 'BRIDGE_IDENTITY_UNCONFIRMED', local: true })
    assert.equal(f.calls.direct, 0)
  }
})

test.each(['not JSON', '', 'null', '{}'])('identity HTTP 429 retains cooldown without a usable envelope (%s)', async text => {
  const accountId = randomUUID()
  let probes = 0
  const f = fixture({ accountId, bridgeTransport: {
    available: async () => true, ensure: async () => true,
    json: async url => { assert.equal(new URL(url).pathname, PATHS.identity); probes++; return { status: 429, text } },
    stream: async function* () { assert.fail('a throttled identity check must not generate') },
  } })
  try {
    await assert.rejects(f.client.getQuota(), { code: 'RATE_LIMITED' })
    const next = fixture({ accountId })
    await assert.rejects(next.client.getQuota(), { code: 'REQUEST_COOLDOWN', local: true })
    assert.deepEqual(next.calls, { direct: 0, business: 0, identity: 0, prepare: 0 })
    assert.equal(probes, 1)
    assert.equal(f.calls.direct, 0)
  } finally { resetAccountScheduler(accountId) }
})
