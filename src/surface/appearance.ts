import type { Context } from '@deepseek-ai/cordis'
import type { KeyId } from '@earendil-works/pi-tui'
import type { Action } from '../input/action-catalog.ts'
import { defaultKeymap, type Keymap, resolveKeymap } from '../input/actions.ts'
import { DEFAULT_PREFIX_KEYS, DEFAULT_PREFIX_WINDOW_S } from '../input/keymap.ts'
import type { KeymapRegistry } from '../keymaps.ts'
import { createDeferredNotice, type NoticeSink } from '../settings-notice.ts'
import { DEFAULT_SPACING, type Spacing } from '../spacing.ts'
import { createTheme, forwardEditorTheme, forwardMarkdownTheme, type TuiTheme } from '../theme.ts'
import { type ColourMode, detectColourMode } from '../theme-capability.ts'
import {
  defaultSettings,
  type MermaidMode,
  type TuiSettings,
  toOverrides,
} from '../theme-settings.ts'
import type { ToolDisplayTable } from '../tool-display.ts'
import { DEFAULT_VIEW_STATE, type ViewState } from '../ui/view.ts'
import {
  type AppearancePreferences,
  createAppearancePreferences,
} from './appearance-preferences.ts'
import { createThemeController, type ThemeController } from './appearance-themes.ts'
import type { Picker } from './modal-input.ts'
import type { PromptInput } from './prompt-input.ts'

/** One second in the unit a chord window is scheduled in. */
const MS_PER_SECOND = 1000

/**
 * What the appearance owner needs from the surface that composes it.
 */
export interface AppearancePorts {
  readonly pluginKeymaps?: KeymapRegistry | undefined
  readonly color: () => boolean
  readonly rowTheme: string | undefined
  readonly rowSettings: () => unknown
  readonly rowSettingsLive: boolean
  readonly notice: (message: string) => void
  readonly render: () => void
  readonly invalidateMarkdown: () => void
  readonly invalidateView: () => void
  readonly keybindings: () => Pick<PromptInput, 'installBindings' | 'disarmChord'>
  readonly openPicker: (picker: Picker) => Promise<string | undefined>
}

/**
 * The surface's appearance, rebuilt whenever the reader's settings change.
 */
export interface Appearance {
  readonly theme: TuiTheme
  readonly viewState: () => ViewState
  readonly toggleCards: () => void
  readonly toggleSubCalls: () => void
  readonly toggleReasoning: () => void
  readonly mermaidMode: () => MermaidMode
  readonly toolDisplay: () => ToolDisplayTable
  readonly spacing: () => Spacing
  readonly keymap: () => Keymap
  readonly prefixKeys: () => readonly KeyId[]
  readonly prefixWindowMs: () => number
  readonly historyEnabled: () => boolean
  readonly historyGhost: () => boolean
  readonly historyMaxEntries: () => number
  readonly openNotices: (sink: NoticeSink) => void
  readonly registerSection: () => void
  readonly createThemesHome: () => void
  readonly settingsListener: () => () => void
  readonly watchThemes: () => () => void
  readonly runThemeCommand: (argument: string) => void
}

interface MutableViewState {
  expandCards: boolean
  expandReasoning: boolean
  expandSubCalls: boolean
}

interface AppearanceState {
  current: TuiTheme
  readonly viewState: MutableViewState
  mermaidMode: MermaidMode
  toolDisplay: ToolDisplayTable
  spacing: Spacing
  prefixKeys: readonly KeyId[]
  prefixWindowMs: number
  keymap: Keymap
  historyEnabled: boolean
  historyGhost: boolean
  historyMaxEntries: number
  applyingSettings: boolean
}

function resolvePlugins(map: Keymap, catalog: readonly Action[]): Keymap {
  return resolveKeymap(
    Object.fromEntries([...map.written].map((id) => [id, map.effective[id]])),
    catalog,
  )
}

function createThemeDelegate(state: AppearanceState): TuiTheme {
  return {
    get revision() {
      return state.current.revision
    },
    get color() {
      return state.current.color
    },
    style: (token, text) => state.current.style(token, text),
    rich: (raw, options) => state.current.rich(raw, options),
    cut: (text, width, ellipsis) => state.current.cut(text, width, ellipsis),
    glyph: (token) => state.current.glyph(token),
    visible: (token) => state.current.visible(token),
    // Forwarded so markdown and editor widgets read hot-reloaded themes via one stable delegate.
    editor: forwardEditorTheme(() => state.current.editor),
    markdown: forwardMarkdownTheme(() => state.current.markdown),
  }
}

function applyDisplaySection(
  state: AppearanceState,
  section: TuiSettings,
  ports: AppearancePorts,
): void {
  state.viewState.expandSubCalls = section.subcalls === 'inline'
  state.mermaidMode = section.mermaid
  state.toolDisplay = section.tools
  state.spacing = section.spacing
  state.prefixKeys = section.prefixes
  state.prefixWindowMs = section.prefixWindow * MS_PER_SECOND
  const registry = ports.pluginKeymaps
  state.keymap =
    registry === undefined ? section.keymap : resolvePlugins(section.keymap, registry.catalog())
  ports.keybindings().installBindings()
  state.historyEnabled = section.history.enabled
  state.historyGhost = section.history.ghost
  state.historyMaxEntries = section.history.maxEntries
  ports.keybindings().disarmChord()
}

function applyAppearanceSettings(
  state: AppearanceState,
  themes: ThemeController,
  preferences: AppearancePreferences,
  ports: AppearancePorts,
  applyTheme: (section: TuiSettings) => void,
): void {
  if (state.applyingSettings) return
  state.applyingSettings = true
  try {
    const section = preferences.read()
    themes.previewTheme = undefined
    themes.reportMissingTheme(section)
    applyTheme(section)
    themes.appliedSection = section
    applyDisplaySection(state, section, ports)
  } finally {
    state.applyingSettings = false
  }
}

function subscribeAppearanceSettings(
  registry: KeymapRegistry | undefined,
  state: AppearanceState,
  preferences: AppearancePreferences,
  applySettings: () => void,
  render: () => void,
): () => void {
  const stopRegistry = registry?.observe(
    (catalog) => {
      resolvePlugins(state.keymap, catalog)
    },
    () => {
      applySettings()
      render()
    },
  )
  if (registry !== undefined) applySettings()
  const stopSettings = preferences.listen()
  return () => {
    stopRegistry?.()
    stopSettings()
  }
}

/**
 * The reader's appearance and display preferences, and the theme's lifetime.
 */
export function createAppearance(ctx: Context, ports: AppearancePorts): Appearance {
  const themeMode = (): ColourMode => (ports.color() ? detectColourMode(process.env) : 'none')
  const settingsNotice = createDeferredNotice()
  const defaults = defaultSettings()
  const state: AppearanceState = {
    current: createTheme(themeMode()),
    viewState: { ...DEFAULT_VIEW_STATE },
    mermaidMode: defaults.mermaid,
    toolDisplay: defaults.tools,
    spacing: DEFAULT_SPACING,
    prefixKeys: DEFAULT_PREFIX_KEYS,
    prefixWindowMs: DEFAULT_PREFIX_WINDOW_S * MS_PER_SECOND,
    keymap: defaultKeymap(),
    historyEnabled: false,
    historyGhost: false,
    historyMaxEntries: defaults.history.maxEntries,
    applyingSettings: false,
  }
  const restyle = (): void => {
    ports.invalidateMarkdown()
    ports.invalidateView()
    ports.render()
  }
  const applyTheme = (section: TuiSettings): void => {
    state.current = createTheme(
      themeMode(),
      toOverrides(
        { ...section, theme: themes.previewTheme ?? themes.themeName(section) },
        themes.themeLibrary,
      ),
    )
  }
  let preferences!: AppearancePreferences
  const themes = createThemeController({
    ports,
    preferences: () => preferences,
    settingsNotice,
    applyTheme,
    restyle,
  })
  const applySettings = (): void =>
    applyAppearanceSettings(state, themes, preferences, ports, applyTheme)
  preferences = createAppearancePreferences(ctx, {
    rowSettings: ports.rowSettings,
    rowSettingsLive: ports.rowSettingsLive,
    applied: () => themes.appliedSection,
    apply: applySettings,
    restyle,
    restorePreview: () => themes.showTheme(undefined),
    disableHistory: () => {
      state.historyEnabled = false
      state.historyGhost = false
    },
    notice: ports.notice,
    problem: (message) => settingsNotice.post(message),
  })
  return {
    theme: createThemeDelegate(state),
    viewState: () => state.viewState,
    toggleCards: () => {
      state.viewState.expandCards = !state.viewState.expandCards
    },
    toggleSubCalls: () => {
      state.viewState.expandSubCalls = !state.viewState.expandSubCalls
    },
    toggleReasoning: () => {
      state.viewState.expandReasoning = !state.viewState.expandReasoning
    },
    mermaidMode: () => state.mermaidMode,
    toolDisplay: () => state.toolDisplay,
    spacing: () => state.spacing,
    keymap: () => state.keymap,
    prefixKeys: () => state.prefixKeys,
    prefixWindowMs: () => state.prefixWindowMs,
    historyEnabled: () => preferences.allowsHistory('enabled', state.historyEnabled),
    historyGhost: () => preferences.allowsHistory('ghost', state.historyGhost),
    historyMaxEntries: () => state.historyMaxEntries,
    openNotices: (sink) => settingsNotice.open(sink),
    registerSection: preferences.register,
    createThemesHome: themes.createThemesHome,
    settingsListener: () =>
      subscribeAppearanceSettings(
        ports.pluginKeymaps,
        state,
        preferences,
        applySettings,
        ports.render,
      ),
    watchThemes: () => themes.watchThemeFiles(applySettings, restyle),
    runThemeCommand: (argument) =>
      themes.runThemeCommand(argument, () => state.keymap, ports.openPicker),
  }
}
