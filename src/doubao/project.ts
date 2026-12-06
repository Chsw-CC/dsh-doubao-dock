/** Project list/create command payloads used by the `/im/project/*` endpoints. */
export interface DoubaoProjectSummary {
  projectId: string
  name: string
  conversationCount: number
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function parseProjectList(payload: unknown): DoubaoProjectSummary[] {
  const body = object(object(payload)?.downlink_body)
  const downlink = object(body?.list_projects_downlink_body)
  const rows = Array.isArray(downlink?.projects) ? downlink.projects : []
  return rows.flatMap((row): DoubaoProjectSummary[] => {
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
