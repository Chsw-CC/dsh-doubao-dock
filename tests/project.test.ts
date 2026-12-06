import { test } from 'vitest'
import assert from 'node:assert/strict'
import { DoubaoClient, DoubaoError } from '../src/doubao/client.js'
import { parseCreatedProject, parseProjectList } from '../src/doubao/project.js'

const session = { cookie: 'sessionid=project-fixture', userAgent: 'Offline Project', referer: 'https://www.doubao.com/chat/', capturedAt: '2026-12-06T00:00:00.000Z' }

test('parses visible projects and drops tombstones', () => {
  const projects = parseProjectList({ downlink_body: { list_projects_downlink_body: { projects: [
    { project_id: 'p1', name: 'Alpha', conversation_count: 2, status: 1 },
    { project_id: 'p2', name: 'Deleted', status: 0 },
    { project_id: '', name: 'Invalid' },
  ] } } })
  assert.deepEqual(projects, [{ projectId: 'p1', name: 'Alpha', conversationCount: 2 }])
})

test('parses the project returned by create', () => {
  assert.deepEqual(parseCreatedProject({ downlink_body: { create_project_downlink_body: { project: { project_id: 'p2', name: 'Beta' } } } }), {
    projectId: 'p2', name: 'Beta', conversationCount: 0,
  })
  assert.throws(() => parseCreatedProject({ downlink_body: { create_project_downlink_body: {} } }))
})

test('finds an existing project by exact name without creating another', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    fetch: async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} })
      return Response.json({ status_code: 0, downlink_body: { list_projects_downlink_body: { projects: [{ project_id: 'p1', name: 'Alpha', status: 1 }] } } })
    },
  })
  const project = await client.resolveProjectByName('  Alpha  ', new AbortController().signal)
  assert.equal(project.projectId, 'p1')
  assert.equal(calls.length, 1)
  assert.match(String(calls[0].init.headers && (calls[0].init.headers as Record<string, string>)['content-type']), /encoding=utf-8/)
  assert.equal(JSON.parse(String(calls[0].init.body)).cmd, 4605)
})

test('creates a missing project on first use', async () => {
  const cmds: number[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body))
      cmds.push(body.cmd)
      if (body.cmd === 4605) return Response.json({ status_code: 0, downlink_body: { list_projects_downlink_body: { projects: [] } } })
      assert.deepEqual(body.uplink_body.create_project_uplink_body, { name: 'Beta' })
      return Response.json({ status_code: 0, downlink_body: { create_project_downlink_body: { project: { project_id: 'p2', name: 'Beta' } } } })
    },
  })
  const project = await client.resolveProjectByName('Beta', new AbortController().signal)
  assert.deepEqual(project, { projectId: 'p2', name: 'Beta', conversationCount: 0 })
  assert.deepEqual(cmds, [4605, 4600])
})

test('surfaces a project service refusal without leaking the response body', async () => {
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    fetch: async () => Response.json({ status_code: 710010702, status_desc: 'private upstream text' }),
  })
  await assert.rejects(client.resolveProjectByName('Alpha', new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'PROJECT_REQUEST_FAILED')
    assert.doesNotMatch(error.message, /private upstream text/)
    return true
  })
})
