import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { forkPoint } from '../agent/fork.ts'
import type { ForkInheritance, TuiAgent } from '../agent/host.ts'
import { failureNotice } from '../failure-notice.ts'
import type { SessionLifecyclePorts } from './session-lifecycle.ts'

const OUTGOING_HANDLE_TAKEN = 'another session change is in progress'

/** Mutable lifecycle state shared across agent transitions and session commands. */
export interface SessionLifecycleState {
  activeSession: SessionId
  agent: TuiAgent | undefined
  turnOpen: boolean
  turnStartedAt: number | undefined
  sessionOpened: boolean
}

/** Coordinates session opening, switching, and outgoing disposal across commands. */
export interface SessionCommandDeps {
  readonly ctx: Context
  readonly ports: SessionLifecyclePorts
  readonly state: SessionLifecycleState
  readonly queuedPrompts: () => readonly string[]
  readonly letGoOfOutgoing: (clearScope: boolean) => TuiAgent | undefined
  readonly openAgent: (id: SessionId, resume: boolean, fork?: ForkInheritance) => Promise<TuiAgent>
  readonly switchSession: (id: SessionId) => Promise<void>
}

/** Give this session a title shown in the resume picker. */
export function runRenameSessionCommand(deps: SessionCommandDeps, title: string): void {
  if (title === '') {
    deps.ports.notice('use /rename <title>; the title is what the resume picker shows')
    deps.ports.render()
    return
  }
  const session = (
    deps.ctx.get('sessions') as { get?: (id: SessionId) => unknown } | undefined
  )?.get?.(deps.state.activeSession)
  const titles = deps.ctx.get('sessionTitle') as
    | { rename?: (session: unknown, title: string) => { readonly title?: string } }
    | undefined
  if (session === undefined || typeof titles?.rename !== 'function') {
    deps.ports.notice(
      'this profile has no session-title service, so this session cannot be renamed',
    )
    deps.ports.render()
    return
  }
  try {
    const accepted = titles.rename(session, title)
    deps.ports.notice(
      `session renamed to "${typeof accepted?.title === 'string' ? accepted.title : title}"`,
    )
  } catch (error) {
    deps.ports.notice(failureNotice('could not rename', error))
  }
  deps.ports.render()
}

/** Start a fresh session without leaving the terminal. */
export function runNewSessionCommand(deps: SessionCommandDeps, title: string): void {
  if (deps.state.agent === undefined) {
    deps.ports.notice('the agent is still starting; try again in a moment')
    deps.ports.render()
    return
  }
  void (async () => {
    const previous = deps.letGoOfOutgoing(false)
    await previous?.dispose()
    await deps.openAgent(SessionId(`tui-session-${randomUUID()}`), false)
    if (title !== '') runRenameSessionCommand(deps, title)
    deps.ports.notice('started a new session')
    deps.ports.render()
  })().catch((error: unknown) => {
    deps.ports.notice(failureNotice('could not start a session', error))
    deps.ports.render()
  })
}

/** Compose this session's agent again without leaving the conversation. */
export function runReloadSessionCommand(deps: SessionCommandDeps): void {
  // Keep retry available after first open if a prior reload failed mid-teardown.
  if (deps.state.agent === undefined && !deps.state.sessionOpened) {
    deps.ports.notice('the agent is still starting; try again in a moment')
    deps.ports.render()
    return
  }
  const queued = deps.queuedPrompts()
  if (deps.state.turnOpen || queued.length > 0) {
    deps.ports.notice(
      queued.length > 0
        ? `${queued.length} queued ${queued.length === 1 ? 'prompt' : 'prompts'} would be dropped — ctrl+c hands them back to the bar, then /reload`
        : 'a turn is running — ctrl+c interrupts it first (delivered text is kept), then /reload',
    )
    deps.ports.render()
    return
  }
  const id = deps.state.activeSession
  void (async () => {
    await deps.switchSession(id)
    deps.ports.notice("reloaded this session's composition; the transcript was replayed")
    deps.ports.render()
  })().catch((error: unknown) => {
    deps.ports.notice(
      failureNotice('could not reload', error, ' — fix the composition and /reload again'),
    )
    deps.ports.render()
  })
}

/** Branch the active session at the last completed turn boundary. */
export function runForkSessionCommand(deps: SessionCommandDeps, title: string): void {
  if (deps.state.agent === undefined) {
    deps.ports.notice('the agent is still starting; try again in a moment')
    deps.ports.render()
    return
  }
  void (async () => {
    const source = deps.state.activeSession
    const events = await deps.ports.sessionEvents(source)
    const point = forkPoint(events)
    if (point === undefined) {
      deps.ports.notice('nothing to fork yet: this session has no completed turn')
      deps.ports.render()
      return
    }
    const childId = SessionId(`tui-session-${randomUUID()}`)
    // Re-check before mutating active handle because reading events yields across microtasks.
    if (deps.state.agent === undefined) throw new Error(OUTGOING_HANDLE_TAKEN)
    const previous = deps.letGoOfOutgoing(false)
    await previous?.dispose()
    await deps.openAgent(childId, false, {
      from: source,
      events: events.slice(0, point.inheritedEvents),
    })
    if (title !== '') runRenameSessionCommand(deps, title)
    deps.ports.notice(
      `forked from ${source} at event ${point.boundarySeq} — ${point.inheritedEvents} inherited`,
    )
    deps.ports.render()
  })().catch((error: unknown) => {
    deps.ports.notice(failureNotice('could not fork', error))
    deps.ports.render()
  })
}
