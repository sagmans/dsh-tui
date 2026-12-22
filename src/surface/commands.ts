import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PresetRoster } from '../agent/presets.ts'
import type { RegisteredCommand } from '../input/completion.ts'
import type { Submission } from '../input/submission.ts'
import {
  PROFILE_CATEGORY,
  PROFILE_MILESTONE,
  PROFILE_PHASE,
  profileAsync,
  TUI_PROFILING_SERVICE,
} from '../profiling.ts'
import type { PromptStash } from '../stash.ts'
import type { StatusFacts } from '../ui/status.ts'
import type { Appearance } from './appearance.ts'
import type { BackgroundWork } from './background-work.ts'
import { commandRegistry, createSubmissionRunner } from './command-actions.ts'
import type { ModalInput } from './modal-input.ts'
import type { ModelChoice } from './model-choice.ts'
import type { PresetChoice, PresetLaunch } from './preset-choice.ts'
import type { PromptMemory } from './prompt-memory.ts'
import type { SessionLifecycle } from './session-lifecycle.ts'
import { createSessionPicker } from './session-picker.ts'
import type { SessionView } from './session-view.ts'
import type { StagedTurns } from './staged-turns.ts'
import { createSurfaceStart } from './startup.ts'
import type { TerminalLifecycle } from './terminal-lifecycle.ts'

/**
 * The command plane: where a typed line, a chord, a host command, and the
 * launcher's own request meet.
 *
 * Both interactive routes into the surface arrive as the same classified
 * submission — a chord cannot behave differently from the command it stands for
 * — so carrying one out is a single router rather than a handler per feature.
 * The launch sits here for the same reason: a bare `--resume` asks the question
 * a resume typed later asks, and the session picker answers both. Nothing but
 * the decisions is kept here: every case delegates to the owner that holds what
 * it is about, and only the host's command registry and the plan service are
 * read from the composition itself, because a command the surface did not write
 * is reachable nowhere else.
 */

/**
 * What the command plane needs from the surface that composes it.
 *
 * Each owner arrives whole, because this module is the one place that knows
 * which of their operations a typed line, a chord, or the launch maps onto; the
 * reads it takes of them are live, so a command typed after a session switch
 * answers for the session now on screen.
 */
export interface CommandsPorts {
  /** Optional addon actions use the same human-input router as built-in commands. */
  readonly runPluginAction?: (id: string) => Promise<void>
  /** The launch this run was started for, and the mode its own flag named. */
  readonly launch: PresetLaunch
  readonly preset: string | undefined
  /** The roster that can say whether a stored session's mode still exists. */
  readonly presetRoster: PresetRoster | undefined
  /** A composition row that is missing, printed before the screen is taken. */
  readonly missingOptional: () => string | undefined
  /** An installed skill this build moved past, printed once at startup. */
  readonly skillDrift: () => string | undefined
  readonly session: SessionLifecycle
  readonly transcript: SessionView
  readonly route: ModelChoice
  readonly modes: PresetChoice
  readonly work: BackgroundWork
  readonly staged: StagedTurns
  readonly memory: PromptMemory
  readonly appearance: Appearance
  /** The terminal this surface owns, which is where a copy is written. */
  readonly terminal: TerminalLifecycle
  /** The one modal interaction at a time, which lends its keyboard to a list. */
  readonly modals: ModalInput
  readonly statusFacts: () => StatusFacts
  /** The bank the parked-draft commands read, late-bound behind the picker it needs. */
  readonly stash: () => PromptStash | undefined
  readonly render: () => void
}

/** The operations the composing surface routes back into the command plane. */
export interface Commands {
  /** Carry out one classified line, wherever it was asked for. */
  readonly runSubmission: (submission: Submission) => void
  /** The commands one agent can run, or undefined when no registry answers. */
  readonly registeredCommands: (agent: Agent) => readonly RegisteredCommand[] | undefined
  /** Take the screen, then open the session this run was launched for. */
  readonly start: () => Promise<void>
}

function buildBootSessionPicker(ctx: Context, ports: CommandsPorts) {
  return createSessionPicker(ctx, {
    keymap: ports.appearance.keymap,
    notice: ports.transcript.notice,
    render: ports.render,
    validateStoredPreset: async (id) => {
      if (ports.preset === undefined || ports.presetRoster === undefined) return
      await ports.modes.presetFor(SessionId(id), true, undefined)
    },
    openPicker: (picker, vet) => {
      const profiling = ctx.get(TUI_PROFILING_SERVICE)
      const result = ports.modals.openPicker(picker, vet)
      if (
        profiling !== undefined &&
        ports.launch.resumePicker &&
        !profiling.has(PROFILE_MILESTONE.inputReady)
      ) {
        profiling?.mark(PROFILE_MILESTONE.pickerReady)
        profiling.mark(PROFILE_MILESTONE.inputReady)
        return profileAsync(
          profiling,
          PROFILE_PHASE.picker,
          () => result,
          PROFILE_CATEGORY.userWait,
        )
      }
      return result
    },
  })
}

async function bootLaunchedSession(
  ctx: Context,
  ports: CommandsPorts,
  chooseSession: () => Promise<SessionId | undefined>,
): Promise<void> {
  if (!ports.launch.resumePicker) {
    await profileAsync(ctx.get(TUI_PROFILING_SERVICE), PROFILE_PHASE.boot, () =>
      ports.session.openAgent(ports.launch.sessionId, ports.launch.resume),
    )
    return
  }
  const picked = await chooseSession()
  if (picked === undefined) {
    ports.terminal.requestExit(0)
    return
  }
  await profileAsync(ctx.get(TUI_PROFILING_SERVICE), PROFILE_PHASE.boot, () =>
    ports.session.openAgent(picked, true),
  )
}

/** Build the command router, agent command inspection helper, and startup trigger. */
export function createCommands(ctx: Context, ports: CommandsPorts): Commands {
  const sessionPicker = buildBootSessionPicker(ctx, ports)
  const runSubmission = createSubmissionRunner(ctx, ports, sessionPicker.chooseSession)
  const start = createSurfaceStart(ctx, ports, () =>
    bootLaunchedSession(ctx, ports, sessionPicker.chooseSession),
  )
  return {
    runSubmission,
    registeredCommands: (agent) => commandRegistry(ctx)?.list(agent),
    start,
  }
}
