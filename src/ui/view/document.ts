import { SECOND_MS } from '../../transcript/tool-calls.ts'
import type { TranscriptEntry, TranscriptModel } from '../../transcript.ts'
import type { FrameRow } from '../frame.ts'
import { placeGap } from '../gap.ts'
import { RowCache } from '../rows.ts'
import type { ClickSpan } from '../view.ts'

/** Entry renderers keep presentation policy; this owner retains rows and their matching hit/copy accounts. */
export interface DocumentContext {
  readonly model: TranscriptModel
  readonly entryTag: (entry: TranscriptEntry, base: string) => string
  readonly clocked: (entry: TranscriptEntry) => boolean
  readonly renderEntry: (
    entry: TranscriptEntry,
    lines: string[],
    width: number,
    live: boolean,
    spans: ClickSpan[],
    copy: FrameRow[],
  ) => void
}

interface DocumentFrame {
  readonly tag: string
  readonly revision: number
  readonly presentation: number
  readonly tick: number | undefined
  readonly lines: readonly string[]
}

/** Draft-only frames must not traverse history or format unchanged stream snapshots. */
export class TranscriptDocument {
  private readonly rows = new RowCache<TranscriptEntry>()
  // Match RowCache's weak entry lifetime so metadata does not retain entries after the model drops them.
  private readonly entrySpans = new WeakMap<TranscriptEntry, readonly ClickSpan[]>()
  private readonly entryCopy = new WeakMap<TranscriptEntry, readonly FrameRow[]>()
  private frame: DocumentFrame | undefined
  private clickSpans: readonly ClickSpan[] = []
  private copied: readonly FrameRow[] = []

  constructor(private readonly context: DocumentContext) {}

  /** Clicks belong to the frame actually drawn, including cached entries and seam offsets. */
  get spans(): readonly ClickSpan[] {
    return this.clickSpans
  }

  /** Explicit restyling must rebuild both settled entries and the assembled document. */
  invalidate(): void {
    this.rows.clear()
    this.frame = undefined
  }

  /**
   * Reuse unchanged frames without scanning history. The caller must include width and other
   * non-model layout inputs in tag because rows and their hit/copy metadata depend on them.
   */
  render(width: number, tag: string, presentation: number): readonly string[] {
    const revision = this.context.model.revision
    const tick = Math.floor(this.context.model.now() / SECOND_MS)
    const frame = this.frame
    if (
      frame !== undefined &&
      frame.tag === tag &&
      frame.revision === revision &&
      frame.presentation === presentation &&
      (frame.tick === undefined || frame.tick === tick)
    )
      return frame.lines

    const lines: string[] = []
    const spans: ClickSpan[] = []
    const copied: FrameRow[] = []
    const settled = this.context.model.settledCount()
    let clocked = false
    for (const [index, entry] of this.context.model.entries().entries()) {
      clocked ||= this.context.clocked(entry)
      this.appendEntryFrame({
        entry,
        width,
        tag,
        live: index >= settled,
        lines,
        spans,
        copied,
      })
    }
    this.clickSpans = spans
    this.copied = copied
    // Component's mutable return type must not let a borrower corrupt cached rows and their hit/copy accounts.
    Object.freeze(lines)
    this.frame = { tag, revision, presentation, tick: clocked ? tick : undefined, lines }
    return lines
  }

  private appendEntryFrame(options: {
    readonly entry: TranscriptEntry
    readonly width: number
    readonly tag: string
    readonly live: boolean
    readonly lines: string[]
    readonly spans: ClickSpan[]
    readonly copied: FrameRow[]
  }): void {
    const { entry, width, tag, live, lines, spans, copied } = options
    const start = lines.length
    const entryTag = this.context.entryTag(entry, tag)
    const local: ClickSpan[] = []
    const copy: FrameRow[] = []
    const rows: string[] = []
    if (live) {
      // Only the current live frame survives; obsolete streaming prefixes never enter the settled cache.
      this.context.renderEntry(entry, rows, width, true, local, copy)
    } else {
      const cached = this.rows.lookup(entry, entryTag)
      const saved = this.entrySpans.get(entry)
      const savedCopy = this.entryCopy.get(entry)
      if (cached !== undefined && saved !== undefined && savedCopy !== undefined) {
        rows.push(...cached)
        local.push(...saved)
        copy.push(...savedCopy)
      } else {
        this.context.renderEntry(entry, rows, width, false, local, copy)
        this.rows.store(entry, entryTag, rows)
        this.entrySpans.set(entry, local)
        this.entryCopy.set(entry, copy)
      }
    }
    for (const row of copy) copied.push(row)
    // Seam air changes row offsets, so hit spans follow placement rather than cached local coordinates.
    const base = start - placeGap(lines, rows)
    for (const span of local)
      spans.push({ ...span, start: span.start + base, end: span.end + base })
  }

  /** Frame metadata must remain paired with the retained rows, including live message copies. */
  copyRows(): readonly FrameRow[] {
    return this.copied
  }
}
