import type { Context } from '@deepseek-ai/cordis'
import { openSection, type SectionScope } from '../compat/section.ts'
import type { PreferenceHome } from '../theme-command.ts'
import { asRecord } from '../theme-schema.ts'
import {
  readScope,
  settingsProblemMessage,
  TUI_SETTINGS_NAMESPACE,
  type TuiSettings,
  TuiSettingsSchema,
} from '../theme-settings.ts'

const WRITE_UNSUPPORTED = 'the settings service cannot write the section; the patch was not applied'

/** The painter keeps applied state; this owner only coordinates its durable preference source. */
export interface AppearancePreferencePorts {
  readonly rowSettings: () => unknown
  readonly rowSettingsLive: boolean
  readonly applied: () => TuiSettings | undefined
  readonly apply: () => void
  readonly restyle: () => void
  readonly restorePreview: () => void
  readonly disableHistory: () => void
  readonly notice: (message: string) => void
  readonly problem: (message: string) => void
}

/** Preference ownership stays independent of theme files, rendering, and picker state. */
export interface AppearancePreferences {
  readonly read: () => TuiSettings
  readonly configBacked: () => boolean
  /** Where a write lands, so a reader can be told which file to edit. */
  readonly home: () => PreferenceHome
  readonly chooseTheme: (name: string) => void
  readonly allowsHistory: (field: 'enabled' | 'ghost', applied: boolean) => boolean
  readonly register: () => void
  readonly listen: () => () => void
}

interface PreferenceState {
  configBacked: boolean
  home: PreferenceHome
  activeScope: SectionScope | undefined
  privacyRevision: number | undefined
  hadUser: boolean
  blocked: { enabled: boolean; ghost: boolean }
  readSection: () => TuiSettings
  chooseTheme: (name: string) => void
}

function observeRawPrivacy(state: PreferenceState): void {
  try {
    const user = state.activeScope?.readUser()
    if (user === undefined) return
    if (user.revision !== state.privacyRevision) {
      state.privacyRevision = user.revision
      state.hadUser = false
      state.blocked = { enabled: false, ghost: false }
    }
    if (user.value === undefined && state.hadUser) state.blocked = { enabled: true, ghost: true }
    state.hadUser ||= user.value !== undefined
    const section = asRecord(user.value)
    const history = asRecord(section?.history)
    if (
      (user.value !== undefined && section === undefined) ||
      (section?.history !== undefined && history === undefined)
    ) {
      state.blocked = { enabled: true, ghost: true }
    } else {
      if (history?.enabled !== undefined && history.enabled !== true) state.blocked.enabled = true
      if (history?.ghost !== undefined && history.ghost !== true) state.blocked.ghost = true
    }
  } catch {
    // Unreadable raw preferences cannot authorize recording or suggestions.
    state.blocked = { enabled: true, ghost: true }
  }
}

function homeForScope(scope: SectionScope): PreferenceHome {
  if (scope.kind === 'unsupported') return { kind: 'unknown' }
  if (scope.kind !== 'config') return { kind: 'section' }
  return scope.document === undefined
    ? { kind: 'unknown' }
    : { kind: 'document', path: scope.document }
}

function readScopedSettings(scope: SectionScope, ports: AppearancePreferencePorts): TuiSettings {
  return readScope(
    {
      get: () => {
        const raw = scope.get()
        if (scope.kind !== 'config') return raw
        const record = asRecord(raw)
        if (record === undefined) return raw
        const history = asRecord(record.history)
        if (record.history !== undefined && history === undefined) return raw
        return {
          ...record,
          history: {
            ...history,
            enabled: history?.enabled === undefined ? false : history.enabled,
            ghost: history?.ghost === undefined ? false : history.ghost,
          },
        }
      },
    },
    ports.problem,
    ports.applied(),
  )
}

function attachPreferencesScope(
  settingsCtx: { readonly settings: Parameters<typeof openSection>[0] } & Context,
  ports: AppearancePreferencePorts,
  configNamespace: string | undefined,
  state: PreferenceState,
): void {
  let scope: SectionScope
  try {
    scope = openSection(settingsCtx.settings, {
      owner: settingsCtx,
      ns: TUI_SETTINGS_NAMESPACE,
      schema: TuiSettingsSchema,
      entry: ports.rowSettings(),
      config: { ns: configNamespace, get: ports.rowSettings, live: ports.rowSettingsLive },
      onChange: () => {
        ports.apply()
        ports.restyle()
      },
    })
  } catch (error) {
    ports.disableHistory()
    ports.problem(
      `${settingsProblemMessage(error)} · prompt history stays off until the section parses`,
    )
    return
  }
  state.activeScope = scope
  state.home = homeForScope(scope)
  state.privacyRevision = undefined
  state.hadUser = false
  state.blocked = { enabled: false, ghost: false }
  state.configBacked = scope.kind === 'config'
  state.readSection = () => readScopedSettings(scope, ports)
  state.chooseTheme = (name) => {
    void scope.update({ theme: name }).then(
      () => {
        ports.apply()
        ports.restyle()
        ports.notice(`theme · ${name} · written to the settings document`)
      },
      (error: unknown) => {
        ports.restorePreview()
        ports.problem(settingsProblemMessage(error))
      },
    )
  }
  ports.apply()
}

/** Keep attachment, persistence, and notifications on the same checked settings source. */
export function createAppearancePreferences(
  ctx: Context,
  ports: AppearancePreferencePorts,
): AppearancePreferences {
  const configNamespace = (ctx.fiber as { entry?: { options: { id?: string } } }).entry?.options.id
  const state: PreferenceState = {
    configBacked: false,
    home: { kind: 'unknown' },
    activeScope: undefined,
    privacyRevision: undefined,
    hadUser: false,
    blocked: { enabled: false, ghost: false },
    readSection: () => {
      const row = readScope({ get: ports.rowSettings }, ports.problem)
      // Until a supported owner reads preferences, absence cannot authorize history.
      return { ...row, history: { ...row.history, enabled: false, ghost: false } }
    },
    chooseTheme: () => {
      ports.restorePreview()
      ports.problem(WRITE_UNSUPPORTED)
    },
  }
  return {
    read: () => {
      const section = state.readSection()
      observeRawPrivacy(state)
      return section
    },
    configBacked: () => state.configBacked,
    home: () => state.home,
    chooseTheme: (name) => state.chooseTheme(name),
    allowsHistory: (field, applied) => {
      observeRawPrivacy(state)
      return applied && !state.blocked[field]
    },
    register: () => {
      // Row appearance must exist before prompt memory even when Cordis defers attachment.
      ports.apply()
      ctx.inject(['settings'], (settingsCtx) =>
        attachPreferencesScope(settingsCtx, ports, configNamespace, state),
      )
    },
    listen: () => {
      const changed = (ns: unknown): void => {
        if (String(ns) !== TUI_SETTINGS_NAMESPACE && String(ns) !== configNamespace) return
        ports.apply()
        ports.restyle()
      }
      const stop = ctx.on('settings/document-updated', changed)
      return () => {
        stop()
      }
    },
  }
}
