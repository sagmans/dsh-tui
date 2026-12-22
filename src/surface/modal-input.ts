import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type { ProcessTerminal } from '@earendil-works/pi-tui'
import { QuestionGate, toGateQuestions } from '../gates/questions.ts'
import { ApprovalGate, type GateAnswer, type GateCard } from '../gates.ts'
import { GATE_WAIT_KEY } from '../herdr/constants.ts'
import type { HerdrReporter } from '../herdr/reporter.ts'
import type { Keymap } from '../input/actions.ts'
import type { MoshiReporter } from '../moshi.ts'
import type { WarningSafeTui } from '../terminal/warning-screen.ts'
import type { TuiTheme } from '../theme.ts'
import type { GateInputBar } from '../ui/gate-input.ts'
import type { PickerAction, PickerCard } from '../ui/picker.ts'
import { PickerPopup, POPUP_MAX_HEIGHT, popupWidth } from '../ui/picker-card.ts'
import type { PromptBar } from '../ui/prompt.ts'

/** The one gate a terminal can present at a time, and how it settles its caller. */
type PendingGate =
  | {
      readonly kind: 'approval'
      readonly gate: ApprovalGate
      readonly settle: (outcome: ApprovalOutcome) => void
    }
  | {
      readonly kind: 'question'
      readonly gate: QuestionGate
      readonly settle: (answers: GateAnswer[]) => void
    }

/** What the surface needs of a list to drive it, wherever that list is drawn. */
export interface Picker {
  handleKey(data: string): PickerAction | undefined
  card(window?: number): PickerCard
  setNote(text: string | undefined): void
}

/** The one picker a terminal can present at a time, and how it settles its caller. */
interface PendingPicker {
  readonly picker: Picker
  vetting: boolean
  readonly settle: (id: string | undefined) => void
  readonly vet: ((id: string) => Promise<string | undefined>) | undefined
  readonly card: (() => PickerCard) | undefined
  readonly release: (() => void) | undefined
}

/**
 * What the modal owner needs from the surface that composes it.
 */
export interface ModalInputPorts {
  readonly herdr: HerdrReporter
  readonly moshi?: MoshiReporter | undefined
  readonly editor: GateInputBar
  readonly tui: WarningSafeTui
  readonly terminal: ProcessTerminal
  readonly theme: TuiTheme
  readonly keymap: () => Keymap
  readonly promptBar: PromptBar
  readonly refreshCompletion: () => void
  readonly activeSession: () => SessionId
}

/** The reads, operations and request listeners the composing surface routes here. */
export interface ModalInput {
  readonly gateCard: () => GateCard | undefined
  readonly pickerCard: () => PickerCard | undefined
  readonly openPicker: (
    picker: Picker,
    vet?: (id: string) => Promise<string | undefined>,
    placement?: 'inline' | 'popup',
  ) => Promise<string | undefined>
  readonly handleKey: (data: string) => boolean
  readonly requestListeners: () => readonly (() => void)[]
}

interface ModalState {
  pending: PendingGate | undefined
  pendingPicker: PendingPicker | undefined
  disposed: boolean
}

function isModalOccupied(state: ModalState): boolean {
  return state.disposed || state.pending !== undefined || state.pendingPicker !== undefined
}

function openPendingGate(state: ModalState, ports: ModalInputPorts, next: PendingGate): void {
  state.pending = next
  ports.herdr.block(GATE_WAIT_KEY, next.gate.card().title)
  ports.moshi?.block(GATE_WAIT_KEY)
  ports.editor.disableSubmit = true
  ports.tui.setFocus(null)
  ports.editor.focused = next.kind === 'question'
  ports.tui.cursor.setEditorFocused(ports.editor.focused)
  ports.tui.requestRender()
}

function closePendingGate(state: ModalState, ports: ModalInputPorts): void {
  state.pending = undefined
  ports.herdr.unblock(GATE_WAIT_KEY)
  ports.moshi?.unblock(GATE_WAIT_KEY)
  ports.editor.disableSubmit = false
  ports.promptBar.giveBack()
  ports.refreshCompletion()
  ports.tui.setFocus(ports.editor)
  ports.tui.requestRender()
}

function settlePendingPicker(
  state: ModalState,
  ports: ModalInputPorts,
  id: string | undefined,
): void {
  const settle = state.pendingPicker?.settle
  state.pendingPicker?.release?.()
  state.pendingPicker = undefined
  ports.editor.disableSubmit = false
  ports.tui.setFocus(ports.editor)
  settle?.(id)
  ports.tui.requestRender()
}

function vetPickedEntry(
  state: ModalState,
  ports: ModalInputPorts,
  current: PendingPicker,
  vet: (id: string) => Promise<string | undefined>,
  id: string,
): void {
  current.vetting = true
  void (async () => {
    let reason: string | undefined
    let vetCrashed = false
    try {
      reason = await vet(id)
    } catch {
      vetCrashed = true
    } finally {
      current.vetting = false
    }
    if (state.pendingPicker !== current) return
    if (vetCrashed) {
      settlePendingPicker(state, ports, undefined)
      return
    }
    if (reason === undefined) {
      settlePendingPicker(state, ports, id)
      return
    }
    current.picker.setNote(reason)
    ports.tui.requestRender()
  })()
}

function handleModalGateKey(state: ModalState, ports: ModalInputPorts, data: string): boolean {
  const pending = state.pending
  if (pending === undefined) return false
  if (pending.kind === 'approval') {
    const outcome = pending.gate.handleKey(data)
    if (outcome === undefined) ports.tui.requestRender()
    else {
      pending.settle(outcome)
      closePendingGate(state, ports)
    }
  } else {
    const answers = pending.gate.handleKey(data)
    if (answers === undefined) ports.tui.requestRender()
    else {
      pending.settle(answers)
      closePendingGate(state, ports)
    }
  }
  return true
}

function handleModalPickerKey(state: ModalState, ports: ModalInputPorts, data: string): boolean {
  const current = state.pendingPicker
  if (current === undefined) return false
  const action = current.picker.handleKey(data)
  if (action === undefined) {
    ports.tui.requestRender()
    return true
  }
  if (current.vetting) {
    if (action.kind === 'cancel') settlePendingPicker(state, ports, undefined)
    return true
  }
  if (action.kind === 'cancel') {
    settlePendingPicker(state, ports, undefined)
    return true
  }
  const vet = current.vet
  if (vet === undefined) {
    settlePendingPicker(state, ports, action.id)
    return true
  }
  vetPickedEntry(state, ports, current, vet, action.id)
  return true
}

function openModalPicker(
  state: ModalState,
  ports: ModalInputPorts,
  picker: Picker,
  vet?: (id: string) => Promise<string | undefined>,
  placement: 'inline' | 'popup' = 'inline',
): Promise<string | undefined> {
  if (isModalOccupied(state)) return Promise.resolve(undefined)
  return new Promise<string | undefined>((resolve) => {
    const overlay =
      placement === 'popup'
        ? ports.tui.showOverlay(
            new PickerPopup(
              (rows) => picker.card(rows),
              () => ports.terminal.rows,
              ports.theme,
            ),
            {
              width: popupWidth(ports.terminal.columns),
              maxHeight: POPUP_MAX_HEIGHT,
              anchor: 'center',
              margin: 1,
              nonCapturing: true,
            },
          )
        : undefined
    state.pendingPicker = {
      picker,
      vetting: false,
      settle: resolve,
      vet,
      card: overlay === undefined ? () => picker.card() : undefined,
      release: overlay === undefined ? undefined : () => overlay.hide(),
    }
    ports.editor.disableSubmit = true
    ports.tui.setFocus(null)
    ports.tui.requestRender()
  })
}

function createModalRequestListeners(
  ctx: Context,
  state: ModalState,
  ports: ModalInputPorts,
): readonly (() => void)[] {
  return [
    ctx.on('approval/request', (request, next) => {
      if (request.agent.id !== ports.activeSession()) return next()
      if (isModalOccupied(state) || request.signal?.aborted === true)
        return Promise.resolve<ApprovalOutcome>('cancelled')
      return new Promise<ApprovalOutcome>((resolve) => {
        const gate = new ApprovalGate(request.toolName, request.reason, ports.keymap)
        const settle = (outcome: ApprovalOutcome): void => {
          request.signal?.removeEventListener('abort', onAbort)
          resolve(outcome)
        }
        const onAbort = (): void => {
          gate.cancel()
          if (state.pending?.gate === gate) closePendingGate(state, ports)
          settle('cancelled')
        }
        openPendingGate(state, ports, { kind: 'approval', gate, settle })
        request.signal?.addEventListener('abort', onAbort, { once: true })
        if (request.signal?.aborted === true) onAbort()
      })
    }),
    ctx.on('user-questions/request', (request, next) => {
      const agentId = (request as { agent?: { id?: string } }).agent?.id
      if (agentId === undefined || agentId !== ports.activeSession()) return next()
      const questions = toGateQuestions(request)
      if (questions.length === 0) return next()
      if (isModalOccupied(state)) return Promise.resolve<AskUserQuestionAnswer>({ answers: [] })
      return new Promise<AskUserQuestionAnswer>((resolve) => {
        const gate = ports.promptBar.borrow(() => {
          const built = new QuestionGate(questions, ports.editor, ports.keymap)
          ports.refreshCompletion()
          return built
        })
        const settle = (answers: GateAnswer[]): void => {
          request.signal?.removeEventListener('abort', onAbort)
          resolve({
            answers: answers.map((answer) => ({
              id: answer.id,
              selected: [...answer.selected],
              ...(answer.custom === undefined ? {} : { custom: answer.custom }),
            })),
          })
        }
        const onAbort = (): void => {
          gate.cancel()
          if (state.pending?.gate === gate) closePendingGate(state, ports)
          settle([])
        }
        openPendingGate(state, ports, { kind: 'question', gate, settle })
        request.signal?.addEventListener('abort', onAbort, { once: true })
        if (request.signal?.aborted === true) onAbort()
      })
    }),
  ]
}

/**
 * The one modal interaction a terminal can be in: a gate or a picker.
 */
export function createModalInput(ctx: Context, ports: ModalInputPorts): ModalInput {
  const state: ModalState = { pending: undefined, pendingPicker: undefined, disposed: false }
  ctx.effect(() => () => {
    state.disposed = true
    if (state.pending !== undefined) {
      state.pending.gate.cancel()
      if (state.pending.kind === 'approval') state.pending.settle('cancelled')
      else state.pending.settle([])
      closePendingGate(state, ports)
    }
    if (state.pendingPicker !== undefined) settlePendingPicker(state, ports, undefined)
  })
  return {
    gateCard: () => state.pending?.gate.card(),
    pickerCard: () => state.pendingPicker?.card?.(),
    openPicker: (picker, vet, placement) => openModalPicker(state, ports, picker, vet, placement),
    handleKey: (data) =>
      handleModalGateKey(state, ports, data) || handleModalPickerKey(state, ports, data),
    requestListeners: () => createModalRequestListeners(ctx, state, ports),
  }
}
