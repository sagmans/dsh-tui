/**
 * How one tool's card draws: its header, its measured facts, the nested calls a
 * program dispatched, and the preview an opened card shows.
 *
 * Kept apart from the view that places rows because card drawing answers to the
 * presenter's own card shape and to the reader's per-tool display policy, and
 * neither of those knows about reading order or row caches.
 */
import { visibleWidth } from '@earendil-works/pi-tui'
import {
  type CardPreview,
  cardDetailRows,
  shellFoldHint,
  shellRetentionHint,
} from '../../cards/preview.ts'
import type { ToolCard, ToolSubCall } from '../../cards.ts'
import type { Keymap } from '../../input/actions.ts'
import { displayText } from '../../text.ts'
import type { TuiTheme } from '../../theme.ts'
import type { ToolDisplaySpec } from '../../tool-display.ts'
import type { LiveCallState } from '../../transcript/tool-calls.ts'
import type { TranscriptEntry } from '../../transcript.ts'
import type { ClickSpan } from '../view.ts'
import {
  CARD_HINT_RETAINED,
  collapsedEdge,
  DETAIL_INDENT,
  detailRowText,
  pushStyledWrapped,
  renderCollapsedToolHead,
  renderExpandedToolHead,
  SUBCALL_INDENT,
  skillNameText,
  statSeparatorText,
  titleTokenFor,
} from './tool-card-format.ts'

/**
 * Read current policy and interaction state through callbacks rather than capturing them when the view creates its renderer.
 * Parent-scoped nested-call keys keep one program's expansion state separate from another's.
 */
export interface ToolCardsContext {
  readonly theme: TuiTheme
  readonly keymap: () => Keymap
  readonly toolDisplay: (tool: string) => ToolDisplaySpec
  readonly expansionOf: (entry: Extract<TranscriptEntry, { kind: 'tool' }>) => boolean
  readonly subCallsOpen: (entry: Extract<TranscriptEntry, { kind: 'tool' }>) => boolean
  readonly liveCall: (callId: string) => LiveCallState
  readonly cardOpenHint: () => string
  readonly toolKey: (id: string) => string | undefined
  readonly subCallsKey: (id: string) => string | undefined
  readonly subCallKey: (parentId: string, id: string) => string
  readonly subCallOpen: (parentId: string, id: string) => boolean
}

export class ToolCards {
  constructor(private readonly context: ToolCardsContext) {}

  pushCard(
    lines: string[],
    entry: Extract<TranscriptEntry, { kind: 'tool' }>,
    width: number,
    spans: ClickSpan[],
  ): void {
    const card = this.cardOf(entry.card, this.context.liveCall(entry.id))
    const spec = this.context.toolDisplay(card.tool)
    const expanded = this.context.expansionOf(entry)
    const start = lines.length
    const preview: CardPreview = expanded
      ? { expanded: true }
      : spec.output === 'tail'
        ? { expanded: false, preview: 'tail', rows: spec.tail }
        : { expanded: false, preview: 'title' }
    const { lines: detail, hidden } = cardDetailRows(card, preview)
    this.pushCardHeader(lines, card, expanded, hidden, width)
    const headerEnd = lines.length
    const nestedKey = card.subCalls === undefined ? undefined : this.context.subCallsKey(entry.id)
    const nested = this.context.subCallsOpen(entry)
    if (nested) this.pushSubCalls(lines, entry, width, spans)
    const callsEnd = lines.length
    this.pushCardDetail(lines, card, expanded, detail, hidden, preview, width)
    this.pushCardClickSpans(spans, {
      id: entry.id,
      nestedKey,
      nested,
      expanded,
      start,
      headerEnd,
      callsEnd,
      end: lines.length,
    })
  }

  private pushCardHeader(
    lines: string[],
    card: ToolCard,
    expanded: boolean,
    hidden: number,
    width: number,
  ): void {
    const titleToken = titleTokenFor(this.context.theme, card, {
      running: 'tool.running.title',
      failed: 'tool.failed.title',
    })
    const glyphToken = card.failed ? 'tool.failed.glyph' : 'tool.glyph'
    if (expanded) {
      const { lead, body } = renderExpandedToolHead(
        this.context.theme,
        card,
        titleToken,
        glyphToken,
      )
      if (body !== '') pushStyledWrapped(this.context.theme, lines, body, width, lead)
      return
    }
    const head = renderCollapsedToolHead(
      this.context.theme,
      card,
      hidden,
      titleToken,
      glyphToken,
      width,
    )
    if (head !== '') lines.push(this.context.theme.cut(head, collapsedEdge(width), '…'))
  }

  private pushCardDetail(
    lines: string[],
    card: ToolCard,
    expanded: boolean,
    detail: readonly import('../../cards.ts').CardRow[],
    hidden: number,
    preview: CardPreview,
    width: number,
  ): void {
    if (
      expanded &&
      card.kind === 'terminal' &&
      card.argument !== undefined &&
      card.argument !== '' &&
      this.context.theme.visible('tool.args')
    ) {
      pushStyledWrapped(
        this.context.theme,
        lines,
        this.context.theme.rich(
          displayText(card.argument, { column: visibleWidth(DETAIL_INDENT) }),
          { token: 'tool.args', column: visibleWidth(DETAIL_INDENT) },
        ),
        width,
        DETAIL_INDENT,
      )
    }
    for (const row of detail) {
      const drawn = detailRowText(this.context.theme, row, card.kind)
      if (drawn !== '') lines.push(this.context.theme.cut(`${DETAIL_INDENT}${drawn}`, width, ''))
    }
    if (
      expanded &&
      card.kind === 'terminal' &&
      card.status !== undefined &&
      this.context.theme.visible('tool.terminal.status')
    ) {
      lines.push(
        this.context.theme.cut(
          `${DETAIL_INDENT}${this.context.theme.rich(card.status, { token: 'tool.terminal.status', column: visibleWidth(DETAIL_INDENT) })}`,
          width,
          '',
        ),
      )
    }
    this.pushRetentionHint(lines, card, hidden, preview, width)
  }

  private pushRetentionHint(
    lines: string[],
    card: ToolCard,
    hidden: number,
    preview: CardPreview,
    width: number,
  ): void {
    if (hidden <= 0 || !this.context.theme.visible('tool.hint')) return
    const hint = preview.expanded
      ? card.kind === 'terminal'
        ? shellRetentionHint(hidden)
        : `${hidden} ${CARD_HINT_RETAINED}`
      : preview.preview === 'tail'
        ? shellFoldHint(hidden, this.context.cardOpenHint())
        : undefined
    if (hint === undefined) return
    lines.push(
      this.context.theme.style(
        'tool.hint',
        this.context.theme.cut(`${DETAIL_INDENT}${hint}`, width, ''),
      ),
    )
  }

  private pushCardClickSpans(
    spans: ClickSpan[],
    bounds: {
      readonly id: string
      readonly nestedKey: string | undefined
      readonly nested: boolean
      readonly expanded: boolean
      readonly start: number
      readonly headerEnd: number
      readonly callsEnd: number
      readonly end: number
    },
  ): void {
    const key = this.context.toolKey(bounds.id)
    if (bounds.nestedKey !== undefined && bounds.headerEnd > bounds.start) {
      spans.push({
        key: bounds.nestedKey,
        start: bounds.start,
        end: bounds.headerEnd,
        expanded: bounds.nested,
      })
    }
    const cardStart =
      bounds.nestedKey === undefined
        ? bounds.start
        : bounds.nested
          ? bounds.callsEnd
          : bounds.headerEnd
    if (key !== undefined && bounds.end > cardStart) {
      spans.push({ key, start: cardStart, end: bounds.end, expanded: bounds.expanded })
    }
  }

  private pushSubCalls(
    lines: string[],
    entry: Extract<TranscriptEntry, { kind: 'tool' }>,
    width: number,
    spans: ClickSpan[],
  ): void {
    const card = entry.card
    const subCalls = card.subCalls ?? []
    for (const call of subCalls) {
      this.pushSingleSubCall(lines, entry.id, call, width, spans)
    }
    const hidden = (card.subCallsTotal ?? subCalls.length) - subCalls.length
    if (hidden > 0 && this.context.theme.visible('tool.hint')) {
      lines.push(
        this.context.theme.style(
          'tool.hint',
          this.context.theme.cut(`${SUBCALL_INDENT}… ${hidden} more calls`, width, ''),
        ),
      )
    }
  }

  private pushSingleSubCall(
    lines: string[],
    entryId: string,
    call: ToolSubCall,
    width: number,
    spans: ClickSpan[],
  ): void {
    const start = lines.length
    const open = this.context.subCallOpen(entryId, call.id)
    const titleToken = titleTokenFor(this.context.theme, call, {
      running: 'tool.subcall.running',
      failed: 'tool.failed.title',
    })
    const column = visibleWidth(SUBCALL_INDENT)
    const title = this.context.theme.visible(titleToken)
      ? this.context.theme.rich(call.title, { token: titleToken, column })
      : ''
    const skill =
      call.skill === undefined || call.skill === ''
        ? ''
        : skillNameText(this.context.theme, call.skill, titleToken, column)
    const argument =
      call.argument === undefined || !this.context.theme.visible('tool.subcall.args')
        ? ''
        : this.context.theme.rich(displayText(call.argument, { column }), {
            token: 'tool.subcall.args',
            column,
          })
    const status =
      call.status === undefined || !this.context.theme.visible('tool.terminal.status')
        ? ''
        : this.context.theme.rich(call.status, { token: 'tool.terminal.status', column })
    const label = [title, skill, argument.trim()].filter((part) => part !== '').join(' ')
    const drawn = [label, status]
      .filter((part) => part !== '')
      .join(statSeparatorText(this.context.theme))
    if (drawn === '') return
    if (open) {
      pushStyledWrapped(this.context.theme, lines, drawn, width, SUBCALL_INDENT)
      this.pushSubCallOutput(lines, call, width)
    } else {
      lines.push(this.context.theme.cut(`${SUBCALL_INDENT}${drawn}`, collapsedEdge(width), '…'))
    }
    spans.push({
      key: this.context.subCallKey(entryId, call.id),
      start,
      end: lines.length,
      expanded: open,
    })
  }

  private pushSubCallOutput(lines: string[], call: ToolSubCall, width: number): void {
    for (const section of [call.presented, call.output]) {
      if (section === undefined) continue
      for (const row of section.rows) {
        const drawn = detailRowText(this.context.theme, row, section.kind)
        if (drawn !== '') lines.push(this.context.theme.cut(`${DETAIL_INDENT}${drawn}`, width, ''))
      }
      const hidden = section.totalLines - section.rows.length
      if (hidden > 0 && this.context.theme.visible('tool.hint')) {
        const hint =
          section.kind === 'terminal'
            ? shellRetentionHint(hidden)
            : `${hidden} ${CARD_HINT_RETAINED}`
        lines.push(
          this.context.theme.style(
            'tool.hint',
            this.context.theme.cut(`${DETAIL_INDENT}${hint}`, width, ''),
          ),
        )
      }
    }
  }

  private cardOf(card: ToolCard, live: LiveCallState): ToolCard {
    if (!live.running || card.running === true) return card
    return { ...card, running: true, elapsed: live.elapsed }
  }
}
