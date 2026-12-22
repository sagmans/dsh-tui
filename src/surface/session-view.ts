import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ForkEvent } from '../agent/fork.ts'
import { createSessionHistory } from '../agent/history.ts'
import { createToolPresenter } from '../agent/present.ts'
import { failureNotice } from '../failure-notice.ts'
import { FoldCursor, replayIfCurrent, ViewGeneration } from '../fold-cursor.ts'
import { hintKeys, type Keymap } from '../input/actions.ts'
import { TranscriptModel } from '../transcript.ts'
import { WorkFold, type WorkState } from '../work.ts'

/** What the reader presses to leave a view they did not open. */
export const backHint = (map: Keymap): string =>
  `${hintKeys(map, 'surface.back')} returns to this session`

/**
 * What the transcript owner needs from the surface that composes it.
 *
 * The identity, the cutoff and the scope are read at call time: all three can
 * change between two folds, and a captured copy would fold — or degrade a card
 * through — the session this terminal drove before the reader moved.
 */
export interface SessionViewPorts {
  /** The session the transcript opens on, named by the run that launched this surface. */
  readonly initialSession: SessionId
  /** The session this terminal drives: commands, approvals, and the bell belong to it. */
  readonly drivenSession: () => SessionId
  /** Event index the transcript must not fold past while turns are hidden. */
  readonly stagedCutoff: () => number | undefined
  /** The world a folded card reads its tool through; a stored session has none. */
  readonly agentScope: (id: SessionId) => Agent | undefined
  /** A live session's own events, or undefined when this process does not run it. */
  readonly liveEvents: (id: SessionId) => readonly ForkEvent[] | undefined
  readonly render: () => void
}

/** The transcript on screen, and every read and operation the composing surface takes from it. */
export interface SessionView {
  /** The session the transcript is showing, which can be one of its children. */
  readonly viewed: () => SessionId
  readonly viewingChild: () => boolean
  readonly notice: (message: string) => void
  readonly screenOnlyNotice: (message: string, exportMessage: string) => void
  readonly marker: (text: string) => void
  readonly reportError: (error: unknown) => void
  /** The model the transcript is drawn from, and what an export writes out. */
  readonly model: TranscriptModel
  /** What the transcript folded: todos, the goal, and plan mode. */
  readonly workState: () => WorkState
  /** Every event of a session, from memory when this process runs it. */
  readonly sessionEvents: (id: SessionId) => Promise<readonly ForkEvent[]>
  /** The scope a folded card reads through. */
  readonly setPresentScope: (scope: Agent | undefined) => void
  /**
   * Drop that scope. Also the teardown disposer the composition root pushes.
   *
   * The presenter closure outlives the composition's own teardown, so it must
   * not keep an agent alive after its world unwinds.
   */
  readonly clearPresentScope: () => void
  /** Return a generation predicate so a guarded stored-log fold cannot overwrite a newer view. */
  readonly reset: () => () => boolean
  /** Show a session without folding it; the caller owns the fold that follows. */
  readonly setViewed: (id: SessionId) => void
  /** Fold one session's history, or the driven one's through a staged cutoff. */
  readonly fold: (id: SessionId, through?: number, current?: () => boolean) => Promise<number>
  /** Fold a stored log as a replay, which reports its own failure in a notice. */
  readonly replay: (id: SessionId) => Promise<void>
  /** Show another session in the transcript without leaving the one this terminal drives. */
  readonly show: (id: SessionId) => Promise<void>
  /** Come back to the transcript of the session this terminal drives. */
  readonly showDriven: () => Promise<void>
  /** The viewed half of one durable event: the fold and the repaint it earns. */
  readonly observe: (id: SessionId, event: ForkEvent) => void
  /**
   * Register the two listeners that follow the viewed agent's own stream.
   *
   * They are returned rather than pushed here so the composition root keeps one
   * ordered list of teardowns, which is unwound in reverse registration order.
   */
  readonly agentListeners: () => readonly (() => void)[]
}

interface SessionViewState {
  presentScope: Agent | undefined
  readonly model: TranscriptModel
  readonly work: WorkFold
  viewedSession: SessionId
  readonly viewGeneration: ViewGeneration
  readonly foldCursor: FoldCursor
}

function applyViewEvent(
  state: SessionViewState,
  event: { readonly type: string; readonly data?: unknown },
  past: boolean,
): void {
  if (past) state.model.applyPast(event)
  else state.model.apply(event)
  state.work.apply(event)
}

function applyDurableViewEvent(
  state: SessionViewState,
  ports: SessionViewPorts,
  session: SessionId,
  event: ForkEvent,
  past: boolean,
): void {
  const cut = ports.stagedCutoff()
  if (
    cut !== undefined &&
    session === ports.drivenSession() &&
    typeof event.seq === 'number' &&
    event.seq >= cut
  )
    return
  if (state.foldCursor.accept(session, event)) applyViewEvent(state, event, past)
}

function resetViewState(state: SessionViewState): () => boolean {
  const current = state.viewGeneration.begin()
  state.model.reset()
  state.work.reset()
  return current
}

async function foldViewHistory(
  ctx: Context,
  state: SessionViewState,
  ports: SessionViewPorts,
  id: SessionId,
  through?: number,
  current: () => boolean = () => true,
): Promise<number> {
  state.presentScope = ports.agentScope(id)
  state.foldCursor.reset()
  const inMemory = ports.liveEvents(id)
  if (inMemory !== undefined) {
    const events = through === undefined ? inMemory : inMemory.slice(0, through)
    for (const event of events) applyDurableViewEvent(state, ports, id, event, true)
    return events.length
  }
  const history = createSessionHistory(ctx)
  if (history === undefined) return 0
  return replayIfCurrent(
    () => history.read(id),
    current,
    (event) => applyDurableViewEvent(state, ports, id, event, true),
  )
}

async function showViewSession(
  ctx: Context,
  state: SessionViewState,
  ports: SessionViewPorts,
  id: SessionId,
): Promise<void> {
  const previous = state.viewedSession
  const current = resetViewState(state)
  state.viewedSession = id
  try {
    await foldViewHistory(ctx, state, ports, id, undefined, current)
  } catch (error) {
    if (!current()) return
    state.model.notice(failureNotice('could not read that session', error))
  }
  if (!current()) return
  const driven = ports.drivenSession()
  const returned = id === driven && previous !== driven
  state.model.marker(returned ? 'back to the session this terminal drives' : `viewing ${id}`)
  ports.render()
}

/**
 * The transcript on screen: what is drawn, and never which agent is driven.
 */
export function createSessionView(ctx: Context, ports: SessionViewPorts): SessionView {
  let state!: SessionViewState
  state = {
    presentScope: undefined,
    model: new TranscriptModel(createToolPresenter(ctx, () => state.presentScope)),
    work: new WorkFold(),
    viewedSession: ports.initialSession,
    viewGeneration: new ViewGeneration(),
    foldCursor: new FoldCursor(),
  }
  const fold = (
    id: SessionId,
    through?: number,
    current: () => boolean = () => true,
  ): Promise<number> => foldViewHistory(ctx, state, ports, id, through, current)
  const show = (id: SessionId): Promise<void> => showViewSession(ctx, state, ports, id)
  return {
    viewed: () => state.viewedSession,
    viewingChild: () => state.viewedSession !== ports.drivenSession(),
    notice: (message) => state.model.notice(message),
    screenOnlyNotice: (message, exportMessage) =>
      state.model.screenOnlyNotice(message, exportMessage),
    marker: (text) => state.model.marker(text),
    reportError: (error) => state.model.reportError(error),
    model: state.model,
    workState: () => state.work.state(),
    sessionEvents: async (id) => {
      const inMemory = ports.liveEvents(id)
      if (inMemory !== undefined) return inMemory
      const history = createSessionHistory(ctx)
      return history === undefined ? [] : history.read(id)
    },
    setPresentScope: (scope) => {
      state.presentScope = scope
    },
    clearPresentScope: () => {
      state.presentScope = undefined
    },
    reset: () => resetViewState(state),
    setViewed: (id) => {
      state.viewedSession = id
    },
    fold,
    replay: async (id) => {
      try {
        const folded = await fold(id)
        if (folded > 0) state.model.notice(`replayed ${folded} events from the stored log`)
      } catch (error) {
        state.model.notice(failureNotice('could not replay this session', error))
      }
    },
    show,
    showDriven: () => show(ports.drivenSession()),
    observe: (id, event) => {
      if (id !== state.viewedSession) return
      state.presentScope = ports.agentScope(id)
      applyDurableViewEvent(state, ports, id, event, false)
      ports.render()
    },
    agentListeners: () => [
      ctx.on('agent/error', (payload) => {
        if (payload.agent.id !== state.viewedSession) return
        state.model.reportError(payload.error)
        ports.render()
      }),
      ctx.on('agent/assistant-stream', (payload) => {
        if (payload.agent.id !== state.viewedSession) return
        if (payload.frame.type !== 'chunk') return
        state.model.applyStreamChunk(payload.frame.chunk)
        ports.render()
      }),
    ],
  }
}
