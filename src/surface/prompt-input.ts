import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import {
  type CombinedAutocompleteProvider,
  isKeyRelease,
  type KeyId,
  matchesKey,
} from '@earendil-works/pi-tui'
import type { SurfaceActionId } from '../input/action-catalog.ts'
import { type Keymap, surfaceBindings } from '../input/actions.ts'
import { cancelStep, quitStep } from '../input/cancel.ts'
import {
  createAnswerCompletionProvider,
  createCompletionProvider,
  type RegisteredCommand,
} from '../input/completion.ts'
import { createFileIndex } from '../input/file-index.ts'
import { ChordReader, chordBindings, installKeybindings } from '../input/keymap.ts'
import { classifySubmission, type Submission } from '../input/submission.ts'
import type { WarningSafeTui } from '../terminal/warning-screen.ts'
import type { GateInputBar } from '../ui/gate-input.ts'
import type { PromptBar } from '../ui/prompt.ts'

/**
 * What the prompt-input owner needs from the surface that composes it.
 */
export interface PromptInputPorts {
  readonly keymap: () => Keymap
  readonly prefixKeys: () => readonly KeyId[]
  readonly prefixWindowMs: () => number
  readonly tui: () => WarningSafeTui
  readonly editor: () => GateInputBar
  readonly promptBar: () => PromptBar
  readonly modalHandleKey: (data: string) => boolean
  readonly toggleCards: () => void
  readonly toggleSubCalls: () => void
  readonly toggleReasoning: () => void
  readonly openEffortPicker: () => void
  readonly openHistoryPicker: () => void
  readonly back: () => void
  readonly queuedPrompts: () => readonly string[]
  readonly turnRunning: () => boolean
  readonly viewingChild: () => boolean
  readonly interrupt: () => void
  readonly notice: (message: string) => void
  readonly requestExit: (code: number) => void
  readonly recordPrompt: (text: string) => void
  readonly runSubmission: (submission: Submission) => void
  readonly drivenAgent: () => Agent | undefined
  readonly registeredCommands: (agent: Agent) => readonly RegisteredCommand[] | undefined
}

/** The presses, menus and the submit line the composing surface routes here. */
export interface PromptInput {
  readonly installBindings: () => void
  readonly disarmChord: () => void
  readonly chordHint: () => string | undefined
  readonly inputListener: () => () => void
  readonly applyCompletion: () => void
  readonly installCompletion: () => void
  readonly commandListeners: () => readonly (() => void)[]
  readonly attachSubmit: () => void
}

function handleInterruptSurfaceAction(ports: PromptInputPorts, barHasText: boolean): boolean {
  const queued = ports.queuedPrompts()
  const step = cancelStep({
    barHasText,
    queuedPrompts: queued.length,
    turnRunning: ports.turnRunning(),
    viewingChild: ports.viewingChild(),
  })
  switch (step) {
    case 'clear-editor':
      ports.editor().setText('')
      ports.tui().requestRender()
      return true
    case 'reclaim-queued':
      // Read queued prompts before interrupting so stop semantics restore drafts to the bar.
      ports.interrupt()
      ports.editor().setText(queued.join('\n'))
      ports.notice(
        `interrupt requested · ${queued.length} queued ${queued.length === 1 ? 'prompt' : 'prompts'} back in the bar`,
      )
      ports.tui().requestRender()
      return true
    case 'interrupt-turn':
      ports.interrupt()
      ports.notice('interrupt requested')
      ports.tui().requestRender()
      return true
    case 'leave-child-view':
      ports.back()
      return true
    case 'hand-back':
      return false
  }
}

function handleQuitSurfaceAction(ports: PromptInputPorts, barHasText: boolean): boolean {
  switch (
    quitStep({
      barHasText,
      overlayOpen: ports.tui().hasOverlay(),
      turnRunning: ports.turnRunning(),
    })
  ) {
    case 'cancel-then-quit':
      ports.interrupt()
      ports.requestExit(0)
      return true
    case 'quit':
      ports.requestExit(0)
      return true
    case 'hand-back':
      return false
  }
}

function buildSurfaceActions(
  ports: PromptInputPorts,
): Readonly<Record<SurfaceActionId, () => boolean>> {
  const barHasText = (): boolean => ports.editor().getExpandedText() !== ''
  return {
    toolDetail: () => {
      ports.toggleCards()
      ports.tui().requestRender()
      return true
    },
    subCalls: () => {
      ports.toggleSubCalls()
      ports.tui().requestRender()
      return true
    },
    reasoning: () => {
      ports.toggleReasoning()
      ports.tui().requestRender()
      return true
    },
    effort: () => {
      ports.openEffortPicker()
      return true
    },
    history: () => {
      ports.openHistoryPicker()
      return true
    },
    back: () => {
      ports.back()
      return true
    },
    interrupt: () => handleInterruptSurfaceAction(ports, barHasText()),
    quit: () => handleQuitSurfaceAction(ports, barHasText()),
  }
}

/**
 * The prompt bar's own presses: the chord, the keys the surface answers itself,
 * and the line it submits.
 */
export function createPromptInput(ctx: Context, ports: PromptInputPorts): PromptInput {
  const keyChord = new ChordReader(
    () => ports.prefixKeys(),
    () => chordBindings(ports.keymap()),
    () => ports.prefixWindowMs(),
    () => ports.tui().requestRender(),
  )
  const surfaceActions = buildSurfaceActions(ports)
  const fileIndex = createFileIndex(process.cwd())
  let promptCompletion: CombinedAutocompleteProvider | undefined
  let answerCompletion: CombinedAutocompleteProvider | undefined

  const applyCompletion = (): void => {
    const chosen = ports.promptBar().isBorrowed() ? answerCompletion : promptCompletion
    if (chosen !== undefined) ports.editor().setAutocompleteProvider(chosen)
  }

  const installCompletion = (): void => {
    const current = ports.drivenAgent()
    if (current === undefined) return
    const commands = ports.registeredCommands(current)
    if (commands === undefined) return
    answerCompletion = createAnswerCompletionProvider(process.cwd(), fileIndex)
    promptCompletion = createCompletionProvider(commands, process.cwd(), fileIndex)
    applyCompletion()
  }

  return {
    installBindings: () => installKeybindings(ports.keymap()),
    disarmChord: () => keyChord.disarm(),
    chordHint: () => keyChord.hint(),
    applyCompletion,
    installCompletion,
    commandListeners: () => [ctx.on('commands/change', () => installCompletion())],
    inputListener: () =>
      ports.tui().addInputListener((data) => {
        if (isKeyRelease(data)) return undefined
        if (ports.modalHandleKey(data)) return { consume: true }
        const chorded = keyChord.handle(data)
        if (chorded !== undefined) {
          if (chorded.kind === 'action') ports.runSubmission(chorded.binding.submission)
          ports.tui().requestRender()
          return { consume: true }
        }
        for (const binding of surfaceBindings(ports.keymap())) {
          if (!matchesKey(data, binding.key)) continue
          if (binding.action === 'plugin') {
            ports.runSubmission({ kind: 'plugin-action', id: binding.id })
            return { consume: true }
          }
          return surfaceActions[binding.action]() ? { consume: true } : undefined
        }
        return undefined
      }),
    attachSubmit: () => {
      ports.editor().onSubmit = (text) => {
        const submission = classifySubmission(text)
        if (submission.kind === 'empty') return
        ports.editor().addToHistory(text)
        ports.recordPrompt(text)
        ports.runSubmission(submission)
      }
    },
  }
}
