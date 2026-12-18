/** Footer wrapping must not turn an empty scope into false proof that a draft vanished. */
const EDITOR_ROW = /^\s*│/u
const FOOTER = /^\s*[●▶] (?:ready|working)\b/u
const MAX_EDITOR_FOOTER_GAP = 3

/** Only the current prompt block beside the footer counts, not a picker or transcript card above it. */
export function editorText(text) {
  const lines = text.split('\n')
  const footer = lines.findLastIndex((line) => FOOTER.test(line))
  const last = lines.findLastIndex((line, index) => index < footer && EDITOR_ROW.test(line))
  if (last < 0 || footer - last > MAX_EDITOR_FOOTER_GAP) return undefined
  let first = last
  while (first > 0 && EDITOR_ROW.test(lines[first - 1])) first--
  return lines.slice(first, last + 1).join('\n')
}

const collapseWhitespace = (value) => value.replace(/\s+/gu, ' ')

/** Scope screen text to the active editor block only when the step explicitly asks for it. */
function scopedText(text, scope) {
  return scope === 'editor' ? editorText(text) : text
}

/** Validate and normalize an `added` postcondition into non-empty substring needles. */
function parseAddedNeedles(added) {
  const needles = Array.isArray(added) ? added : [added]
  if (needles.length === 0 || needles.some((needle) => typeof needle !== 'string' || needle === ''))
    throw new Error('dogfood: added postcondition must name non-empty string(s)')
  return needles
}

/** Fail fast at startup on malformed `added` postconditions before any PTY or billed turn runs. */
export function validateScenarioAddedPostconditions(scenario) {
  for (const step of scenario.steps ?? []) {
    if (step.added !== undefined) parseAddedNeedles(step.added)
  }
  if (scenario.continuation !== undefined)
    validateScenarioAddedPostconditions(scenario.continuation)
}

/**
 * Lines whose occurrence count increased between frames, preserving leading indentation.
 *
 * A viewport scroll shifts unchanged prompt or header rows to new indices, so
 * multiset line differencing keeps pre-existing echoed text from satisfying a
 * toggle check while still recognizing newly revealed indented rows.
 */
function addedLines(before, after) {
  const counts = new Map()
  for (const line of (before ?? '').split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1)
  const added = []
  for (const line of after.split('\n')) {
    const remaining = counts.get(line) ?? 0
    if (remaining > 0) counts.set(line, remaining - 1)
    else added.push(line)
  }
  return added
}

/** Require every declared substring to appear on a line added since the previous frame. */
function matchesAddedLines(before, after, added) {
  const needles = parseAddedNeedles(added)
  const lines = addedLines(before, after)
  return needles.every((needle) => lines.some((line) => line.includes(needle)))
}

/** Match text-scoped postconditions, computing prior scope only when `added` needs it. */
function matchesScopedText(step, screenText, priorScreen) {
  const text = scopedText(screenText, step.scope)
  if (text === undefined) return false
  const visible = collapseWhitespace(text)
  if (step.expect !== undefined && !visible.includes(collapseWhitespace(step.expect))) return false
  if (step.absent !== undefined && visible.includes(collapseWhitespace(step.absent))) return false
  if (step.added !== undefined) {
    const before = scopedText(priorScreen ?? '', step.scope) ?? ''
    if (!matchesAddedLines(before, text, step.added)) return false
  }
  return true
}

/** Whether a step requires waiting on a rendered frame condition. */
export function hasFramePostcondition(step) {
  return (
    step.expect !== undefined ||
    step.absent !== undefined ||
    step.added !== undefined ||
    Boolean(step.changed)
  )
}

/** Human-readable wait target for timeout and early-exit diagnostics. */
export function framePostconditionLabel(step) {
  if (step.expect !== undefined) return JSON.stringify(step.expect)
  if (step.added !== undefined) return `added lines ${JSON.stringify(step.added)}`
  if (step.absent !== undefined) return JSON.stringify(`absence of ${step.absent}`)
  return JSON.stringify('changed current frame')
}

/** Evaluate all rendered-frame postconditions for a scenario step. */
export function matchesFramePostconditions(
  step,
  { screenText, priorScreen, hardwareCursorVisible, settled },
) {
  if (!matchesScopedText(step, screenText, priorScreen)) return false
  if (
    step.hardwareCursorVisible !== undefined &&
    hardwareCursorVisible() !== step.hardwareCursorVisible
  )
    return false
  if (step.changed && screenText === priorScreen) return false
  if (step.settled && !settled()) return false
  return true
}
