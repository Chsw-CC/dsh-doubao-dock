/** Frozen parseFrames from dc0edcbb66d19dcbc8d3f404c915e473ae40f231.
 * Original parser SHA256: b62957530f55c625f414f7e0955a93f59886dc7de56fb6d2e95974be1c59a3f7.
 * Keep independent of production parsing for differential regression tests.
 */
interface DoubaoFrame { id?: string; event?: string; data: string }
export function parseFrames(buffer: string): { frames: DoubaoFrame[]; rest: string } {
  const frames: DoubaoFrame[] = []
  let rest = buffer
  for (;;) {
    const separator = /\r?\n\r?\n/.exec(rest)
    if (!separator) return { frames, rest }
    const block = rest.slice(0, separator.index)
    rest = rest.slice(separator.index + separator[0].length)
    const frame: DoubaoFrame = { data: '' }
    const data: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
      if (field === 'event') frame.event = value
      else if (field === 'id') frame.id = value
      else if (field === 'data') data.push(value)
    }
    frame.data = data.join('\n')
    if (frame.event || frame.data) frames.push(frame)
  }
}
