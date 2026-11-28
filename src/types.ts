/** Authentication belongs to the user's Doubao Work account, never Ark API keys. */
export interface DoubaoSessionSecret {
  cookie: string
  userAgent: string
  referer?: string
  secChUa?: string
  query?: Record<string, string>
  capturedAt: string
}
export interface SessionIdentity { userId?: string; nickname?: string; avatarUrl?: string }
export interface Account {
  id: string
  label: string
  session: DoubaoSessionSecret
  identity?: SessionIdentity
  source: 'browser' | 'manual'
  createdAt: string
}
export interface ModelConfig {
  id: string
  name: string
  modelItemKey: string
  mode: 'work'
  source: 'remote' | 'fallback' | 'manual'
  badge?: string
  reasoningLevels?: Array<{id: string; name: string; level: number}>
  enabled: boolean
  contextWindow: number
  maxTokens: number
  images: boolean
  reasoning: boolean
  tools: boolean
  thinking: 'auto' | 'enabled' | 'disabled'
}
export interface QuotaWindow { name: string; remaining?: number; used?: number; total?: number; unit?: string; resetAt?: string }
export interface QuotaSummary { planName?: string; available?: number; windows: QuotaWindow[]; updatedAt: string }
export interface Health {
  state: 'available' | 'credentials' | 'rate_limited' | 'network' | 'error' | 'unknown'
  checkedAt: string
  latencyMs?: number
  message?: string
}
export interface Activity { id: string; time: string; action: string; status: 'success' | 'error'; detail?: string }
export interface DockState {
  version: 2
  accounts: Account[]
  activeAccountId: string | null
  models: ModelConfig[]
  activities: Activity[]
  health: Record<string, Health>
  quota: Record<string, QuotaSummary>
}
export interface PublicAccount extends Omit<Account, 'session'> { sessionHint: string; health?: Health }
