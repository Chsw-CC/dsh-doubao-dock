/** Project list/create command payloads used by the `/im/project/*` endpoints. */
export interface DoubaoProjectSummary {
  projectId: string
  name: string
  conversationCount: number
}

export interface DoubaoProjectPage {
  projects: DoubaoProjectSummary[]
  nextCursor?: string | number
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function parseProjectList(payload: unknown): DoubaoProjectSummary[] {
  return parseProjectPage(payload).projects
}

export function parseProjectPage(payload: unknown): DoubaoProjectPage {
  const body = object(object(payload)?.downlink_body)
  const downlink = object(body?.list_projects_downlink_body)
  if (!downlink || !Array.isArray(downlink.projects)) throw new Error('豆包项目列表响应格式无效。')
  const hasMore = downlink.has_more
  if (hasMore !== undefined && ![true, false, 0, 1, '0', '1'].includes(hasMore as boolean | number | string)) throw new Error('豆包项目分页状态无效。')
  const more = hasMore === true || hasMore === 1 || hasMore === '1'
  const cursor = downlink.next_cursor
  if (more && !((typeof cursor === 'string' && cursor.trim()) || (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0))) throw new Error('豆包项目分页缺少有效游标。')
  const projects = downlink.projects.flatMap((row): DoubaoProjectSummary[] => {
    const value = object(row)
    if (!value || typeof value.project_id !== 'string' || !value.project_id) return []
    // Deleted projects can linger briefly in the list with status 0.
    if (value.status !== undefined && Number(value.status) !== 1) return []
    return [{
      projectId: value.project_id,
      name: typeof value.name === 'string' ? value.name : '',
      conversationCount: Number(value.conversation_count ?? 0) || 0,
    }]
  })
  return { projects, ...(more ? { nextCursor: cursor as string | number } : {}) }
}

export function parseCreatedProject(payload: unknown): DoubaoProjectSummary {
  const body = object(object(payload)?.downlink_body)
  const downlink = object(body?.create_project_downlink_body)
  const project = object(downlink?.project)
  if (typeof project?.project_id !== 'string' || !project.project_id) {
    throw new Error('豆包创建了项目但没有返回 project_id。')
  }
  return {
    projectId: project.project_id,
    name: typeof project.name === 'string' ? project.name : '',
    conversationCount: 0,
  }
}
