/**
 * Pure formatting and measurement primitives for tool cards, collapsed headers,
 * detail rows, and sub-call entries. Keeps token/clipping mechanics separated
 * from TranscriptView click spans and expansion state.
 */

import { visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import {
  type CardRow,
  type CardStat,
  type CardStatKind,
  clip,
  oneLine,
  type ToolCard,
  type ToolCardKind,
} from '../../cards.ts'
import { displayText } from '../../text.ts'
import type { TuiTheme } from '../../theme.ts'
import { CARD_ROW_TOKEN, type TuiToken } from '../../theme-tokens.ts'

/** A nested call is a signpost under its card, so it sits one step shallower than that card's detail. */
export const SUBCALL_INDENT = '  '
/** Blank columns a one-line tool row keeps at the right edge. */
const COLLAPSED_EDGE_PADDING = 5
/** Hide the initial zero-second reading: the fold reports only completed whole seconds. */
const MIN_ELAPSED_SECONDS = 1
/** Preserve unmapped presenter text without assigning it a kind-specific meaning; theme visibility still applies. */
const FALLBACK_ROW_TOKEN: TuiToken = 'tool.detail'
/** The words an opened card uses when retention, not the fold, dropped rows. */
export const CARD_HINT_RETAINED = 'more lines not shown'
/** Blank columns distinguish measured facts from the label and argument; dots separate facts and outcomes within that group. */
const STAT_LEAD = '  '
const STAT_SEPARATOR = ' · '
/** The symbol that says what a fact counts; a size needs none. */
const STAT_SYMBOL: Readonly<Record<CardStatKind, string>> = {
  added: '+',
  changed: '~',
  removed: '-',
  size: '',
}
/** Which colour draws each fact, so added, changed, and removed never share one. */
const STAT_TOKEN: Readonly<Record<CardStatKind, TuiToken>> = {
  added: 'tool.stat.added',
  changed: 'tool.stat.changed',
  removed: 'tool.stat.removed',
  size: 'tool.stat.size',
}
/** The column a one-line tool row must not pass, so a cut never reaches the edge. */
export const collapsedEdge = (width: number): number => Math.max(1, width - COLLAPSED_EDGE_PADDING)
/** The indent a card's own detail rows sit under, one step inside the header above them. */
export const DETAIL_INDENT = '    '

/** Wrap one already-styled block under a prefix while pinning continuations to the same column. */
export function pushStyledWrapped(
  theme: TuiTheme,
  lines: string[],
  content: string,
  width: number,
  prefix: string,
): void {
  const lead = visibleWidth(prefix)
  const indent = ' '.repeat(lead)
  const wrapped = wrapTextWithAnsi(content, Math.max(1, width - lead))
  wrapped.forEach((line, index) => {
    lines.push(theme.cut(`${index === 0 ? prefix : indent}${line}`, width, ''))
  })
}

/** Pick the visible title token reflecting running/failed/default call state. */
export function titleTokenFor(
  theme: TuiTheme,
  state: { readonly running?: boolean; readonly failed: boolean },
  tokens: { readonly running: TuiToken; readonly failed: TuiToken },
): TuiToken {
  if (state.failed) return theme.visible(tokens.failed) ? tokens.failed : 'tool.title'
  if (state.running === true) return theme.visible(tokens.running) ? tokens.running : 'tool.title'
  return 'tool.title'
}

/** Format one detail row using presenter-owned part tokens or fallback detail styling. */
export function detailRowText(theme: TuiTheme, row: CardRow, kind: ToolCardKind): string {
  return row.parts
    .map((part) => {
      const token = CARD_ROW_TOKEN[kind]?.[part.class] ?? FALLBACK_ROW_TOKEN
      return theme.visible(token)
        ? theme.rich(part.text, { token, column: visibleWidth(DETAIL_INDENT) })
        : ''
    })
    .join('')
}

/** Styled separator between tool facts and outcomes. */
export function statSeparatorText(theme: TuiTheme): string {
  return theme.style('tool.stat.separator', STAT_SEPARATOR)
}

/** Style a loaded skill name using its dedicated token when visible, falling back to title colour. */
export function skillNameText(
  theme: TuiTheme,
  skill: string,
  titleToken: TuiToken,
  column?: number,
): string {
  const token = theme.visible('tool.skill') ? 'tool.skill' : titleToken
  return theme.visible(token)
    ? theme.rich(skill, { token, ...(column === undefined ? {} : { column }) })
    : ''
}

function cardLead(theme: TuiTheme, titleToken: TuiToken, glyphToken: TuiToken): string {
  return theme.visible(titleToken) ? theme.glyph(glyphToken) : ''
}

function cardTitleText(theme: TuiTheme, card: ToolCard, titleToken: TuiToken): string {
  return theme.visible(titleToken) ? theme.rich(card.title, { token: titleToken }) : ''
}

function cardSkillText(theme: TuiTheme, card: ToolCard, titleToken: TuiToken): string {
  return card.skill === undefined || card.skill === ''
    ? ''
    : skillNameText(theme, card.skill, titleToken)
}

function cardArgumentText(theme: TuiTheme, card: ToolCard, limit?: number): string {
  if (card.argument === undefined || card.argument === '' || !theme.visible('tool.args')) {
    return ''
  }
  const literal = displayText(card.argument)
  const shown = limit === undefined ? literal : clip(oneLine(literal), limit)
  return theme.rich(shown, { token: 'tool.args' })
}

function elapsedStatText(theme: TuiTheme, card: ToolCard): string {
  const seconds = card.elapsed ?? 0
  if (seconds < MIN_ELAPSED_SECONDS) return ''
  const token: TuiToken | undefined =
    card.running === true
      ? 'tool.running.elapsed'
      : card.subCalls !== undefined
        ? 'tool.elapsed.done'
        : undefined
  if (token === undefined || !theme.visible(token)) return ''
  return theme.style(token, `${STAT_SYMBOL.changed}${seconds}s`)
}

function renderCardStats(
  theme: TuiTheme,
  stats: readonly CardStat[] | undefined,
  lead = STAT_LEAD,
): string {
  if (stats === undefined || stats.length === 0) return ''
  const drawn = stats
    .filter((stat) => theme.visible(STAT_TOKEN[stat.kind]))
    .map((stat) =>
      theme.rich(`${STAT_SYMBOL[stat.kind]}${stat.text}`, {
        token: STAT_TOKEN[stat.kind],
      }),
    )
  if (drawn.length === 0) return ''
  return `${lead}${drawn.join(statSeparatorText(theme))}`
}

/** Build the expanded multi-line header lead and body, omitting terminal command arguments rendered below. */
export function renderExpandedToolHead(
  theme: TuiTheme,
  card: ToolCard,
  titleToken: TuiToken,
  glyphToken: TuiToken,
): { lead: string; body: string } {
  const lead = cardLead(theme, titleToken, glyphToken)
  const title = cardTitleText(theme, card, titleToken)
  const argument = card.kind === 'terminal' ? '' : cardArgumentText(theme, card)
  const head = [title, cardSkillText(theme, card, titleToken), argument]
    .filter((part) => part !== '')
    .join(' ')
  const stats = renderCardStats(theme, card.stats)
  const elapsed = elapsedStatText(theme, card)
  return {
    lead,
    body: `${head}${stats}${elapsed === '' ? '' : `${statSeparatorText(theme)}${elapsed}`}`,
  }
}

function renderCollapsedTail(
  theme: TuiTheme,
  card: ToolCard,
  hidden: number,
  separator: string,
): string {
  let tail = renderCardStats(theme, card.stats)
  if (
    card.kind === 'terminal' &&
    card.status !== undefined &&
    theme.visible('tool.terminal.status')
  ) {
    tail += `${separator}${theme.rich(card.status, { token: 'tool.terminal.status' })}`
  }
  if (card.kind === 'terminal' && hidden > 0) {
    const count = renderCardStats(
      theme,
      [{ kind: 'size', text: `${hidden} line${hidden === 1 ? '' : 's'}` }],
      '',
    )
    if (count !== '') tail += `${separator}${count}`
  }
  const elapsed = elapsedStatText(theme, card)
  if (elapsed !== '') tail += `${separator}${elapsed}`
  return tail
}

/** Build a folded card's single-row summary fitting stats and status alongside a clipped argument. */
export function renderCollapsedToolHead(
  theme: TuiTheme,
  card: ToolCard,
  hidden: number,
  titleToken: TuiToken,
  glyphToken: TuiToken,
  width: number,
): string {
  const edge = collapsedEdge(width)
  const lead = cardLead(theme, titleToken, glyphToken)
  const title = cardTitleText(theme, card, titleToken)
  const skill = cardSkillText(theme, card, titleToken)
  const separator = statSeparatorText(theme)
  let tail = renderCollapsedTail(theme, card, hidden, separator)
  const fixed =
    visibleWidth(lead) +
    visibleWidth(title) +
    visibleWidth(skill) +
    visibleWidth(tail) +
    (title !== '' && skill !== '' ? 1 : 0)
  const room = Math.max(0, edge - fixed - (title !== '' || skill !== '' ? 1 : 0))
  const argument = room > 0 ? cardArgumentText(theme, card, room) : ''
  const head = [title, skill, argument].filter((part) => part !== '').join(' ')
  if (head === '' && tail.startsWith(separator)) tail = tail.slice(separator.length)
  return `${lead}${head}${tail}`
}
