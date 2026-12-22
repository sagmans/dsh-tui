/**
 * Adapt tool-owned render intents to terminal cards without coupling the transcript
 * to tool definitions. Retention belongs here; registry lookup and exception
 * recovery belong to the agent adapter.
 */

import type {
  DiffCallView,
  DiffResultView,
  GenericCallView,
  GenericResultView,
  ReadResultView,
  SearchResultView,
  TerminalCallView,
  TerminalResultView,
  ToolCallView,
  ToolResultView,
  WebResultView,
} from '@deepseek-ai/dsh-tools'
import { bound, boundTail, type CardRow, cardRow, contentLines, type ToolCard } from '../cards.ts'
import {
  diffStats,
  readLine,
  readStats,
  renderFileDiff,
  searchHit,
  skillHead,
  skillOf,
  titleOfView,
} from './presenter-support.ts'

function terminalCallCard(terminal: TerminalCallView, name: string): ToolCard {
  const rows: CardRow[] = []
  if (terminal.description !== undefined && terminal.description !== '')
    rows.push(cardRow('output', terminal.description))
  if (terminal.cwd !== undefined && terminal.cwd !== '')
    rows.push(cardRow('cwd', `cwd ${terminal.cwd}`))
  // The header names the tool so the command can sit on its own row: a
  // terminal view's own title IS the command, and a fold must not hide it.
  const command = terminal.title?.trim() ?? ''
  return {
    kind: 'terminal',
    tool: name,
    title: name,
    ...(command === '' ? {} : { argument: command }),
    detail: bound(rows).detail,
    failed: false,
    totalLines: 0,
  }
}

function diffCallCard(diff: DiffCallView, name: string): ToolCard {
  const bounded = bound(diff.diffs.flatMap(renderFileDiff))
  // Anchor the single-row header to the opening diff instead of listing every path outside the fold.
  const path = diff.diffs[0]?.path
  if (path === undefined || path === '') {
    return {
      kind: 'diff',
      tool: name,
      title: titleOfView(diff, name),
      detail: bounded.detail,
      failed: false,
      totalLines: bounded.totalLines,
    }
  }
  return {
    kind: 'diff',
    tool: name,
    title: name,
    argument: path,
    detail: bounded.detail,
    failed: false,
    totalLines: bounded.totalLines,
  }
}

function genericCallCard(generic: GenericCallView, name: string): ToolCard {
  // Prefer the tool's UI-facing context; raw input fills an otherwise empty card.
  const lines = contentLines(generic.content)
  if (generic.rawInput !== undefined && lines.length === 0) {
    lines.push(
      typeof generic.rawInput === 'string' ? generic.rawInput : JSON.stringify(generic.rawInput),
    )
  }
  const bounded = bound(lines.map((line) => cardRow('detail', line)))
  // A call that names a file has an argument worth its own colour; one without keeps its declared title.
  const head = skillHead(titleOfView(generic, name), name)
  const location = generic.locations?.[0]?.path
  if (location === undefined || location === '') {
    return {
      kind: 'generic',
      tool: name,
      title: head.label,
      ...skillOf(head.skill),
      detail: bounded.detail,
      failed: false,
      totalLines: bounded.totalLines,
    }
  }
  return {
    kind: 'generic',
    tool: name,
    title: name,
    ...skillOf(head.skill),
    argument: location,
    detail: bounded.detail,
    failed: false,
    totalLines: bounded.totalLines,
  }
}

/**
 * Preserve a tool's call intent within terminal retention limits. Without a view,
 * only the name is available here; the agent adapter leaves raw-argument fallback
 * to the transcript instead of using this bare card.
 */
export function cardOfCall(view: ToolCallView | undefined, name: string): ToolCard {
  if (view === undefined) {
    return { kind: 'generic', tool: name, title: name, detail: [], failed: false, totalLines: 0 }
  }
  switch (view.card) {
    case 'terminal':
      return terminalCallCard(view as TerminalCallView, name)
    case 'diff':
      return diffCallCard(view as DiffCallView, name)
    default:
      return genericCallCard(view as GenericCallView, name)
  }
}

function terminalResultCard(terminal: TerminalResultView, name: string, failed: boolean): ToolCard {
  // Drop trailing newline runs so a tail preview spends its slots on real output.
  const raw = (terminal.output ?? '').replace(/\n+$/, '')
  const rows = raw === '' ? [] : raw.split('\n').map((line) => cardRow('output', line))
  const status =
    terminal.signal !== undefined && terminal.signal !== ''
      ? `signal ${terminal.signal}`
      : terminal.exitCode === undefined
        ? undefined
        : `exit ${terminal.exitCode}`
  // A command that exited non-zero, or died on a signal, failed regardless of the log's own flag.
  const endedBadly =
    terminal.exitCode === undefined
      ? terminal.signal !== undefined && terminal.signal !== ''
      : terminal.exitCode !== 0
  const bounded = boundTail(rows)
  const command = terminal.title?.trim() ?? ''
  return {
    kind: 'terminal',
    tool: name,
    title: name,
    ...(command === '' ? {} : { argument: command }),
    ...(status === undefined ? {} : { status }),
    detail: bounded.detail,
    failed: failed || endedBadly,
    totalLines: bounded.totalLines,
  }
}

function diffResultCard(diff: DiffResultView, name: string, failed: boolean): ToolCard {
  const bounded = bound(diff.diffs.flatMap(renderFileDiff))
  const path = diff.diffs[0]?.path
  const stats = diffStats(diff.diffs)
  if (path === undefined || path === '') {
    return {
      kind: 'diff',
      tool: name,
      title: titleOfView(diff, name),
      ...(stats.length === 0 ? {} : { stats }),
      detail: bounded.detail,
      failed,
      totalLines: bounded.totalLines,
    }
  }
  return {
    kind: 'diff',
    tool: name,
    title: name,
    argument: path,
    ...(stats.length === 0 ? {} : { stats }),
    detail: bounded.detail,
    failed,
    totalLines: bounded.totalLines,
  }
}

function searchResultCard(search: SearchResultView, name: string, failed: boolean): ToolCard {
  // Honor the declared shape: path listings stay compact, while content hits keep navigation context.
  const rows =
    search.shape === 'paths'
      ? search.paths.map((path) => cardRow('path', path))
      : search.files.flatMap((file) =>
          file.matches.map((match) => searchHit(file.path, match.lineNumber, match.line)),
        )
  if (search.truncated) rows.push(cardRow('truncated', `… ${search.total} total`))
  const bounded = bound(rows)
  return {
    kind: 'search',
    tool: name,
    title: titleOfView(search, name),
    detail: bounded.detail,
    failed,
    totalLines: bounded.totalLines,
  }
}

function readResultCard(read: ReadResultView, name: string, failed: boolean): ToolCard {
  const rows: CardRow[] = []
  if (read.lines.length > 0) {
    for (const line of read.lines) rows.push(readLine(line.number, line.text))
  } else {
    for (const line of contentLines(read.content)) rows.push(cardRow('line', line))
  }
  const bounded = bound(rows)
  const stats = readStats(read)
  return {
    kind: 'read',
    tool: name,
    title: name,
    ...(read.path === '' ? {} : { argument: read.path }),
    ...(stats.length === 0 ? {} : { stats }),
    detail: bounded.detail,
    failed,
    totalLines: bounded.totalLines,
  }
}

function webResultCard(web: WebResultView, name: string, failed: boolean): ToolCard {
  const rows: CardRow[] = []
  // Search views carry answers and citation sources; fetch views carry only retrieval metadata.
  if (web.kind === 'search') {
    if (web.answer !== undefined && web.answer !== '') {
      for (const line of web.answer.split('\n')) rows.push(cardRow('detail', line))
    }
    for (const source of web.sources) {
      rows.push(
        cardRow(
          'source',
          source.title === undefined ? source.url : `${source.title} — ${source.url}`,
        ),
      )
    }
    if (web.truncated) rows.push(cardRow('truncated', '… more sources'))
  } else {
    rows.push(cardRow('url', `${web.url} → ${web.statusCode}`))
    if (web.truncated) rows.push(cardRow('truncated', '… body truncated'))
  }
  const bounded = bound(rows)
  return {
    kind: 'web',
    tool: name,
    title: titleOfView(web, name),
    detail: bounded.detail,
    failed,
    totalLines: bounded.totalLines,
  }
}

function genericResultCard(
  generic: GenericResultView,
  name: string,
  failed: boolean,
  contentLinesFallback: readonly string[],
): ToolCard {
  const lines = contentLines(generic.content)
  // Use raw model payload only when the presenter supplies no text.
  const chosen = lines.length > 0 ? lines : contentLinesFallback
  const bounded = bound(chosen.map((line) => cardRow('detail', line)))
  const head = skillHead(titleOfView(generic, name), name)
  return {
    kind: 'generic',
    tool: name,
    title: head.label,
    ...skillOf(head.skill),
    detail: bounded.detail,
    failed,
    totalLines: bounded.totalLines,
  }
}

/** Preserve result context when no view exists by retaining bounded model-facing text. */
export function cardOfResult(
  view: ToolResultView | undefined,
  input: {
    readonly name: string
    readonly failed: boolean
    readonly contentLines: readonly string[]
  },
): ToolCard {
  const failed = input.failed
  if (view === undefined) {
    const bounded = bound(input.contentLines.map((line) => cardRow('detail', line)))
    return {
      kind: 'generic',
      tool: input.name,
      title: input.name,
      detail: bounded.detail,
      failed,
      totalLines: bounded.totalLines,
    }
  }
  switch (view.card) {
    case 'terminal':
      return terminalResultCard(view as TerminalResultView, input.name, failed)
    case 'diff':
      return diffResultCard(view as DiffResultView, input.name, failed)
    case 'search':
      return searchResultCard(view as SearchResultView, input.name, failed)
    case 'read':
      return readResultCard(view as ReadResultView, input.name, failed)
    case 'web':
      return webResultCard(view as WebResultView, input.name, failed)
    default:
      return genericResultCard(view as GenericResultView, input.name, failed, input.contentLines)
  }
}
