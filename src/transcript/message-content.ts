/**
 * What a durable message says, read out of its content blocks.
 *
 * A block is whatever the harness recorded — text, a thought, or a tool result
 * that carries its model-facing content one level deeper — and a reader is shown
 * only the few shapes this module recognises. It sits apart from the fold
 * because reading a recorded message is the same whether the message arrived
 * live or came back out of a log.
 */

/** Non-object recorded blocks must not interrupt transcript reconstruction; object fields still need their own checks. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined
}

/** Walk content block trees iteratively so deeply nested payloads never overflow the call stack. */
export function visitContentBlocks(
  content: unknown,
  onBlock: (record: Record<string, unknown>) => boolean | undefined,
): void {
  if (!Array.isArray(content)) return
  // Heap-backed iterators retain depth-first order without consuming the JavaScript call stack.
  const pending: Array<Iterator<unknown>> = [content.values()]
  for (let top = pending.at(-1); top !== undefined; top = pending.at(-1)) {
    const item = top.next()
    if (item.done) {
      pending.pop()
      continue
    }
    const record = asRecord(item.value)
    if (record === undefined) continue
    if (onBlock(record) === false) continue
    if (Array.isArray(record.content)) pending.push(record.content.values())
  }
}

/** The visible lines a content block list holds, thoughts excluded. */
export function contentLinesOf(content: unknown): string[] {
  const lines: string[] = []
  visitContentBlocks(content, (record) => {
    // A thought is a row of its own; reading it here would hand the model's
    // private reasoning to the reader as though it had been said out loud.
    if (record.type === 'reasoning') return false
    // Any block that carries text counts; a tool-result block also holds its
    // model-facing content one level deeper.
    // Recorded blocks can exceed the engine's argument limit; keep every line without argument spreading.
    if (typeof record.text === 'string') {
      for (const line of record.text.split('\n')) lines.push(line)
    }
    return true
  })
  return lines
}

/** The same lines as one string, for the callers that store text rather than rows. */
export function textOfContent(content: unknown): string {
  return contentLinesOf(content).join('\n')
}

/**
 * The thoughts a durable message carries, in the order they were recorded.
 *
 * A recorded thought is the only path a resumed session has to the model's
 * reasoning, and the live stream does not outlive the turn that produced it.
 */
export function reasoningTextsOf(content: unknown): string[] {
  const thoughts: string[] = []
  visitContentBlocks(content, (record) => {
    if (record.type === 'reasoning' && typeof record.text === 'string') thoughts.push(record.text)
    return true
  })
  return thoughts
}
