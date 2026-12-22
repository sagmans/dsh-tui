/**
 * Formatting and size-measurement helpers shared between tool call and tool
 * result presenters so retention stats, diff hunks, and skill titles behave identically.
 */

import type { FileDiff, ReadResultView } from '@deepseek-ai/dsh-tools'
import { type CardRow, type CardStat, cardRow, contentLines } from '../cards.ts'
import { countTokens, formatTokens } from '../tokens.ts'

/** Verbs a presenter may open its title with that only restate the call. */
const REDUNDANT_TITLE_LEADS = ['Load '] as const

/** The one tool whose declared title is a label followed by a subject. */
const SKILL_TOOL = 'skill'

function withoutTrailingBreaks(text: string): string {
  return text.replace(/\n+$/, '')
}

function lineCount(text: string): number {
  const body = withoutTrailingBreaks(text)
  return body === '' ? 0 : body.split('\n').length
}

/** Help readers compare displayed text volume before opening a card. */
function sizeStats(text: string): readonly CardStat[] {
  const body = withoutTrailingBreaks(text)
  const lines = lineCount(body)
  const tokens = countTokens(body)
  const stats: CardStat[] = []
  if (lines > 0) stats.push({ kind: 'size', text: `${lines} line${lines === 1 ? '' : 's'}` })
  if (tokens > 0) stats.push({ kind: 'size', text: `${formatTokens(tokens)} tok` })
  return stats
}

/** A file change's split into added, changed, and removed lines netted per file. */
function changeStats(diffs: readonly FileDiff[]): readonly CardStat[] {
  let added = 0
  let changed = 0
  let removed = 0
  for (const diff of diffs) {
    let fileAdded = 0
    let fileRemoved = 0
    for (const row of renderFileDiff(diff)) {
      const cls = row.parts[0]?.class
      if (cls === 'added') fileAdded += 1
      else if (cls === 'removed') fileRemoved += 1
    }
    const fileChanged = Math.min(fileAdded, fileRemoved)
    added += fileAdded - fileChanged
    changed += fileChanged
    removed += fileRemoved - fileChanged
  }
  const stats: CardStat[] = []
  if (added > 0) stats.push({ kind: 'added', text: String(added) })
  if (changed > 0) stats.push({ kind: 'changed', text: String(changed) })
  if (removed > 0) stats.push({ kind: 'removed', text: String(removed) })
  return stats
}

/** Summarize a read window with line offset range, line count, and estimated token size. */
export function readStats(read: ReadResultView): readonly CardStat[] {
  const text =
    read.lines.length > 0
      ? read.lines.map((line) => line.text).join('\n')
      : contentLines(read.content).join('\n')
  const count = read.lines.length > 0 ? read.lines.length : lineCount(text)
  const start = read.offset
  const stats: CardStat[] = [
    { kind: 'size', text: count <= 1 ? `L${start}` : `L${start}–${start + count - 1}` },
    { kind: 'size', text: `${count} line${count === 1 ? '' : 's'}` },
  ]
  const tokens = countTokens(withoutTrailingBreaks(text))
  if (tokens > 0) stats.push({ kind: 'size', text: `${formatTokens(tokens)} tok` })
  return stats
}

/** Report size when prior content was absent, otherwise net per-file change counts. */
export function diffStats(diffs: readonly FileDiff[]): readonly CardStat[] {
  const withoutPrior = diffs.length > 0 && diffs.every((diff) => diff.oldText === null)
  return withoutPrior ? sizeStats(diffs.map((diff) => diff.newText).join('\n')) : changeStats(diffs)
}

/** Trim shared edges to present coarse diff hunks while leaving retention to callers. */
export function renderFileDiff(diff: FileDiff): CardRow[] {
  const before = diff.oldText === null ? [] : diff.oldText.split('\n')
  const after = diff.newText.split('\n')
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1
  let tail = 0
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail += 1
  const removed = before.slice(head, before.length - tail)
  const added = after.slice(head, after.length - tail)
  const header = diff.oldText === null ? 'new' : `-${removed.length} +${added.length}`
  const rows: CardRow[] = [cardRow('header', `${diff.path}  ${header}`)]
  if (head > 0)
    rows.push(cardRow('hunk', `@@ ${head} unchanged line${head === 1 ? '' : 's'} before`))
  for (const line of removed) rows.push(cardRow('removed', `-${line}`))
  for (const line of added) rows.push(cardRow('added', `+${line}`))
  if (tail > 0)
    rows.push(cardRow('hunk', `@@ ${tail} unchanged line${tail === 1 ? '' : 's'} after`))
  return rows
}

/** Preserve an optional skill badge field without attaching undefined keys. */
export function skillOf(skill: string | undefined): { skill?: string } {
  return skill === undefined || skill === '' ? {} : { skill }
}

/** Split the `skill <name>` presenter title so the loaded skill name renders separately. */
export function skillHead(shown: string, name: string): { label: string; skill?: string } {
  const skill =
    name === SKILL_TOOL && shown.startsWith(`${SKILL_TOOL} `)
      ? shown.slice(SKILL_TOOL.length + 1).trim()
      : undefined
  return skill === undefined || skill === '' ? { label: shown } : { label: SKILL_TOOL, skill }
}

/** Normalize redundant leading title verbs declared by presenters. */
export function titleOfView(view: { title?: string }, fallback: string): string {
  const declared = view.title?.trim() ?? ''
  const lead = REDUNDANT_TITLE_LEADS.find((prefix) => declared.startsWith(prefix))
  const shown = lead === undefined ? declared : declared.slice(lead.length).trim()
  return shown === '' ? fallback : shown
}

/** Format a read line keeping its line number styled apart from source text. */
export function readLine(number: number, text: string): CardRow {
  return {
    parts: [
      { class: 'lineNumber', text: `${number}:` },
      { class: 'line', text: ` ${text}` },
    ],
  }
}

/** Format a search hit with path, line number, and matched content tokens. */
export function searchHit(path: string, lineNumber: number, line: string): CardRow {
  return {
    parts: [
      { class: 'path', text: path },
      { class: 'lineNumber', text: `:${lineNumber}:` },
      { class: 'match', text: ` ${line}` },
    ],
  }
}
