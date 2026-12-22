import type { Keymap } from '../input/actions.ts'
import type { DeferredNotice } from '../settings-notice.ts'
import { renderThemeTable } from '../theme-command.ts'
import {
  builtinNames,
  builtinThemesDir,
  DEFAULT_THEME,
  ensureThemesHome,
  exportTheme,
  loadThemes,
  type ThemeLibrary,
  themesHomeDir,
  watchThemes,
} from '../theme-files.ts'
import { type TuiSettings, toOverrides } from '../theme-settings.ts'
import { ThemePicker } from '../ui/theme-picker.ts'
import type { AppearancePorts } from './appearance.ts'
import type { AppearancePreferences } from './appearance-preferences.ts'

/** Shared theme library, preview, and settings notice state for the appearance owner. */
export interface ThemeController {
  readonly themesHome: string
  themeLibrary: ThemeLibrary
  appliedSection: TuiSettings | undefined
  previewTheme: string | undefined
  reportedThemes: Set<string>
  readonly themeName: (section: TuiSettings) => string | undefined
  readonly showTheme: (name: string | undefined) => void
  readonly reportMissingTheme: (section: TuiSettings) => void
  readonly createThemesHome: () => void
  readonly watchThemeFiles: (applySettings: () => void, restyle: () => void) => () => void
  readonly runThemeCommand: (
    argument: string,
    keymap: () => Keymap,
    openPicker: AppearancePorts['openPicker'],
  ) => void
}

function reportThemeProblems(state: ThemeController, settingsNotice: DeferredNotice): void {
  const problems = state.themeLibrary.problems()
  for (const problem of problems) {
    if (!state.reportedThemes.has(problem)) settingsNotice.post(problem)
  }
  state.reportedThemes = new Set(problems)
}

async function openThemePicker(
  state: ThemeController,
  ports: AppearancePorts,
  preferences: AppearancePreferences,
  keymap: () => Keymap,
): Promise<void> {
  const picked = await ports.openPicker(
    new ThemePicker(
      () => state.themeLibrary,
      () =>
        state.appliedSection === undefined ? ports.rowTheme : state.themeName(state.appliedSection),
      keymap,
      (theme) => state.showTheme(theme?.name),
    ),
  )
  if (picked === undefined) {
    state.showTheme(undefined)
    return
  }
  preferences.chooseTheme(picked)
}

function handleThemeTokensCommand(
  state: ThemeController,
  ports: AppearancePorts,
  preferences: AppearancePreferences,
): void {
  const section = state.appliedSection ?? preferences.read()
  const table = renderThemeTable(
    toOverrides(
      { ...section, theme: state.previewTheme ?? state.themeName(section) },
      state.themeLibrary,
    ),
    state.themeLibrary,
    preferences.home(),
  )
  for (const line of table) ports.notice(line)
  ports.render()
}

function handleThemeExportCommand(
  state: ThemeController,
  ports: AppearancePorts,
  chosen: string,
): void {
  if (chosen === '') {
    ports.notice(`theme export · which built-in? ${builtinNames(state.themeLibrary).join(' · ')}`)
    ports.render()
    return
  }
  const outcome = exportTheme(state.themeLibrary, chosen)
  if (outcome.ok) {
    state.themeLibrary = loadThemes(state.themesHome, builtinThemesDir())
    ports.notice(
      `theme · exported ${chosen} to ${outcome.path} · /theme ${outcome.select} applies it`,
    )
  } else {
    ports.notice(outcome.problem)
  }
  ports.render()
}

/** Create theme catalog, preview tracking, and `/theme` command handling for the surface. */
export function createThemeController(deps: {
  readonly ports: AppearancePorts
  readonly preferences: () => AppearancePreferences
  readonly settingsNotice: DeferredNotice
  readonly applyTheme: (section: TuiSettings) => void
  readonly restyle: () => void
}): ThemeController {
  const themesHome = themesHomeDir()
  const state: ThemeController = {
    themesHome,
    themeLibrary: loadThemes(themesHome, builtinThemesDir()),
    appliedSection: undefined,
    previewTheme: undefined,
    reportedThemes: new Set<string>(),
    themeName: (section) =>
      section.theme ?? (deps.preferences().configBacked() ? undefined : deps.ports.rowTheme),
    showTheme: (name) => {
      state.previewTheme = name
      if (state.appliedSection === undefined) return
      deps.applyTheme(state.appliedSection)
      deps.restyle()
    },
    reportMissingTheme: (section) => {
      const name = state.themeName(section)
      if (name === undefined || state.themeLibrary.get(name) !== undefined) return
      deps.settingsNotice.post(
        `dsh-tui theme "${name}" is not a theme · themes: ${state.themeLibrary.names().join(' · ')} · the default, ${DEFAULT_THEME}, is drawn instead`,
      )
    },
    createThemesHome: () => {
      for (const problem of ensureThemesHome(themesHome)) deps.settingsNotice.post(problem)
      reportThemeProblems(state, deps.settingsNotice)
    },
    watchThemeFiles: (applySettings, restyle) =>
      watchThemes(
        themesHome,
        () => {
          state.themeLibrary = loadThemes(themesHome, builtinThemesDir())
          reportThemeProblems(state, deps.settingsNotice)
          applySettings()
          restyle()
        },
        (text) => deps.settingsNotice.post(text),
      ),
    runThemeCommand: (argument, keymap) => {
      if (argument === '') {
        void openThemePicker(state, deps.ports, deps.preferences(), keymap)
        return
      }
      const [head = '', ...rest] = argument.split(/\s+/u)
      if (head === 'tokens') {
        handleThemeTokensCommand(state, deps.ports, deps.preferences())
        return
      }
      if (head === 'export') {
        handleThemeExportCommand(state, deps.ports, rest.join(' ').trim())
        return
      }
      if (state.themeLibrary.get(head) === undefined) {
        deps.ports.notice(
          `unknown theme "${head}" · themes: ${state.themeLibrary.names().join(' · ')}`,
        )
        deps.ports.render()
        return
      }
      deps.preferences().chooseTheme(head)
    },
  }
  return state
}
