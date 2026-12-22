import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ForkEvent } from '../agent/fork.ts'
import { type ForkInheritance, startAgent, type TuiAgent } from '../agent/host.ts'
import type { HerdrReporter } from '../herdr/reporter.ts'
import { driverReportFor, sessionStartReason } from '../herdr/state.ts'
import type { MoshiReporter } from '../moshi.ts'
import {
  PROFILE_MILESTONE,
  PROFILE_PHASE,
  profileAsync,
  TUI_PROFILING_SERVICE,
} from '../profiling.ts'
import { pendingPrompts } from '../queue.ts'
import { BELL, shouldRingBell } from '../terminal/bell.ts'
import { windowTitle } from '../terminal/title.ts'
import { listenForSurfaceEvent } from './events.ts'
import {
  runForkSessionCommand,
  runNewSessionCommand,
  runReloadSessionCommand,
  runRenameSessionCommand,
  type SessionCommandDeps,
  type SessionLifecycleState,
} from './session-commands.ts'

/**
 * The agent this terminal drives: its identity, its activity, and every
 * transition that replaces it. One owner, because a replacement is one thing:
 * the handle, the turn it ran, the scope its cards read through, the transcript
 * folded from it, and its roster all move together.
 */

/** Keep elapsed-time facts fresh at their displayed whole-second precision. */
const STATUS_TICK_MS = 1000

/** The session this process runs, as much of it as a driven read needs. */
interface LiveSession {
  /** The events this process holds unflushed, which storage alone does not. */
  readonly snapshotEvents?: () => readonly ForkEvent[]
}

/**
 * What the session's lifecycle owner needs from the surface that composes it.
 *
 * Every read is taken at call time: the session, the scrollback and the queue
 * all move while a transition settles, and a captured copy would name the
 * session this terminal drove before the reader moved.
 */
export interface SessionLifecyclePorts {
  /** The session this run was launched for; another is reached only by switching. */
  readonly initialSession: SessionId
  /** The route this run was launched with: the model, and the provider it names. */
  readonly model: string | undefined
  readonly provider: string | undefined
  /** Whether this run rings for a turn that ran long enough. */
  readonly bell: boolean
  /** The mode a session takes, settled before the transcript is touched. */
  readonly presetFor: (
    id: SessionId,
    resume: boolean,
    fork: ForkInheritance | undefined,
  ) => Promise<string | undefined>
  /** Install the session's own route; the world the preset mounts reads it back. */
  readonly installModelChoice: (agentCtx: Context) => void
  /** Mount the mode a new session runs into the agent's own scope. */
  readonly mountPreset: (agentCtx: Context, preset: string) => Promise<void>
  /** The live session this process runs, which is the only source holding the queue. */
  readonly liveSession: (id: SessionId) => LiveSession | undefined
  /** Re-arm the bar's completion against the world the new agent mounted. */
  readonly installCompletion: () => void
  /** Every event of a session, which a fork cut is derived from. */
  readonly sessionEvents: (id: SessionId) => Promise<readonly ForkEvent[]>
  /** Show a session without folding it; the open owns the fold that follows. */
  readonly setViewed: (id: SessionId) => void
  /** The scope a folded card reads its tool through. */
  readonly setPresentScope: (scope: Agent | undefined) => void
  /** Drop that scope; the outgoing agent is torn down after it. */
  readonly clearPresentScope: () => void
  readonly resetTranscript: () => void
  readonly replay: (id: SessionId) => Promise<void>
  readonly fold: (id: SessionId) => Promise<number>
  readonly notice: (message: string) => void
  readonly render: () => void
  /** Viewed tool calls and background work keep time even without a driven turn. */
  readonly liveDurations: () => boolean
  /** The prompt memory's per-session reset, taken when a session is really opened. */
  readonly promptMemorySessionOpened: () => void
  /** The staged owner's fresh cursor for the session just opened. */
  readonly stagedSessionOpened: (id: SessionId) => void
  /** The turn/end an undo may be parked waiting for. */
  readonly turnSettled: () => void
  /** The parent's catalog names the child; lifecycle events carry only its id. */
  readonly acceptCatalog: (info: unknown) => void
  /** Drop the roster of the session a transition lets go of. */
  readonly resetRoster: () => void
  /** A job the turn started may have settled while the reader watched elsewhere. */
  readonly refreshJobs: () => void
  /** The pane's agent row, which hears the driver rather than each turn. */
  readonly herdr: HerdrReporter
  /** Absent unless the reader explicitly enabled external notifications. */
  readonly moshi?: MoshiReporter | undefined
  /** Write to the tty, but only while this surface owns it. */
  readonly writeTerminal: (text: string) => void
  /** Whether the exit has begun, which mutes the bell. */
  readonly exiting: () => boolean
  /** The surface's teardowns, in the order they are registered. */
  readonly disposers: Array<() => void>
}

/** The agent this terminal drives, and every read or operation the composer takes from it. */
export interface SessionLifecycle {
  /** The session this surface drives: commands, approvals, and the bell belong to it. */
  readonly activeSession: () => SessionId
  /** The agent in service, or undefined while a transition creates the next one. */
  readonly drivingAgent: () => TuiAgent | undefined
  /** Whether a turn is open, which the clock, the title and the bell read. */
  readonly turnRunning: () => boolean
  /** What the running-state clock reports: a turn, and when it started. */
  readonly activity: () => { readonly running: boolean; readonly startedAt: number | undefined }
  /** Whether a session was really opened, which is what an exit hint can name. */
  readonly sessionOpened: () => boolean
  /** The prompts queued on the driven agent, which an interrupt would drop. */
  readonly queuedPrompts: () => readonly string[]
  /** Stop the clock that repaints a running turn; an exit does not wait for it. */
  readonly stopClock: () => void
  /**
   * Stop the agent in service and let go of what it projected: the handle and its
   * projections go before the world they name is torn down, and the stop is
   * awaited so the next agent joins a surface nothing is still writing to.
   */
  readonly disposeOutgoing: () => Promise<void>
  /** Start the agent for a session, which is what a replacement joins. */
  readonly openAgent: (id: SessionId, resume: boolean, fork?: ForkInheritance) => Promise<TuiAgent>
  /**
   * Move the surface to another stored session without leaving the terminal.
   *
   * The new session settles before the outgoing agent is let go, so a refused
   * switch leaves the session the reader was driving untouched.
   */
  readonly switchSession: (id: SessionId) => Promise<void>
  /** Start a fresh session without leaving the terminal. */
  readonly runNewCommand: (title: string) => void
  /** Compose this session's agent again without leaving the conversation. */
  readonly runReloadCommand: () => void
  /**
   * Branch this conversation and continue in the branch: a real session that
   * inherits a prefix of this one, cut at the last completed turn because half an
   * exchange is not a state to hand a model.
   */
  readonly runForkCommand: (title: string) => void
  /** Give this session a title. */
  readonly runRenameCommand: (title: string) => void
  /** The driven half of one durable event; the caller folds the viewed half. */
  readonly observe: (session: { readonly id: SessionId }, event: ForkEvent) => void
  /** The listeners that follow the driver rather than each turn. */
  readonly driverListeners: () => readonly (() => void)[]
}

function letGoOfOutgoingAgent(
  state: SessionLifecycleState,
  ports: SessionLifecyclePorts,
  clearScope: boolean,
): TuiAgent | undefined {
  const previous = state.agent
  state.agent = undefined
  state.turnOpen = false
  state.turnStartedAt = undefined
  if (clearScope) ports.clearPresentScope()
  ports.resetTranscript()
  ports.resetRoster()
  return previous
}

async function activateOpenedAgent(input: {
  readonly state: SessionLifecycleState
  readonly ports: SessionLifecyclePorts
  readonly profiling: ReturnType<Context['get']> extends infer _
    ? ReturnType<typeof readSessionProfiler>
    : never
  readonly id: SessionId
  readonly resume: boolean
  readonly fork: ForkInheritance | undefined
  readonly handle: TuiAgent
}): Promise<void> {
  const { state, ports, profiling, id, resume, fork, handle } = input
  state.sessionOpened = true
  profiling?.sessionOpened(String(handle.sessionId))
  state.activeSession = id
  ports.setViewed(id)
  state.agent = handle
  ports.moshi?.session(state.activeSession, handle.agent.status)
  ports.refreshJobs()
  ports.stagedSessionOpened(id)
  ports.promptMemorySessionOpened()
  ports.herdr.driver(handle.agent.status)
  ports.herdr.session({
    id: String(handle.sessionId),
    cwd: process.cwd(),
    reason: sessionStartReason({ forked: fork !== undefined, resumed: resume }),
  })
  ports.setPresentScope(handle.agent)
  if (resume) await profileAsync(profiling, PROFILE_PHASE.replay, () => ports.replay(id))
  if (fork !== undefined) await ports.fold(id)
  ports.disposers.push(() => {
    void handle.dispose()
  })
  ports.installCompletion()
  profiling?.mark(PROFILE_MILESTONE.agentReady)
  ports.notice(`session ${handle.sessionId}${resume ? ' (resumed)' : ''}`)
  ports.render()
}

function readSessionProfiler(ctx: Context) {
  return ctx.get(TUI_PROFILING_SERVICE)
}

function observeDrivenSessionEvent(
  state: SessionLifecycleState,
  ports: SessionLifecyclePorts,
  session: { readonly id: SessionId },
  event: ForkEvent,
): void {
  if (session.id !== state.activeSession) return
  if ((event as { type: string }).type === 'subagent/catalog') {
    ports.acceptCatalog(event.data)
    ports.render()
  }
  if (event.type === 'turn/start' && !state.turnOpen) {
    state.turnOpen = true
    state.turnStartedAt =
      typeof event.time === 'number' && Number.isFinite(event.time) && event.time >= 0
        ? event.time
        : Date.now()
    ports.writeTerminal(windowTitle(process.cwd(), 'working'))
  }
  if (event.type === 'turn/end') {
    const ranFor = state.turnStartedAt === undefined ? 0 : Date.now() - state.turnStartedAt
    state.turnOpen = false
    state.turnStartedAt = undefined
    ports.turnSettled()
    ports.writeTerminal(windowTitle(process.cwd(), 'ready'))
    if (shouldRingBell({ bell: ports.bell, ranForMs: ranFor, exiting: ports.exiting() }))
      ports.writeTerminal(BELL)
    ports.refreshJobs()
  }
  if (event.type === 'agent/inbox/spliced') ports.render()
}

export function createSessionLifecycle(
  ctx: Context,
  ports: SessionLifecyclePorts,
): SessionLifecycle {
  const profiling = readSessionProfiler(ctx)
  const state: SessionLifecycleState = {
    activeSession: ports.initialSession,
    agent: undefined,
    turnOpen: false,
    turnStartedAt: undefined,
    sessionOpened: false,
  }
  const queuedPrompts = (): readonly string[] =>
    pendingPrompts(ctx, ports.liveSession(state.activeSession))
  const statusTicker: ReturnType<typeof setInterval> = setInterval(() => {
    if (state.turnOpen || ports.liveDurations()) ports.render()
  }, STATUS_TICK_MS)
  ports.disposers.push(() => clearInterval(statusTicker))
  const letGoOfOutgoing = (clearScope: boolean): TuiAgent | undefined =>
    letGoOfOutgoingAgent(state, ports, clearScope)
  const disposeOutgoing = async (): Promise<void> => {
    const previous = letGoOfOutgoing(true)
    if (previous !== undefined) await previous.dispose()
  }
  const openAgent = async (
    id: SessionId,
    resume: boolean,
    fork?: ForkInheritance,
  ): Promise<TuiAgent> => {
    const preset = await profileAsync(profiling, PROFILE_PHASE.preset, () =>
      ports.presetFor(id, resume, fork),
    )
    if (state.agent !== undefined && state.agent.sessionId === id) await disposeOutgoing()
    const handle = await profileAsync(profiling, PROFILE_PHASE.agent, () =>
      startAgent(ctx, {
        sessionId: id,
        resume,
        model: ports.model,
        provider: ports.provider,
        cwd: process.cwd(),
        preset,
        setup: (agentCtx) =>
          profileAsync(profiling, PROFILE_PHASE.setup, async () => {
            ports.installModelChoice(agentCtx)
            if (preset !== undefined) await ports.mountPreset(agentCtx, preset)
          }),
        ...(fork === undefined ? {} : { fork }),
      }),
    )
    if (state.agent !== undefined) await disposeOutgoing()
    await activateOpenedAgent({ state, ports, profiling, id, resume, fork, handle })
    return handle
  }
  const switchSession = async (id: SessionId): Promise<void> => {
    await openAgent(id, true)
  }
  const commandDeps: SessionCommandDeps = {
    ctx,
    ports,
    state,
    queuedPrompts,
    letGoOfOutgoing,
    openAgent,
    switchSession,
  }
  return {
    activeSession: () => state.activeSession,
    drivingAgent: () => state.agent,
    turnRunning: () => state.turnOpen,
    activity: () => ({ running: state.turnOpen, startedAt: state.turnStartedAt }),
    sessionOpened: () => state.sessionOpened,
    queuedPrompts,
    stopClock: () => clearInterval(statusTicker),
    disposeOutgoing,
    openAgent,
    switchSession,
    runNewCommand: (title) => runNewSessionCommand(commandDeps, title),
    runReloadCommand: () => runReloadSessionCommand(commandDeps),
    runForkCommand: (title) => runForkSessionCommand(commandDeps, title),
    runRenameCommand: (title) => runRenameSessionCommand(commandDeps, title),
    observe: (session, event) => observeDrivenSessionEvent(state, ports, session, event),
    driverListeners: () => [
      listenForSurfaceEvent(ctx, 'agent/status', (payload) => {
        const status = driverReportFor(payload, state.activeSession)
        if (status === undefined) return
        ports.herdr.driver(status)
        ports.moshi?.driver(status)
      }),
    ],
  }
}
