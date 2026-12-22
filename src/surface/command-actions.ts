import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  defaultExportFile,
  ensureExportsHome,
  exportsHomeDir,
  transcriptToText,
  writeTranscriptExport,
} from '../export.ts'
import { failureNotice, labelledNotice } from '../failure-notice.ts'
import type { ActionLayer } from '../input/action-catalog.ts'
import type { RegisteredCommand } from '../input/completion.ts'
import { chordKeysLine, surfaceKeysLine } from '../input/keymap.ts'
import { LOCAL_COMMANDS, type Submission } from '../input/submission.ts'
import { KEYMAP_LAYERS, keymapLayer } from '../keys-command.ts'
import { clipboardSequence } from '../terminal/clipboard.ts'
import { formatTokens } from '../tokens.ts'
import { KeymapPicker } from '../ui/keymap-picker.ts'
import {
  describeTodos,
  type PlanModeState,
  planSelectedActive,
  planToggleLine,
  readPlanState,
} from '../work.ts'
import type { CommandsPorts } from './commands.ts'

/** Plan state belongs to the driven agent's composition; only its scoped service lookup is needed here. */
interface ServiceFor {
  serviceFor(agent: unknown, name: string): unknown
}

/**
 * The command registry, described structurally so the surface lists, checks,
 * and dispatches commands without coupling to the command package's full API.
 */
export interface CommandRegistry {
  list(agent: Agent): readonly RegisteredCommand[]
  find(agent: Agent, name: string): unknown
  execute(
    agent: Agent,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<
    { readonly result: { readonly kind: 'success' | 'error'; readonly text?: string } } | undefined
  >
}

export function commandRegistry(ctx: Context): CommandRegistry | undefined {
  return ctx.get('commands') as CommandRegistry | undefined
}

function runExportCommand(ports: CommandsPorts, argument: string): void {
  let path: string
  if (argument === '') {
    // Use a dedicated home exports directory when no destination path is specified.
    const home = exportsHomeDir()
    const problems = ensureExportsHome(home)
    if (problems.length > 0) {
      for (const problem of problems) ports.transcript.notice(problem)
      ports.render()
      return
    }
    path = join(home, defaultExportFile(String(ports.session.activeSession())))
  } else {
    path = resolve(argument)
  }
  try {
    const text = transcriptToText(ports.transcript.model.entries())
    writeTranscriptExport(path, text)
    ports.transcript.notice(`transcript written to ${path}`)
  } catch (error) {
    ports.transcript.notice(failureNotice(`could not write ${path}`, error))
  }
  ports.render()
}

function runCopyCommand(ports: CommandsPorts): void {
  const last = [...ports.transcript.model.entries()]
    .reverse()
    .find((entry) => entry.kind === 'assistant')
  if (last === undefined || last.kind !== 'assistant') {
    ports.transcript.notice('nothing to copy yet')
    ports.render()
    return
  }
  // Write directly to the terminal so clipboard copy works even when a child owns the TTY.
  ports.terminal.terminal.write(clipboardSequence(last.text))
  ports.transcript.notice(`copied ${last.text.length} characters through the terminal`)
  ports.render()
}

function helpText(ctx: Context, ports: CommandsPorts): string {
  const current = ports.session.drivingAgent()?.agent
  const roster = commandRegistry(ctx)
  const registered =
    current === undefined || roster === undefined
      ? []
      : roster.list(current).map((command) => `/${command.name}`)
  const commands = registered.length === 0 ? 'none registered yet' : registered.join(' ')
  return `commands: ${commands} · surface: ${LOCAL_COMMANDS.join(' ')} · keys: ${surfaceKeysLine(ports.appearance.keymap())} · ${chordKeysLine(ports.appearance.keymap())}`
}

function readAgentPlanState(ctx: Context, ports: CommandsPorts): PlanModeState | undefined {
  const current = ports.session.drivingAgent()?.agent
  if (current === undefined) return undefined
  const presets = ctx.get('agentPresets') as ServiceFor | undefined
  return readPlanState(
    {
      direct: (name) => ctx.get(name),
      forAgent: (target, name) => presets?.serviceFor(target, name),
    },
    current,
  )
}

function runHostCommand(ctx: Context, ports: CommandsPorts, name: string, line: string): void {
  const current = ports.session.drivingAgent()
  const commands = commandRegistry(ctx)
  if (current === undefined) {
    ports.transcript.notice('the agent is still starting; try again in a moment')
    ports.render()
    return
  }
  if (commands === undefined || commands.find(current.agent, name) === undefined) {
    ports.transcript.notice(`unknown command: /${name} — ${helpText(ctx, ports)}`)
    ports.render()
    return
  }
  const controller = new AbortController()
  void commands
    .execute(current.agent, line, [], controller.signal)
    .then((execution) => {
      const result = execution?.result
      if (result === undefined) return
      ports.transcript.notice(
        result.kind === 'error'
          ? failureNotice(`/${name} failed`, result.text ?? 'no detail')
          : labelledNotice(`/${name}`, ` ${result.text ?? 'done'}`),
      )
      ports.render()
    })
    .catch((error: unknown) => {
      ports.transcript.notice(failureNotice(`/${name} failed`, error))
      ports.render()
    })
}

function formatStatusNotice(ports: CommandsPorts): string {
  const facts = ports.statusFacts()
  const context =
    facts.contextTokens === undefined
      ? undefined
      : `context ${formatTokens(facts.contextTokens)}${facts.contextWindow === undefined ? '' : `/${formatTokens(facts.contextWindow)}`}`
  return [
    `session ${ports.session.activeSession()}`,
    ports.transcript.viewingChild() ? undefined : `viewing ${ports.transcript.viewed()}`,
    facts.model === undefined
      ? undefined
      : `model ${facts.provider === undefined ? '' : `${facts.provider}/`}${facts.model}${facts.effort === undefined ? '' : ` (${facts.effort})`}`,
    facts.agentPreset === undefined ? undefined : `mode ${facts.agentPreset}`,
    facts.preset === undefined ? undefined : `permissions ${facts.preset}`,
    context,
    facts.uncachedInputTokens === undefined && facts.outputTokens === undefined
      ? undefined
      : `tokens in ${formatTokens(facts.uncachedInputTokens ?? 0)} out ${formatTokens(facts.outputTokens ?? 0)}`,
    `cwd ${facts.cwd}`,
  ]
    .filter((part) => part !== undefined)
    .join(' · ')
}

function runKeysCommand(ports: CommandsPorts, argument: string): void {
  const layer: ActionLayer | undefined = argument === '' ? undefined : keymapLayer(argument)
  if (argument !== '' && layer === undefined) {
    ports.transcript.notice(`unknown layer "${argument}" · ${KEYMAP_LAYERS.join(' ')}`)
    ports.render()
    return
  }
  void ports.modals.openPicker(new KeymapPicker(ports.appearance.keymap, layer), undefined, 'popup')
}

function runPromptSubmission(ports: CommandsPorts, text: string): void {
  const driven = ports.session.drivingAgent()
  if (driven === undefined) {
    ports.transcript.notice('the agent is still starting; try again in a moment')
    ports.render()
    return
  }
  if (ports.session.turnRunning()) {
    driven.steer(text)
    return
  }
  // Adopt configured defaults before opening a turn so the first request matches the footer route.
  ports.route.adoptDefault()
  void ports.staged.send(text)
}

type SubmissionHandlers = {
  readonly [K in Submission['kind']]: (
    submission: Extract<Submission, { readonly kind: K }>,
  ) => void
}

/** Build an exhaustive submission dispatcher shared by commands and chord shortcuts. */
export function createSubmissionRunner(
  ctx: Context,
  ports: CommandsPorts,
  chooseSession: () => Promise<import('@deepseek-ai/dsh-session').SessionId | undefined>,
): (submission: Submission) => void {
  const handlers: SubmissionHandlers = {
    empty: () => {},
    quit: () => ports.terminal.requestExit(0),
    'plugin-action': (s) => void ports.runPluginAction?.(s.id),
    model: (s) => ports.route.runModelCommand(s.argument),
    preset: (s) => ports.modes.runPresetCommand(s.argument),
    jobs: (s) => ports.work.runJobsCommand(s.argument),
    rename: (s) => ports.session.runRenameCommand(s.title),
    export: (s) => runExportCommand(ports, s.path),
    subagents: (s) => ports.work.runSubagentsCommand(s.argument),
    fork: (s) => ports.session.runForkCommand(s.title),
    new: (s) => ports.session.runNewCommand(s.title),
    reload: () => ports.session.runReloadCommand(),
    todo: () => {
      const work = ports.transcript.workState()
      ports.transcript.notice(describeTodos(work.todos, work.todoState))
      ports.render()
    },
    theme: (s) => ports.appearance.runThemeCommand(s.argument),
    keys: (s) => runKeysCommand(ports, s.argument),
    copy: () => runCopyCommand(ports),
    history: (s) => ports.memory.runHistoryCommand(s.argument),
    stash: (s) => {
      if (s.argument.trim() === '')
        ports.transcript.notice('usage: /stash <draft>, or ctrl+x then s to park the editor')
      else void ports.stash()?.stashEditor(s.argument)
    },
    'stash-draft': () => void ports.stash()?.stashEditor(),
    'stash-pop': (s) => void ports.stash()?.pop(s.selector),
    'stash-apply': (s) => void ports.stash()?.apply(s.selector),
    'stash-list': () => void ports.stash()?.list(String(ports.session.activeSession())),
    'stash-drop': (s) => void ports.stash()?.drop(s.selector),
    'stash-clear': () => void ports.stash()?.clear(),
    editor: () => ports.terminal.editDraft(),
    status: () => {
      ports.transcript.notice(formatStatusNotice(ports))
      ports.render()
    },
    clear: () => {
      ports.transcript.reset()
      ports.render()
    },
    undo: () => ports.staged.undo(),
    redo: () => ports.staged.redo(),
    help: () => {
      ports.transcript.notice(helpText(ctx, ports))
      ports.render()
    },
    resume: () => {
      void chooseSession()
        .then((picked) => (picked === undefined ? undefined : ports.session.switchSession(picked)))
        .catch((error: unknown) => {
          ports.transcript.notice(failureNotice('could not resume', error))
          ports.render()
        })
    },
    plan: () => {
      const active = planSelectedActive(
        readAgentPlanState(ctx, ports),
        ports.transcript.workState().planMode,
      )
      runHostCommand(ctx, ports, 'plan', planToggleLine(active))
    },
    command: (s) => runHostCommand(ctx, ports, s.name, s.line),
    prompt: (s) => runPromptSubmission(ports, s.text),
  }
  return (submission) => {
    ;(handlers[submission.kind] as (value: Submission) => void)(submission)
  }
}
