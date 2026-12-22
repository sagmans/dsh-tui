import {
  carriedFields,
  mergeCards,
  SUBCALL_MAX,
  subCallRow,
  subCallRows,
} from '../cards/composition.ts'
import { cardFromLines, type ToolCard, type ToolPresenter } from '../cards.ts'
import type { TranscriptEntry } from '../transcript.ts'
import { contentLinesOf } from './message-content.ts'

/** Convert clock milliseconds so tool cards report elapsed time in whole seconds. */
export const SECOND_MS = 1000

interface PendingCall {
  readonly name: string
  readonly argumentsJson: string
  readonly index: number
  /**
   * When the call was requested, which is the only clock a running card has.
   *
   * The log carries no execution-start event for a tool, so the request is the
   * earliest moment the surface can call the call in flight — and the elapsed
   * time it shows a reader has to be measured from there.
   */
  readonly startedAt: number
  /** Sub-calls this call dispatched, so its settle can drop their bookkeeping. */
  readonly subs: string[]
}

/**
 * What is known about one call the fold has seen requested and not answered.
 *
 * A settled call reads as nothing rather than as a zero elapsed time: "started
 * now" and "waiting an unknown time" are different things to say, and only the
 * fold can tell which one is true.
 */
export interface LiveCallState {
  readonly running: boolean
  readonly elapsed: number
}

/**
 * The rows one folded tool event asks the transcript to commit.
 *
 * The fold never writes to the transcript: it holds the call-to-row bookkeeping
 * that only tool events need, and hands back the rows it drew so the transcript
 * stays the single owner of reading order and of what a row's index means.
 */
export interface ToolCallOutcome {
  /** Rows to append, in the order the fold drew them. */
  readonly appends: readonly TranscriptEntry[]
  /** Rows to restate in place, at the index the fold recorded when it drew them. */
  readonly replacements: readonly { readonly index: number; readonly entry: TranscriptEntry }[]
}

/** An event that changes no row. */
const NOTHING: ToolCallOutcome = { appends: [], replacements: [] }

/** Bookkeeping state shared by pure event-folding helpers inside one ToolCallFold instance. */
interface FoldContext {
  readonly presenter: ToolPresenter
  readonly clock: () => number
  readonly cardAt: (index: number) => ToolCard | undefined
  readonly pending: Map<string, PendingCall>
  readonly pendingSub: Map<string, { readonly rootIndex: number; readonly childIndex: number }>
}

function secondsSince(startedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - startedAt) / SECOND_MS))
}

/** Build the fallback or presented row for a newly requested root tool call. */
function foldRootCall(
  ctx: FoldContext,
  data: Record<string, unknown>,
  landingIndex: number,
  at: number,
): ToolCallOutcome {
  const name = typeof data.name === 'string' ? data.name : 'tool'
  const argumentsJson = typeof data.arguments === 'string' ? data.arguments : ''
  const callId = typeof data.callId === 'string' ? data.callId : ''
  const card = ctx.presenter.call(name, argumentsJson)
  const entry: TranscriptEntry = {
    kind: 'tool',
    // The id is what keeps a reader's click on this message after the
    // result replaces the card: the entry object does not survive, the id does.
    id: callId,
    // Without a presenter the row still has to say what ran and with what.
    card:
      card ??
      cardFromLines(
        'generic',
        name,
        name,
        argumentsJson === '' ? [] : argumentsJson.split('\n'),
        false,
      ),
  }
  if (callId !== '') {
    ctx.pending.set(callId, {
      name,
      argumentsJson,
      index: landingIndex,
      startedAt: at,
      subs: [],
    })
  }
  return { appends: [entry], replacements: [] }
}

function subCallResultCard(
  presenter: ToolPresenter,
  name: string,
  argumentsJson: string,
  data: Record<string, unknown>,
  view: ToolCard | undefined,
): ToolCard {
  const failed = data.isError === true
  return (
    presenter.result(name, {
      argumentsJson,
      content: data.content,
      isError: failed,
      meta: data.meta,
    }) ??
    cardFromLines(
      view?.kind ?? 'generic',
      name,
      view?.title ?? name,
      contentLinesOf(data.content),
      failed,
    )
  )
}

function settleKnownSubCall(input: {
  readonly rootCallId: string
  readonly subCallId: string
  readonly rootIndex: number
  readonly childIndex: number
  readonly card: ToolCard
  readonly name: string
  readonly argumentsJson: string
  readonly settled: boolean
  readonly isError: boolean
  readonly view: ToolCard | undefined
  readonly result: ToolCard | undefined
  readonly output: ReturnType<typeof subCallRows> | undefined
  readonly failed: boolean
}): ToolCallOutcome {
  if (!input.settled || input.childIndex < 0) return NOTHING
  const drawn = (input.card.subCalls ?? [])[input.childIndex]
  if (!input.isError && input.output === undefined && drawn?.running !== true) return NOTHING
  // A settle that reports nothing to open leaves the row's own outcome in
  // place; only a failure takes it back, because the rows it drew as applied
  // never happened.
  const settledOutput = input.isError ? input.output : (input.output ?? drawn?.output)
  const subCalls = (input.card.subCalls ?? []).map((call, at) =>
    at === input.childIndex
      ? subCallRow(
          input.subCallId,
          input.name,
          input.argumentsJson,
          {
            view: input.view,
            output: settledOutput,
            status: input.result?.status,
            running: false,
            failed: input.failed,
          },
          call,
        )
      : call,
  )
  return {
    appends: [],
    replacements: [
      {
        index: input.rootIndex,
        entry: { kind: 'tool', id: input.rootCallId, card: { ...input.card, subCalls } },
      },
    ],
  }
}

function appendNewSubCall(input: {
  readonly ctx: FoldContext
  readonly rootCallId: string
  readonly subCallId: string
  readonly root: PendingCall
  readonly card: ToolCard
  readonly name: string
  readonly argumentsJson: string
  readonly view: ToolCard | undefined
  readonly result: ToolCard | undefined
  readonly output: ReturnType<typeof subCallRows> | undefined
  readonly settled: boolean
  readonly failed: boolean
}): ToolCallOutcome {
  // A dispatch log arrives only once the call has settled, so a row that no
  // settle has restated yet is the one still running.
  const call = subCallRow(input.subCallId, input.name, input.argumentsJson, {
    view: input.view,
    output: input.output,
    status: input.result?.status,
    running: !input.settled,
    failed: input.failed,
  })
  const kept = input.card.subCalls ?? []
  const total = (input.card.subCallsTotal ?? 0) + 1
  if (kept.length >= SUBCALL_MAX) {
    // Retention keeps the head, where the calls that shaped the program are;
    // the count still reports everything it dispatched. The id is remembered
    // so a settle is not counted twice, and listed on the root so the root's
    // own cleanup forgets it — an overflow row has no row to clean up after.
    input.ctx.pendingSub.set(input.subCallId, { rootIndex: input.root.index, childIndex: -1 })
    input.root.subs.push(input.subCallId)
    return {
      appends: [],
      replacements: [
        {
          index: input.root.index,
          entry: {
            kind: 'tool',
            id: input.rootCallId,
            card: { ...input.card, subCallsTotal: total },
          },
        },
      ],
    }
  }
  input.root.subs.push(input.subCallId)
  input.ctx.pendingSub.set(input.subCallId, {
    rootIndex: input.root.index,
    childIndex: kept.length,
  })
  return {
    appends: [],
    replacements: [
      {
        index: input.root.index,
        entry: {
          kind: 'tool',
          id: input.rootCallId,
          card: { ...input.card, subCalls: [...kept, call], subCallsTotal: total },
        },
      },
    ],
  }
}

/** Fold one nested PTC call onto the card of the run_code call that dispatched it. */
function foldSubCall(
  ctx: FoldContext,
  data: Record<string, unknown>,
  settled: boolean,
): ToolCallOutcome {
  const rootCallId = typeof data.rootCallId === 'string' ? data.rootCallId : ''
  const subCallId = typeof data.subCallId === 'string' ? data.subCallId : ''
  const root = rootCallId === '' ? undefined : ctx.pending.get(rootCallId)
  if (root === undefined || subCallId === '') return NOTHING
  const card = ctx.cardAt(root.index)
  if (card === undefined) return NOTHING
  const name = typeof data.name === 'string' ? data.name : 'tool'
  const argumentsJson = argumentsJsonOf(data.arguments)
  // The call's own view is asked for once: it names the row and it is what the
  // row shows of the call itself, so two asks could disagree about one call.
  const view = ctx.presenter.call(name, argumentsJson)
  const isError = data.isError === true
  const result = settled
    ? subCallResultCard(ctx.presenter, name, argumentsJson, data, view)
    : undefined
  const output = result === undefined ? undefined : subCallRows(result)
  // A call that answered has told the surface how it went, and that is what the
  // row reports from then on — a program's calls are read by their outcomes.
  const failed = settled && (isError || result?.failed === true)
  const known = ctx.pendingSub.get(subCallId)
  if (known !== undefined) {
    return settleKnownSubCall({
      rootCallId,
      subCallId,
      rootIndex: root.index,
      childIndex: known.childIndex,
      card,
      name,
      argumentsJson,
      settled,
      isError,
      view,
      result,
      output,
      failed,
    })
  }
  return appendNewSubCall({
    ctx,
    rootCallId,
    subCallId,
    root,
    card,
    name,
    argumentsJson,
    view,
    result,
    output,
    settled,
    failed,
  })
}

function buildFallbackSettledCard(
  call: ToolCard | undefined,
  name: string,
  content: unknown,
  isError: boolean,
): ToolCard {
  const reported = contentLinesOf(content)
  const base = call ?? cardFromLines('generic', name, name, [], false)
  if (reported.length === 0) return { ...base, failed: isError }
  return {
    ...cardFromLines(base.kind, base.tool, base.title, reported, isError),
    ...carriedFields(base),
  }
}

/** Settle a root tool call result against its pending request row, or append orphan results cleanly. */
function foldToolResult(
  ctx: FoldContext,
  data: Record<string, unknown>,
  at: number,
): ToolCallOutcome {
  const message = asRecord(data.message)
  const callId = toolCallIdOf(message)
  const pending = callId === '' ? undefined : ctx.pending.get(callId)
  if (callId !== '') ctx.pending.delete(callId)
  const ranFor = pending === undefined ? undefined : secondsSince(pending.startedAt, at)
  const finished = (card: ToolCard): ToolCard =>
    ranFor === undefined ? card : { ...card, elapsed: ranFor }
  // The root is done dispatching, so its bookkeeping goes with it; the rows it already drew stay on the card.
  if (pending !== undefined) for (const sub of pending.subs) ctx.pendingSub.delete(sub)
  const name = pending?.name ?? 'tool'
  const isError = message?.isError === true
  const result = ctx.presenter.result(name, {
    argumentsJson: pending?.argumentsJson ?? '',
    content: message?.content,
    isError,
    meta: data.meta,
  })
  if (pending === undefined) {
    // No matching call in this fold: a resumed transcript may start mid-call.
    return {
      appends: [
        {
          kind: 'tool',
          id: callId,
          card:
            result ??
            cardFromLines('generic', name, name, contentLinesOf(message?.content), isError),
        },
      ],
      replacements: [],
    }
  }
  const call = ctx.cardAt(pending.index)
  const settledCard =
    result === undefined
      ? buildFallbackSettledCard(call, name, message?.content, isError)
      : mergeCards(call, { ...result, failed: result.failed || isError })
  return {
    appends: [],
    replacements: [
      { index: pending.index, entry: { kind: 'tool', id: callId, card: finished(settledCard) } },
    ],
  }
}

/**
 * The tool rows a session's events fold into.
 *
 * A tool call is the one transcript row that is drawn before it is finished: the
 * request lands a card, a nested dispatch restates it, and the result replaces
 * it, so the fold has to remember where each call's row went. That bookkeeping —
 * and the request-to-result clock it times a running row with — is the whole of
 * this module; the ordering and the rows themselves belong to the transcript.
 */
export class ToolCallFold {
  private readonly ctx: FoldContext

  constructor(
    presenter: ToolPresenter,
    clock: () => number,
    /** Reads back the card a settled row holds, so a dispatch or a result restates the row it drew. */
    cardAt: (index: number) => ToolCard | undefined,
  ) {
    this.ctx = {
      presenter,
      clock,
      cardAt,
      pending: new Map(),
      pendingSub: new Map(),
    }
  }

  /** Fold one tool event, which is the only family of events that owns cross-event state. */
  apply(
    type: string,
    data: Record<string, unknown>,
    landingIndex: number,
    at = this.ctx.clock(),
  ): ToolCallOutcome {
    switch (type) {
      case 'tool/call':
        return foldRootCall(this.ctx, data, landingIndex, at)
      case 'tool/ptc-dispatch-start':
        return foldSubCall(this.ctx, data, false)
      case 'tool/ptc-dispatch':
        return foldSubCall(this.ctx, data, true)
      case 'tool/result':
        return foldToolResult(this.ctx, data, at)
      default:
        return NOTHING
    }
  }

  /** Pending calls require time-only repaints even when their parent is idle. */
  hasLiveCalls(): boolean {
    return this.ctx.pending.size > 0
  }

  /**
   * How long one call has been in flight, or that it is not.
   *
   * The fold owns the request timestamp and pending-call lifecycle, so renderers
   * need not maintain a second timing state. Each read samples the clock anew;
   * reads within one frame can cross a whole-second boundary.
   */
  liveCall(callId: string): LiveCallState {
    const call = callId === '' ? undefined : this.ctx.pending.get(callId)
    if (call === undefined) return { running: false, elapsed: 0 }
    return { running: true, elapsed: secondsSince(call.startedAt, this.ctx.clock()) }
  }

  /**
   * Drop the in-flight bookkeeping.
   *
   * The sub-call records name rows of the transcript being dropped, so they go
   * with the transcript: an index kept across the reset would refuse a replayed
   * call the row it is entitled to.
   */
  reset(): void {
    this.ctx.pending.clear()
    this.ctx.pendingSub.clear()
  }
}

/**
 * The call a tool result answers.
 *
 * The supported harness line names it on the tool message itself, beside the
 * content that is the tool's own output. A log written by the 0.1.x line nests
 * the id one level down, inside the single block that carries that output, and a
 * resumed transcript still arrives that way: reading only the nested field drew
 * every 0.2.0 answer as an orphan row and left the call it answered running.
 */
function toolCallIdOf(message: Record<string, unknown> | undefined): string {
  if (typeof message?.toolCallId === 'string') return message.toolCallId
  const firstBlock = Array.isArray(message?.content) ? asRecord(message.content[0]) : undefined
  return typeof firstBlock?.toolCallId === 'string' ? firstBlock.toolCallId : ''
}

/**
 * Missing or unserializable arguments must not discard an otherwise identifiable nested call.
 * Empty text lets the fold retain the call when its arguments cannot be represented.
 */
function argumentsJsonOf(value: unknown): string {
  if (value === undefined) return ''
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

/** Non-object result envelopes must not interrupt result folding; object fields still need their own checks. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined
}
