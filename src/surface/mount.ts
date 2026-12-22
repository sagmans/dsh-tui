import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ScrollView } from '@earendil-works/pi-tui'
import type { ForkEvent } from '../agent/fork.ts'
import { createSessionHistory, presetOfStoredSession } from '../agent/history.ts'
import { createPresetRoster, type PresetRoster } from '../agent/presets.ts'
import { createStatusFacts } from '../agent/status.ts'
import { describeMissingOptional, type probeComposition } from '../compat/probe.ts'
import { hasLiveRowSettings, readRowSettings, type resolveConfig } from '../config.ts'
import { describeSkillDrift } from '../install-skills.ts'
import { type KeymapRegistry, TUI_KEYMAP_SERVICE } from '../keymaps.ts'
import { createMoshiReporter, type MoshiReporter } from '../moshi.ts'
import type { PromptStash } from '../stash.ts'
import { toolDisplayFor } from '../tool-display.ts'
import { WorkDock } from '../ui/dock.ts'
import { GateInputBar } from '../ui/gate-input.ts'
import { surfaceLayout } from '../ui/layout.ts'
import { MarkdownRenderer } from '../ui/markdown.ts'
import { createMermaidTransform } from '../ui/mermaid.ts'
import { PromptBar } from '../ui/prompt.ts'
import { QueueBar } from '../ui/queue.ts'
import { StatusBar, type StatusFacts } from '../ui/status.ts'
import { TranscriptView } from '../ui/view.ts'
import { type Appearance, createAppearance } from './appearance.ts'
import { type BackgroundWork, createBackgroundWork } from './background-work.ts'
import { type Commands, createCommands } from './commands.ts'
import { reportInactivePlugins } from './inactive-plugins.ts'
import { createModalInput, type ModalInput } from './modal-input.ts'
import { createModelChoice, type ModelChoice } from './model-choice.ts'
import { createPluginActions } from './plugin-actions.ts'
import { createPresetChoice, type PresetChoice } from './preset-choice.ts'
import { createPromptInput, type PromptInput } from './prompt-input.ts'
import { createPromptMemory, type PromptMemory } from './prompt-memory.ts'
import { createSessionLifecycle, type SessionLifecycle } from './session-lifecycle.ts'
import { backHint, createSessionView, type SessionView } from './session-view.ts'
import { createStagedTurns, type StagedTurns } from './staged-turns.ts'
import { createTerminalLifecycle, type TerminalLifecycle } from './terminal-lifecycle.ts'

type ResolvedConfig = ReturnType<typeof resolveConfig>
type CompositionProbe = ReturnType<typeof probeComposition>
type PluginActions = ReturnType<typeof createPluginActions>

/** Late-bound owner bag allowing sequential composition phases to reference downstream owners cleanly. */
export interface SurfaceRefs {
  appearance?: Appearance
  promptInput?: PromptInput
  sessionView?: SessionView
  promptMemory?: PromptMemory
  pluginActions?: PluginActions
  modelChoice?: ModelChoice
  agentPresets?: PresetRoster | undefined
  presetChoice?: PresetChoice
  moshi?: MoshiReporter | undefined
  backgroundWork?: BackgroundWork
  markdown?: MarkdownRenderer
  terminalLifecycle?: TerminalLifecycle
  view?: TranscriptView
  editor?: GateInputBar
  promptBar?: PromptBar
  modalInput?: ModalInput
  stagedTurns?: StagedTurns
  stash?: PromptStash
  statusFacts?: () => StatusFacts
  sessionLifecycle?: SessionLifecycle
  commands?: Commands
}

function mounted<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`dsh-tui: ${name} accessed before surface mount`)
  return value
}

function liveSession(
  ctx: Context,
  id: SessionId,
): { snapshotEvents?: () => readonly ForkEvent[] } | undefined {
  return (
    ctx.get('sessions') as
      | { get?: (id: SessionId) => { snapshotEvents?: () => readonly ForkEvent[] } | undefined }
      | undefined
  )?.get?.(id)
}

/** Build appearance, prompt bar input, transcript view, and prompt history/stash memory owners. */
export function createCoreSurfaceOwners(
  ctx: Context,
  config: unknown,
  resolved: ResolvedConfig,
  refs: SurfaceRefs,
): void {
  const appearance = createAppearance(ctx, {
    pluginKeymaps: ctx.get(TUI_KEYMAP_SERVICE) as KeymapRegistry | undefined,
    color: () => resolved.color,
    rowTheme: resolved.theme,
    rowSettings: () => readRowSettings(config),
    rowSettingsLive: hasLiveRowSettings(config),
    notice: (message) => mounted(refs.sessionView, 'sessionView').notice(message),
    render: () => mounted(refs.terminalLifecycle, 'terminalLifecycle').tui.requestRender(),
    invalidateMarkdown: () => mounted(refs.markdown, 'markdown').invalidate(),
    invalidateView: () => mounted(refs.view, 'view').invalidate(),
    keybindings: () => mounted(refs.promptInput, 'promptInput'),
    openPicker: (picker) => mounted(refs.modalInput, 'modalInput').openPicker(picker),
  })
  const promptInput = createPromptInput(ctx, {
    keymap: appearance.keymap,
    prefixKeys: appearance.prefixKeys,
    prefixWindowMs: appearance.prefixWindowMs,
    tui: () => mounted(refs.terminalLifecycle, 'terminalLifecycle').tui,
    editor: () => mounted(refs.editor, 'editor'),
    promptBar: () => mounted(refs.promptBar, 'promptBar'),
    modalHandleKey: (data) => mounted(refs.modalInput, 'modalInput').handleKey(data),
    toggleCards: appearance.toggleCards,
    toggleSubCalls: appearance.toggleSubCalls,
    toggleReasoning: appearance.toggleReasoning,
    openEffortPicker: () => void mounted(refs.modelChoice, 'modelChoice').openEffortPicker(),
    openHistoryPicker: () => void mounted(refs.promptMemory, 'promptMemory').openHistoryPicker(),
    back: () => {
      const view = mounted(refs.sessionView, 'sessionView')
      if (view.viewingChild()) void view.showDriven()
    },
    queuedPrompts: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').queuedPrompts(),
    turnRunning: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').turnRunning(),
    viewingChild: () => mounted(refs.sessionView, 'sessionView').viewingChild(),
    interrupt: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').drivingAgent()?.interrupt(),
    notice: (message) => mounted(refs.sessionView, 'sessionView').notice(message),
    requestExit: (code) => mounted(refs.terminalLifecycle, 'terminalLifecycle').requestExit(code),
    recordPrompt: (text) => mounted(refs.promptMemory, 'promptMemory').record(text),
    runSubmission: (submission) => mounted(refs.commands, 'commands').runSubmission(submission),
    drivenAgent: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').drivingAgent()?.agent,
    registeredCommands: (target) => mounted(refs.commands, 'commands').registeredCommands(target),
  })
  refs.appearance = appearance
  refs.promptInput = promptInput
  appearance.registerSection()
  const sessionView = createSessionView(ctx, {
    initialSession: resolved.sessionId,
    drivenSession: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').activeSession(),
    stagedCutoff: () => mounted(refs.stagedTurns, 'stagedTurns').stagedCutoff(),
    agentScope: (id) => ctx.agents?.get(id),
    liveEvents: (id) => liveSession(ctx, id)?.snapshotEvents?.(),
    render: () => mounted(refs.terminalLifecycle, 'terminalLifecycle').tui.requestRender(),
  })
  refs.sessionView = sessionView
  const promptMemory = createPromptMemory({
    historyEnabled: appearance.historyEnabled,
    historyGhost: appearance.historyGhost,
    historyMaxEntries: appearance.historyMaxEntries,
    stashScope: resolved.stashScope,
    theme: appearance.theme,
    keymap: appearance.keymap,
    notice: (message) => sessionView.notice(message),
    render: () => mounted(refs.terminalLifecycle, 'terminalLifecycle').tui.requestRender(),
    editorText: () => mounted(refs.editor, 'editor').getExpandedText(),
    setEditorText: (text) => {
      mounted(refs.editor, 'editor').setText(text)
      mounted(refs.terminalLifecycle, 'terminalLifecycle').tui.requestRender()
    },
    editorAvailable: () =>
      !mounted(refs.promptBar, 'promptBar').isBorrowed() &&
      !mounted(refs.terminalLifecycle, 'terminalLifecycle').handedOver(),
    activeSession: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').activeSession(),
    openPicker: (picker) => mounted(refs.modalInput, 'modalInput').openPicker(picker),
  })
  refs.promptMemory = promptMemory
}

/** Build addon, route, preset, background work, markdown, and terminal lifecycle owners. */
export function createDomainSurfaceOwners(
  ctx: Context,
  resolved: ResolvedConfig,
  appExit: (code: number) => void,
  refs: SurfaceRefs,
): void {
  const appearance = mounted(refs.appearance, 'appearance')
  const sessionView = mounted(refs.sessionView, 'sessionView')
  const pluginActions = createPluginActions(ctx, {
    statusFacts: () => mounted(refs.statusFacts, 'statusFacts')(),
    keymap: appearance.keymap,
    openPicker: (picker) => mounted(refs.modalInput, 'modalInput').openPicker(picker),
    notice: (message) => sessionView.notice(message),
    screenOnlyNotice: sessionView.screenOnlyNotice,
    render: () => mounted(refs.terminalLifecycle, 'terminalLifecycle').tui.requestRender(),
  })
  const modelChoice = createModelChoice(ctx, {
    afterEffort: pluginActions.afterEffort,
    statusFacts: () => mounted(refs.statusFacts, 'statusFacts')(),
    drivingAgent: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').drivingAgent(),
    keymap: appearance.keymap,
    openPicker: (picker) => mounted(refs.modalInput, 'modalInput').openPicker(picker),
    notice: (message) => sessionView.notice(message),
    render: () => mounted(refs.terminalLifecycle, 'terminalLifecycle').tui.requestRender(),
  })
  const agentPresets = createPresetRoster(ctx)
  const presetChoice = createPresetChoice({
    agentPresets,
    requestedPreset: resolved.preset,
    storedPreset: async (id) => {
      const history = createSessionHistory(ctx)
      return history === undefined ? undefined : await presetOfStoredSession(history, id)
    },
    livePreset: (id) => agentPresets?.current(liveSession(ctx, id)),
    drivingAgent: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').drivingAgent(),
    keymap: appearance.keymap,
    openPicker: (picker) => mounted(refs.modalInput, 'modalInput').openPicker(picker),
    notice: (message) => sessionView.notice(message),
    render: () => mounted(refs.terminalLifecycle, 'terminalLifecycle').tui.requestRender(),
    returnToDrivenSession: async () => {
      if (sessionView.viewingChild())
        await sessionView.show(mounted(refs.sessionLifecycle, 'sessionLifecycle').activeSession())
    },
  })
  const moshi = createMoshiReporter()
  const backgroundWork = createBackgroundWork(ctx, {
    drivingAgent: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').drivingAgent(),
    activeSession: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').activeSession(),
    notice: (text) => sessionView.notice(text),
    marker: (text) => sessionView.marker(text),
    render: () => mounted(refs.terminalLifecycle, 'terminalLifecycle').tui.requestRender(),
    navigate: (id) => void sessionView.show(SessionId(id)),
    backgroundChanged: (running) => {
      mounted(refs.terminalLifecycle, 'terminalLifecycle').herdr.background(running)
      moshi?.background(running)
    },
  })
  const markdown = new MarkdownRenderer(
    appearance.theme.markdown,
    createMermaidTransform({ theme: appearance.theme, mode: () => appearance.mermaidMode() }),
  )
  const terminalLifecycle = createTerminalLifecycle(
    ctx,
    {
      reportFrameError: (error) => sessionView.reportError(error),
      notice: (message) => sessionView.notice(message),
      copyRows: () => mounted(refs.view, 'view').copyRows(),
      activeSession: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').activeSession(),
      sessionOpened: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').sessionOpened(),
      turnRunning: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').turnRunning(),
      stopClock: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').stopClock(),
      exit: (code) => {
        moshi?.dispose()
        appExit(code)
      },
      draftText: () => mounted(refs.editor, 'editor').getExpandedText(),
      draftBorrowed: () => mounted(refs.promptBar, 'promptBar').isBorrowed(),
      holdDraft: (text) => mounted(refs.promptBar, 'promptBar').replaceHeld(text),
      writeDraft: (text) => mounted(refs.editor, 'editor').setText(text),
    },
    resolved.cursorMode,
  )
  refs.pluginActions = pluginActions
  refs.modelChoice = modelChoice
  refs.agentPresets = agentPresets
  refs.presetChoice = presetChoice
  refs.moshi = moshi
  refs.backgroundWork = backgroundWork
  refs.markdown = markdown
  refs.terminalLifecycle = terminalLifecycle
}

/** Construct UI view, modal input handler, and staged-turn controller. */
function createViewsAndModals(ctx: Context, refs: SurfaceRefs): void {
  const appearance = mounted(refs.appearance, 'appearance')
  const promptInput = mounted(refs.promptInput, 'promptInput')
  const promptMemory = mounted(refs.promptMemory, 'promptMemory')
  const sessionView = mounted(refs.sessionView, 'sessionView')
  const terminalLifecycle = mounted(refs.terminalLifecycle, 'terminalLifecycle')
  const { terminal, tui, herdr, disposers } = terminalLifecycle
  const view = new TranscriptView(
    sessionView.model,
    appearance.theme,
    mounted(refs.markdown, 'markdown'),
    {
      state: appearance.viewState,
      gate: () => mounted(refs.modalInput, 'modalInput').gateCard(),
      picker: () => mounted(refs.modalInput, 'modalInput').pickerCard(),
      keys: appearance.keymap,
      toolDisplay: (tool) => toolDisplayFor(appearance.toolDisplay(), tool),
      spacing: appearance.spacing,
    },
  )
  promptInput.installBindings()
  const editor = new GateInputBar(
    tui,
    appearance.theme.editor,
    appearance.keymap,
    promptMemory.ghostBrush,
    tui.cursor,
  )
  const promptBar = new PromptBar(editor)
  const modalInput = createModalInput(ctx, {
    herdr,
    moshi: refs.moshi,
    editor,
    tui,
    terminal,
    theme: appearance.theme,
    keymap: appearance.keymap,
    promptBar,
    refreshCompletion: () => promptInput.applyCompletion(),
    activeSession: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').activeSession(),
  })
  disposers.push(sessionView.clearPresentScope)
  refs.view = view
  refs.editor = editor
  refs.promptBar = promptBar
  refs.modalInput = modalInput
  refs.stagedTurns = createStagedTurns({
    viewingChild: () => sessionView.viewingChild(),
    activeSession: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').activeSession(),
    sessionEvents: (id) => sessionView.sessionEvents(id),
    resetTranscript: () => sessionView.reset(),
    foldTranscript: (id, cutoff) => sessionView.fold(id, cutoff),
    drivingAgent: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').drivingAgent(),
    disposeOutgoing: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').disposeOutgoing(),
    openSession: (id, resume, fork) =>
      mounted(refs.sessionLifecycle, 'sessionLifecycle').openAgent(id, resume, fork),
    queuedPrompts: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').queuedPrompts(),
    canPark: () => refs.stash !== undefined,
    parkPrompt: (text) => refs.stash?.stashEditor(text) ?? Promise.resolve(),
    turnRunning: () => mounted(refs.sessionLifecycle, 'sessionLifecycle').turnRunning(),
    draft: () => editor.getExpandedText(),
    writeDraft: (text) => editor.setText(text),
    notice: (message) => sessionView.notice(message),
    render: () => tui.requestRender(),
  })
}

/** Construct UI components, modal handler, staged turns, and active session lifecycle. */
export function createViewsAndSession(
  ctx: Context,
  resolved: ResolvedConfig,
  refs: SurfaceRefs,
): void {
  createViewsAndModals(ctx, refs)
  const promptInput = mounted(refs.promptInput, 'promptInput')
  const promptMemory = mounted(refs.promptMemory, 'promptMemory')
  const sessionView = mounted(refs.sessionView, 'sessionView')
  const stagedTurns = mounted(refs.stagedTurns, 'stagedTurns')
  const terminalLifecycle = mounted(refs.terminalLifecycle, 'terminalLifecycle')
  const modelChoice = mounted(refs.modelChoice, 'modelChoice')
  const presetChoice = mounted(refs.presetChoice, 'presetChoice')
  const backgroundWork = mounted(refs.backgroundWork, 'backgroundWork')
  const { tui, herdr, disposers, writeTerminal, exited } = terminalLifecycle
  refs.sessionLifecycle = createSessionLifecycle(ctx, {
    initialSession: resolved.sessionId,
    model: resolved.model,
    provider: resolved.provider,
    bell: resolved.bell,
    presetFor: (id, resume, fork) => presetChoice.presetFor(id, resume, fork),
    installModelChoice: (agentCtx) => modelChoice.setup(agentCtx),
    mountPreset: async (agentCtx, preset) => {
      await refs.agentPresets?.mount(agentCtx, preset)
    },
    liveSession: (id) => liveSession(ctx, id),
    installCompletion: () => promptInput.installCompletion(),
    sessionEvents: (id) => sessionView.sessionEvents(id),
    setViewed: (id) => sessionView.setViewed(id),
    setPresentScope: (scope) => sessionView.setPresentScope(scope),
    clearPresentScope: sessionView.clearPresentScope,
    resetTranscript: () => sessionView.reset(),
    replay: (id) => sessionView.replay(id),
    fold: (id) => sessionView.fold(id),
    notice: (message) => sessionView.notice(message),
    render: () => tui.requestRender(),
    promptMemorySessionOpened: () => promptMemory.sessionOpened(),
    stagedSessionOpened: (id) => stagedTurns.sessionOpened(id),
    turnSettled: () => stagedTurns.turnSettled(),
    acceptCatalog: (info) => backgroundWork.acceptCatalog(info),
    resetRoster: () => backgroundWork.resetRoster(),
    refreshJobs: () => backgroundWork.refresh(),
    liveDurations: () => backgroundWork.running() || sessionView.model.hasLiveTiming(),
    herdr,
    moshi: refs.moshi,
    writeTerminal,
    exiting: exited,
    disposers,
  })
}

/** Mount widget layout, wire slash commands, subscribe disposers, and boot the active session. */
export function mountSurfaceCommandsAndListeners(
  ctx: Context,
  resolved: ResolvedConfig,
  probe: CompositionProbe,
  refs: SurfaceRefs,
): Commands {
  const appearance = mounted(refs.appearance, 'appearance')
  const promptInput = mounted(refs.promptInput, 'promptInput')
  const sessionView = mounted(refs.sessionView, 'sessionView')
  const promptMemory = mounted(refs.promptMemory, 'promptMemory')
  const backgroundWork = mounted(refs.backgroundWork, 'backgroundWork')
  const terminalLifecycle = mounted(refs.terminalLifecycle, 'terminalLifecycle')
  const sessionLifecycle = mounted(refs.sessionLifecycle, 'sessionLifecycle')
  const modalInput = mounted(refs.modalInput, 'modalInput')
  const view = mounted(refs.view, 'view')
  const editor = mounted(refs.editor, 'editor')
  const promptBar = mounted(refs.promptBar, 'promptBar')
  const statusFacts = createStatusFacts(ctx, {
    routeHints: (route) => ctx.get(TUI_KEYMAP_SERVICE)?.routeHints(route) ?? [],
    sessionId: () => sessionLifecycle.activeSession(),
    activity: () => sessionLifecycle.activity(),
    override: () => mounted(refs.modelChoice, 'modelChoice').current(),
    home: process.env.HOME,
    chord: () => promptInput.chordHint(),
    back: () => (sessionView.viewingChild() ? backHint(appearance.keymap()) : undefined),
    stash: () => refs.stash?.entryCount,
  })
  refs.statusFacts = statusFacts
  const { tui, disposers } = terminalLifecycle
  disposers.push(() => promptInput.disarmChord())
  disposers.push(terminalLifecycle.signalShutdown())
  tui.setLayoutRoot(
    surfaceLayout(
      {
        transcript: new ScrollView(view, { follow: 'end', primary: true, overscroll: 'chain' }),
        dock: new WorkDock(
          () => sessionView.workState(),
          appearance.theme,
          () => backgroundWork.jobs(),
          () => backgroundWork.roster.list(),
          (id) => void sessionView.show(SessionId(id)),
        ),
        queue: new QueueBar(() => sessionLifecycle.queuedPrompts(), appearance.theme),
        prompt: promptBar,
        status: new StatusBar(statusFacts, appearance.theme),
      },
      () => appearance.spacing().padding,
    ),
  )
  tui.setFocus(editor)
  disposers.push(promptInput.inputListener())
  refs.stash = promptMemory.buildStash()
  const commands = createCommands(ctx, {
    runPluginAction: mounted(refs.pluginActions, 'pluginActions').run,
    launch: {
      sessionId: resolved.sessionId,
      resume: resolved.resume,
      resumePicker: resolved.resumePicker,
    },
    preset: resolved.preset,
    presetRoster: refs.agentPresets,
    missingOptional: () => describeMissingOptional(probe),
    skillDrift: () => describeSkillDrift(),
    session: sessionLifecycle,
    transcript: sessionView,
    route: mounted(refs.modelChoice, 'modelChoice'),
    modes: mounted(refs.presetChoice, 'presetChoice'),
    work: backgroundWork,
    staged: mounted(refs.stagedTurns, 'stagedTurns'),
    memory: promptMemory,
    appearance,
    terminal: terminalLifecycle,
    modals: modalInput,
    statusFacts: () => statusFacts(),
    stash: () => refs.stash,
    render: () => tui.requestRender(),
  })
  refs.commands = commands
  promptInput.attachSubmit()
  disposers.push(
    ctx.on('session/event', (session, event) => {
      sessionLifecycle.observe(session, event)
      sessionView.observe(session.id, event)
    }),
  )
  disposers.push(...sessionLifecycle.driverListeners())
  disposers.push(...backgroundWork.subagentListeners())
  disposers.push(...modalInput.requestListeners())
  disposers.push(...promptInput.commandListeners())
  disposers.push(backgroundWork.watchJobs())
  disposers.push(...sessionView.agentListeners())
  disposers.push(appearance.settingsListener())
  appearance.createThemesHome()
  disposers.push(appearance.watchThemes())
  disposers.push(() => refs.moshi?.dispose())
  disposers.push(reportInactivePlugins(ctx, sessionView.screenOnlyNotice))
  return commands
}
