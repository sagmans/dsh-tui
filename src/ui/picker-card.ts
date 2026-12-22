import {
  type Component,
  type SizeValue,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import type { TuiTheme } from '../theme.ts'
import type { TuiToken } from '../theme-tokens.ts'
import { canFrame, FRAME_COLUMNS, frameLines } from './frame.ts'
import type { PickerCard } from './picker.ts'

/** Inset list content beneath the heading; a deeper gutter distinguishes notes and filters from cursor-bearing choices. */
const ROW_INDENT = '   '
const TEXT_INDENT = '    '
/** The mark a cursor falls back to when the reader has not set one, so no literal lives in a template. */
const CURSOR_MARK = '❯'
/** An unselected row has no cursor, and a blank column is not a value to configure. */
const NO_CURSOR = ' '

/** Align continuation lines beneath the prefixed text so wrapped notes and exit instructions remain readable. */
function pushWrapped(
  lines: string[],
  text: string,
  width: number,
  prefix: string,
  token: TuiToken,
  theme: TuiTheme,
): void {
  const lead = visibleWidth(prefix)
  const indent = ' '.repeat(lead)
  const wrapped = wrapTextWithAnsi(
    theme.rich(text, { token, column: lead }),
    Math.max(1, width - lead),
  )
  wrapped.forEach((line, index) => {
    lines.push(theme.cut(`${index === 0 ? prefix : indent}${line}`, width, ''))
  })
}

/** Push the optional heading, explanatory note, and active filter header lines. */
function pushPickerHeader(
  lines: string[],
  picker: PickerCard,
  width: number,
  theme: TuiTheme,
): void {
  if (theme.visible('picker.title')) {
    const glyph = theme.glyph('picker.glyph')
    const lead = glyph === '' ? '' : `${glyph} `
    lines.push(
      theme.cut(
        theme.rich(`${lead}${picker.title}`, { token: 'picker.title', column: visibleWidth(lead) }),
        width,
        '',
      ),
    )
  }
  if (picker.note !== undefined && theme.visible('picker.note')) {
    pushWrapped(lines, picker.note, width, TEXT_INDENT, 'picker.note', theme)
  }
  if (picker.filter !== '' && theme.visible('picker.filter')) {
    lines.push(
      theme.cut(
        theme.rich(`${TEXT_INDENT}filter: ${picker.filter}`, {
          token: 'picker.filter',
          column: visibleWidth(TEXT_INDENT),
        }),
        width,
        '',
      ),
    )
  }
}

/** Push windowed picker rows along with scroll overflow indicators and exit hints. */
function pushPickerRows(lines: string[], picker: PickerCard, width: number, theme: TuiTheme): void {
  if (picker.above > 0 && theme.visible('picker.scrollNewer')) {
    lines.push(
      theme.style(
        'picker.scrollNewer',
        theme.cut(`${ROW_INDENT}… ${picker.above} newer`, width, ''),
      ),
    )
  }
  // Each item spends at most one visual row, matching the logical-item window in Picker.card.
  // Honor the reader's hidden-token choice even for the current row instead of drawing a fallback selection marker.
  for (const row of picker.rows) {
    const token = row.current ? 'picker.rowCurrent' : 'picker.row'
    if (!theme.visible(token)) continue
    const cursor = row.current ? theme.glyph('picker.cursor') || CURSOR_MARK : NO_CURSOR
    const text =
      row.description === undefined
        ? `${cursor} ${row.label}`
        : `${cursor} ${row.label} — ${row.description}`
    lines.push(
      theme.cut(
        theme.rich(`${ROW_INDENT}${text}`, { token, column: visibleWidth(ROW_INDENT) }),
        width,
        '',
      ),
    )
  }
  if (picker.below > 0 && theme.visible('picker.scrollOlder')) {
    lines.push(
      theme.style(
        'picker.scrollOlder',
        theme.cut(`${ROW_INDENT}… ${picker.below} older`, width, ''),
      ),
    )
  }
  if (theme.visible('picker.hint')) {
    // Wrap exit guidance to avoid truncating away the keys on narrow cards;
    // wrapping cannot preserve it when the overlay clips excess height.
    pushWrapped(lines, picker.hint, width, ROW_INDENT, 'picker.hint', theme)
  }
}

/**
 * The rows a list draws, wherever it is drawn.
 *
 * One renderer for the card, so the list at the end of the transcript and the
 * box over it cannot drift apart: a field added to a card reaches both at once.
 * The width is the room the rows themselves have, which is what a frame around
 * them narrows before it is asked for.
 */
export function pickerCardLines(picker: PickerCard, width: number, theme: TuiTheme): string[] {
  const lines: string[] = []
  pushPickerHeader(lines, picker, width, theme)
  pushPickerRows(lines, picker, width, theme)
  return lines
}

/**
 * Share of the terminal a popup may take.
 *
 * The box is an overlay on work the reader is in the middle of, so it never
 * claims the screen: the rows behind it stay the context for what is being
 * chosen, and the editor stays where the reader left it.
 */
const HEIGHT_PERCENT = 80
/** Leave edge space in the requested width; the overlay also applies its own margin clamp. */
const MARGIN = 1
/** Prefer room for action labels and keys; the overlay may clamp this request on narrower terminals. */
const MIN_WIDTH = 40
/** Past this the rows are mostly empty, and a list reads better narrow than stretched. */
const MAX_WIDTH = 100
/** Rows the box spends before the list itself: two rules, the heading, the filter line, and the hint. */
const CHROME_ROWS = 5
/** Rows the two scroll counts may take when the list is longer than the window. */
const MARKER_ROWS = 2
/** A list that can show a row and still say the map continues. */
const MIN_ROWS = 3

/** The same share as the library resolves a percentage SizeValue, so the option and the row budget cannot disagree. */
export const POPUP_MAX_HEIGHT: SizeValue = `${HEIGHT_PERCENT}%`

/** Request a readable width without stretching long rows; the overlay, not this minimum, enforces available columns and margins. */
export function popupWidth(columns: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, columns - MARGIN * 2))
}

/** The rows the box may occupy, resolved the way the library resolves a percentage. */
function popupHeight(rows: number): number {
  return Math.floor((rows * HEIGHT_PERCENT) / 100)
}

/** How many list rows fit in that height, with the frame's own rows and the scroll counts reserved. */
function popupRowBudget(rows: number): number {
  return Math.max(MIN_ROWS, popupHeight(rows) - CHROME_ROWS - MARKER_ROWS)
}

/**
 * A list drawn as a box over the surface rather than at the end of it.
 *
 * The box is only a frame: the rows, the filter, and the counts are the card's,
 * which the list builds to the requested row budget. Shrink the list window to
 * leave room for the frame and exit hint when possible. At the minimum budget,
 * the card can still overflow, and the overlay's height clamp can cut off the hint.
 */
export class PickerPopup implements Component {
  constructor(
    private readonly card: (rows: number) => PickerCard | undefined,
    /** The terminal the box is drawn on, read per paint so a resize lands on the next frame. */
    private readonly rows: () => number,
    private readonly theme: TuiTheme,
  ) {}

  invalidate(): void {
    // Nothing is cached: the card is read fresh on every frame.
  }

  /** The card closed into a frame, or nothing when the list is already gone. */
  private box(picker: PickerCard | undefined, width: number): string[] {
    if (picker === undefined) return []
    const framed = canFrame(width, this.theme.visible('picker.border'))
    const inside = framed ? width - FRAME_COLUMNS : width
    return frameLines(pickerCardLines(picker, inside, this.theme), width, {
      text: (line) => line,
      border: (rule) => this.theme.style('picker.border', rule),
      framed,
    })
  }

  render(width: number): string[] {
    if (width <= 0) return []
    const rows = this.rows()
    const room = popupHeight(rows)
    let budget = popupRowBudget(rows)
    for (;;) {
      const lines = this.box(this.card(budget), width)
      // Notes and wrapped hints can exceed the reserved chrome, so reduce list rows
      // before the overlay clips the card. MIN_ROWS bounds this reduction, not the
      // rendered height; overflow at that floor remains subject to the overlay clamp.
      if (lines.length <= room || budget <= MIN_ROWS) return lines
      budget = Math.max(MIN_ROWS, budget - (lines.length - room))
    }
  }
}
