import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ProcessTerminal } from '@earendil-works/pi-tui'
import { createHerdrReporter, type HerdrReporter } from '../herdr/reporter.ts'
import { PROFILE_NAME, resumeHint } from '../identity.ts'
import {
  PROFILE_CATEGORY,
  PROFILE_EXIT_REASON,
  PROFILE_MILESTONE,
  PROFILE_PHASE,
  profileAsync,
  TUI_PROFILING_SERVICE,
} from '../profiling.ts'
import { clipboardSequence } from '../terminal/clipboard.ts'
import { type CursorMode, SOFTWARE_CURSOR_MODE } from '../terminal/cursor.ts'
import { ExternalEditor } from '../terminal/external-editor.ts'
import { EventSafeTerminal } from '../terminal/input.ts'
import { createRestoreRegistry } from '../terminal/restore.ts'
import { installSignalRestore } from '../terminal/signals.ts'
import { CLEAR_TITLE, windowTitle } from '../terminal/title.ts'
import { WarningSafeTui } from '../terminal/warning-screen.ts'
import { escapeTerminalText } from '../terminal-text.ts'
import { cleanCopied } from '../ui/copy.ts'
import type { FrameRow } from '../ui/frame.ts'

/**
 * What the terminal's owner needs from the surface that composes it.
 *
 * Every read is taken at call time: a handoff, an exit, or a copied selection
 * happens against whatever this terminal drives when it happens, and a captured
 * copy would name the session the surface happened to open first.
 */
export interface TerminalLifecyclePorts {
  /** A frame that could not be drawn reaches the transcript through here. */
  readonly reportFrameError: (error: unknown) => void
  /** Say something the screen cannot: a failed handoff is one. */
  readonly notice: (message: string) => void
  /** The rows the last frame drew, which is what a copied selection is read through. */
  readonly copyRows: () => readonly FrameRow[]
  /** The session this terminal drives, which is what an exit hint can offer back. */
  readonly activeSession: () => SessionId
  /** Whether a session was really opened; a run that opened none has nothing to point at. */
  readonly sessionOpened: () => boolean
  /** Whether a turn is open, which the title names once the screen comes back. */
  readonly turnRunning: () => boolean
  /** Stop the clock that repaints a running turn; an exit does not wait for it. */
  readonly stopClock: () => void
  /** Leave the process with the status the caller owns. */
  readonly exit: (code: number) => void
  /** The draft the bar holds, which is what the reader's own editor is handed. */
  readonly draftText: () => string
  /** Whether a question borrowed the bar, so an edited draft must wait behind it. */
  readonly draftBorrowed: () => boolean
  /** Park an edited draft behind a borrowed bar instead of answering the question. */
  readonly holdDraft: (text: string) => void
  /** Put an edited draft back into the bar. */
  readonly writeDraft: (text: string) => void
}

/** The handles and operations the composing surface routes to this owner. */
export interface TerminalLifecycle {
  readonly terminal: ProcessTerminal
  readonly tui: WarningSafeTui
  /** The pane's agent row; the surface reports through it and this owner releases it. */
  readonly herdr: HerdrReporter
  /**
   * The surface's teardowns, in the order they were registered.
   *
   * The array is handed out rather than wrapped in a register function because
   * the composing surface registers most of them, several by spreading a
   * listener list: one array is what keeps a spread and a single push in the
   * same order, and the unwind below reverses that one order.
   */
  readonly disposers: Array<() => void>
  /** Write to the tty, but only while this surface owns it. */
  readonly writeTerminal: (text: string) => void
  readonly handedOver: () => boolean
  readonly disposed: () => boolean
  readonly exited: () => boolean
  readonly requestExit: (code: number, reason?: string) => void
  /** Hand the draft to the reader's own editor and take back what it saved. */
  readonly editDraft: () => void
  /** Register the supervisor signals that end this surface the way a quit does. */
  readonly signalShutdown: () => () => void
}

/**
 * The terminal's lifetime: the screen this surface owns, the way out of it, and
 * the child that borrows it.
 *
 * Ownership is the whole subject: the alternate screen, the hooks that put the
 * shell back, and the exit are one mechanism, and a second writer would not
 * know that the reader's own editor holds the tty. The composer keeps the
 * widgets; this owner keeps every byte written to the terminal.
 */
interface TerminalRuntimeState {
  readonly profiling: ReturnType<Context['get']> extends infer _
    ? ReturnType<typeof readProfiler>
    : never
  readonly restore: ReturnType<typeof createRestoreRegistry>
  readonly terminal: ProcessTerminal
  readonly tui: WarningSafeTui
  readonly herdr: HerdrReporter
  readonly unregisterExit: () => void
  readonly disposers: Array<() => void>
  handedOver: boolean
  disposed: boolean
  deferredExit: { readonly code: number; readonly reason: string | undefined } | undefined
  finishDeferredExit: (() => void) | undefined
  exited: boolean
}

function readProfiler(ctx: Context) {
  return ctx.get(TUI_PROFILING_SERVICE)
}

function disposeTerminalSurface(state: TerminalRuntimeState): Promise<void> {
  state.profiling?.shutdown(PROFILE_EXIT_REASON.hostUnload)
  const finishDisposal = state.profiling?.begin(PROFILE_PHASE.disposal, PROFILE_CATEGORY.shutdown)
  state.disposed = true
  const released = profileAsync(
    state.profiling,
    PROFILE_PHASE.herdr,
    () => state.herdr.release(),
    PROFILE_CATEGORY.shutdown,
  ).catch(() => undefined)
  state.restore.restore()
  for (const dispose of state.disposers.reverse()) dispose()
  return released.finally(() => {
    state.unregisterExit()
    finishDisposal?.()
    state.profiling?.mark(PROFILE_MILESTONE.surfaceDisposed)
  })
}

function requestTerminalExit(
  state: TerminalRuntimeState,
  ports: TerminalLifecyclePorts,
  code: number,
  reason?: string,
): void {
  if (state.exited) return
  state.profiling?.shutdown(
    reason === undefined
      ? PROFILE_EXIT_REASON.quit
      : code === 1
        ? PROFILE_EXIT_REASON.startupFailure
        : PROFILE_EXIT_REASON.interrupted,
  )
  // Wait for external editors to hand back the terminal before restoring modes and exiting.
  if (state.handedOver) {
    state.finishDeferredExit ??= state.profiling?.begin(
      PROFILE_PHASE.deferredExit,
      PROFILE_CATEGORY.shutdown,
    )
    state.deferredExit = { code, reason }
    return
  }
  state.exited = true
  const finishPreparation = state.profiling?.begin(
    PROFILE_PHASE.exitPreparation,
    PROFILE_CATEGORY.shutdown,
  )
  ports.stopClock()
  state.terminal.write(CLEAR_TITLE)
  finishPreparation?.()
  state.restore.restore()
  void profileAsync(
    state.profiling,
    PROFILE_PHASE.herdr,
    () => state.herdr.release(),
    PROFILE_CATEGORY.shutdown,
  )
    .catch(() => undefined)
    .finally(() => {
      if (reason !== undefined) state.terminal.write(escapeTerminalText(`\ndsh-tui: ${reason}\n`))
      if (ports.sessionOpened())
        state.terminal.write(`\n${resumeHint(String(ports.activeSession()), PROFILE_NAME)}\n`)
      state.profiling?.mark(PROFILE_MILESTONE.launcherExit)
      ports.exit(code)
    })
}

function createExternalEditorHandoff(
  state: TerminalRuntimeState,
  ports: TerminalLifecyclePorts,
  writeTerminal: (text: string) => void,
): ExternalEditor {
  return new ExternalEditor({
    suspend: () => {
      state.handedOver = true
      try {
        state.tui.stop({ preserveScreen: true })
      } catch (error) {
        state.handedOver = false
        throw error
      }
    },
    resume: () => {
      if (state.disposed) return
      try {
        state.tui.start()
      } finally {
        state.handedOver = false
      }
      state.tui.requestRender(true)
      writeTerminal(windowTitle(process.cwd(), ports.turnRunning() ? 'working' : 'ready'))
    },
    notice: (message) => ports.notice(message),
  })
}

export function createTerminalLifecycle(
  ctx: Context,
  ports: TerminalLifecyclePorts,
  cursorMode: CursorMode = SOFTWARE_CURSOR_MODE,
): TerminalLifecycle {
  const profiling = readProfiler(ctx)
  const restore = createRestoreRegistry()
  const terminal = new EventSafeTerminal(profiling)
  const state: TerminalRuntimeState = {
    profiling,
    restore,
    terminal,
    tui: undefined as unknown as WarningSafeTui,
    herdr: createHerdrReporter(),
    unregisterExit: () => {},
    disposers: [],
    handedOver: false,
    disposed: false,
    deferredExit: undefined,
    finishDeferredExit: undefined,
    exited: false,
  }
  const copySelection = (text: string): Promise<boolean> => {
    if (state.handedOver) return Promise.resolve(false)
    terminal.write(clipboardSequence(cleanCopied(text, ports.copyRows())))
    return Promise.resolve(true)
  }
  const tui = new WarningSafeTui(terminal, { copySelection }, cursorMode, profiling)
  tui.onFrameError = (error) => ports.reportFrameError(error)
  ;(state as { tui: WarningSafeTui }).tui = tui
  ;(state as { unregisterExit: () => void }).unregisterExit = state.herdr.registerExitRelease()
  restore.add(() => tui.stop())
  ctx.effect(() => () => disposeTerminalSurface(state))
  const writeTerminal = (text: string): void => {
    if (!state.handedOver) terminal.write(text)
  }
  const externalEditor = createExternalEditorHandoff(state, ports, writeTerminal)
  const requestExit = (code: number, reason?: string): void =>
    requestTerminalExit(state, ports, code, reason)
  return {
    terminal,
    tui,
    herdr: state.herdr,
    disposers: state.disposers,
    writeTerminal,
    handedOver: () => state.handedOver,
    disposed: () => state.disposed,
    exited: () => state.exited,
    requestExit,
    editDraft: () => {
      void externalEditor.edit(ports.draftText()).then((text) => {
        if (text !== undefined) {
          if (ports.draftBorrowed()) ports.holdDraft(text)
          else ports.writeDraft(text)
          tui.requestRender()
        }
        const pendingExit = state.deferredExit
        state.deferredExit = undefined
        state.finishDeferredExit?.()
        state.finishDeferredExit = undefined
        if (pendingExit !== undefined) requestExit(pendingExit.code, pendingExit.reason)
      })
    },
    signalShutdown: () =>
      installSignalRestore({ shutdown: (code) => requestExit(code, 'interrupted') }),
  }
}
