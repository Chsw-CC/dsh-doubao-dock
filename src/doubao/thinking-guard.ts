/**
 * Pathological-repetition guard for Doubao's deep-thinking stream.
 *
 * A reasoning model can enter a loop that never terminates: the same sentence
 * repeated until the output budget is gone. On Doubao that also keeps the quota
 * window open and never produces an answer. This guard stops RELAYING the
 * reasoning once the tail window is demonstrably repetitive; it never cancels
 * the upstream turn, because an answer may still follow the reasoning.
 *
 * Detection is borrowed from the TRAE channel in dsh-our-free-model (MIT): a
 * tail window, the ratio of distinct characters to total characters, and a
 * floor on sustained repetitive volume. Characters, not lines, are measured:
 * short numbered lines are normal, while a real loop repeats sentences.
 */

const DEFAULT_WINDOW_CHARS = 3000
const DEFAULT_MAX_DISTINCT_CHAR_RATIO = 0.35
const DEFAULT_MIN_LINES = 40
const DEFAULT_MIN_LOOP_CHARS = 2000

export interface ThinkingLoopGuardOptions {
  windowChars?: number
  maxDistinctCharRatio?: number
  minLines?: number
  minLoopChars?: number
}

export interface ThinkingLoopDiagnostics {
  observedChars: number
  lines: number
  distinctLines: number
  distinctCharRatio: number
  runChars: number
}

export interface ThinkingLoopGuard {
  /** Returns true exactly once, on the first call that confirms the loop. */
  observe(delta: string): boolean
  readonly detected: boolean
  readonly diagnostics: ThinkingLoopDiagnostics | undefined
}

/** Any explicit falsy value disables the guard; unset means enabled. */
export function thinkingGuardEnabled(raw: string | undefined = process.env.DOUBAO_DOCK_THINKING_GUARD): boolean {
  if (raw === undefined) return true
  const value = raw.trim().toLowerCase()
  return !(value === '0' || value === 'false' || value === 'no' || value === 'off')
}

export function createThinkingLoopGuard(options: ThinkingLoopGuardOptions = {}): ThinkingLoopGuard {
  const windowChars = options.windowChars ?? DEFAULT_WINDOW_CHARS
  const maxRatio = options.maxDistinctCharRatio ?? DEFAULT_MAX_DISTINCT_CHAR_RATIO
  const minLines = options.minLines ?? DEFAULT_MIN_LINES
  const minLoopChars = options.minLoopChars ?? DEFAULT_MIN_LOOP_CHARS

  let text = ''
  let detected = false
  let runChars = 0
  let hit: ThinkingLoopDiagnostics | undefined

  return {
    get detected(): boolean { return detected },
    get diagnostics(): ThinkingLoopDiagnostics | undefined { return hit },
    observe(delta: string): boolean {
      if (detected || delta === '') return false
      text += delta
      // Only the tail matters: a loop is local and sustained, and scanning the
      // whole reasoning would make the guard quadratic.
      const window = text.slice(Math.max(0, text.length - windowChars))
      const lines = window.split('\n').map(line => line.trim()).filter(line => line.length > 0)
      const totalChars = lines.reduce((sum, line) => sum + line.length, 0)
      const distinctChars = [...new Set(lines)].reduce((sum, line) => sum + line.length, 0)
      const ratio = totalChars === 0 ? 1 : distinctChars / totalChars

      if (!(lines.length >= minLines && ratio < maxRatio)) {
        // A recovery resets the run; a later loop is judged on its own stretch.
        runChars = 0
        return false
      }
      runChars += delta.length
      if (runChars < minLoopChars) return false

      detected = true
      hit = {
        observedChars: text.length,
        lines: lines.length,
        distinctLines: new Set(lines).size,
        distinctCharRatio: ratio,
        runChars,
      }
      return true
    },
  }
}
