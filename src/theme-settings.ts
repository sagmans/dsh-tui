/**
 * Keep harness registration and strict reads together so schema fills do not become appearance overrides.
 * Rejected reads retain the last-good appearance and salvage readable privacy opt-outs before resolving theme layers.
 */

import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import type { KeyId } from '@earendil-works/pi-tui'
import { DEFAULT_MAX_ENTRIES, MAX_ENTRIES_LIMIT } from './agent/prompt-history.ts'
import { failureNotice } from './failure-notice.ts'
import {
  defaultKeymap,
  type KeyListValue,
  type Keymap,
  keysFor,
  resolveKeymap,
} from './input/actions.ts'
import { DEFAULT_PREFIX_KEYS, DEFAULT_PREFIX_WINDOW_S } from './input/keymap.ts'
import { KeymapSectionSchema } from './input/keymap-settings.ts'
import { DEFAULT_SPACING, parseSpacing, type Spacing } from './spacing.ts'
import { DEFAULT_PALETTE } from './theme-defaults.ts'
import { DEFAULT_THEME, type LoadedTheme, type ThemeLibrary } from './theme-files.ts'
import { asRecord, PaletteSchema, TokensSchema } from './theme-schema.ts'
import {
  parseTools,
  rejectUnknownKeys,
  TUI_SETTINGS_NAMESPACE,
  writtenKeysOf,
  writtenPaletteOf,
  writtenTokensOf,
} from './theme-settings-validation.ts'
import type { PaletteName, StyleSpec, ThemedSpecs, TuiToken } from './theme-tokens.ts'
import { type ToolDisplayTable, toolDisplayTable } from './tool-display.ts'

/** Settings namespace owned by the terminal surface. */
export { TUI_SETTINGS_NAMESPACE }

/** How nested PTC calls draw: nothing beyond the card, or one indented line per dispatched call. */
type SubCallDisplay = 'collapsed' | 'inline'

/** The values the `subcalls` key accepts, declared once for the schema and the refusal message. */
const SUBCALL_DISPLAYS = ['collapsed', 'inline'] as const

/**
 * The shipped display: a program's calls stay behind its card until asked for.
 *
 * A program can dispatch hundreds of calls, and a reader who meets one for the
 * first time met a wall of lines rather than the answer; the rows are one click
 * on the card's header, or the nested-calls key, away.
 */
const DEFAULT_SUBCALL_DISPLAY: SubCallDisplay = 'collapsed'

/** Separate diagram timing from styling so readers can choose live drawings, settled drawings, or the original source fence. */
const MERMAID_MODES = ['off', 'final', 'streaming'] as const
export type MermaidMode = (typeof MERMAID_MODES)[number]

/** Make diagrams part of the arriving answer; readers can choose final for settled drawings instead. */
const DEFAULT_MERMAID_MODE: MermaidMode = 'streaming'

/** Longest chord window a reader may ask for, so a typo cannot arm one for an hour. */
const MAX_PREFIX_WINDOW_S = 60

/**
 * Keep cross-session recall and completion available without retyping prompts on legacy section providers.
 * Config-backed scopes require explicit opt-in so pending or failed legacy imports cannot silently enable either feature.
 */
const DEFAULT_HISTORY_ENABLED = true
const DEFAULT_HISTORY_GHOST = true

/** Live Config reuses this limit, so both surfaces refuse the same history sizes. */
export const HistoryMaxEntriesSchema = z
  .number()
  .min(1)
  .max(MAX_ENTRIES_LIMIT)
  .default(DEFAULT_MAX_ENTRIES)

/**
 * The prompt-history affordances.
 *
 * Grouped under one key because they are tuned together: a reader who wants no
 * ghost still keeps reverse search, and one who wants neither stops the store.
 */
const HistorySchema = z.object({
  enabled: z.boolean().default(DEFAULT_HISTORY_ENABLED),
  ghost: z.boolean().default(DEFAULT_HISTORY_GHOST),
  maxEntries: HistoryMaxEntriesSchema,
})

const SECTION_FIELDS = {
  // No default even though the surface draws one, for the same reason `prefix`
  // has none: a registration fills every declared field, and a fill-in here would
  // hand back a choice the reader never made, which the next save would then write
  // into their document as if they had. Which theme answers an unnamed section is
  // the library's question, asked where the name is looked up. A free string
  // rather than an enumerated union, also for the same reason as `prefix`: the
  // names are files the reader owns, and one appears the moment they save it —
  // which no schema compiled into this build can enumerate. A name nothing answers
  // to is refused where the names that do answer can actually be listed.
  theme: z.string(),
  palette: PaletteSchema.default({}),
  tokens: TokensSchema.default({}),
  subcalls: z.union([...SUBCALL_DISPLAYS]).default(DEFAULT_SUBCALL_DISPLAY),
  mermaid: z.union([...MERMAID_MODES]).default(DEFAULT_MERMAID_MODE),
  // A free string rather than an enumerated union: the keymap module owns which
  // keys exist, and its refusal is the message a reader can act on.
  //
  // No default, unlike the fields around it: a registration fills every declared
  // field, so a default here would hand back the old spelling as written and the
  // reader's own keys.chord.prefix would read as a second spelling of it.
  prefix: z.string(),
  prefixWindow: z.number().min(0).max(MAX_PREFIX_WINDOW_S).default(DEFAULT_PREFIX_WINDOW_S),
  keys: KeymapSectionSchema.default({}),
  history: HistorySchema.default({
    enabled: DEFAULT_HISTORY_ENABLED,
    ghost: DEFAULT_HISTORY_GHOST,
    maxEntries: DEFAULT_MAX_ENTRIES,
  }),
  // Declared so a registered scope keeps the block when the document is saved,
  // but validated by hand below: its keys are tool names, which no closed shape
  // can enumerate, and schemastery's `dict` accepts every one of them.
  tools: z.any(),
  // Declared for the same reason `tools` is, and validated by hand below: the block
  // is a mapping of counts whose fields are spelled out where the refusal is.
  spacing: z.any(),
}

const SECTION = z.object(SECTION_FIELDS)

/**
 * The schema the harness registers.
 *
 * Exported alongside the parser because registration needs a real schemastery
 * schema, while reading needs the unknown-token check that a schemastery object
 * cannot express.
 */
export const TuiSettingsSchema = SECTION

/** Live Config mirrors these fields; sharing the record keeps the two field lists identical. */
export const TuiSettingsFields = SECTION_FIELDS

/** What the schema hands back: every field filled, so validation can see a whole section. */
interface ParsedSection {
  theme: string | undefined
  palette: Record<PaletteName, string>
  tokens: Record<string, StyleSpec>
  subcalls: SubCallDisplay
  mermaid: MermaidMode
  prefix: string
  prefixWindow: number
  keys: Record<string, KeyListValue>
  history: HistorySettings
}

/** The reader-facing shape of the `dsh-tui:` section. */
function parseSettings(raw: unknown): TuiSettings {
  const record = asRecord(raw)
  if (record === undefined) throw new Error('dsh-tui settings must be a mapping')
  rejectUnknownKeys(raw)
  // Schema normalization must not mutate the immutable section borrowed from SettingsForms.
  const section = structuredClone(record)
  if (section.history !== undefined && asRecord(section.history) === undefined)
    throw new Error('history must be a mapping')
  const parsed = SECTION(section) as unknown as ParsedSection
  const palette = writtenPaletteOf(section, parsed.palette)
  const tokens = writtenTokensOf(section, parsed.tokens)
  const overrides = writtenKeysOf(section, parsed)
  // Validated here rather than in the schema because every refusal depends on
  // the catalog and on the layers the map already claims, which a schema cannot see.
  const keymap = resolveKeymap(overrides)
  return {
    theme: parsed.theme,
    palette: palette as Readonly<Partial<Record<PaletteName, string>>>,
    tokens: tokens as Readonly<Partial<Record<TuiToken, StyleSpec>>>,
    subcalls: parsed.subcalls,
    tools: toolDisplayTable(parseTools(section.tools)),
    spacing: parseSpacing(section.spacing),
    mermaid: parsed.mermaid,
    prefixes: keysFor(keymap, 'chord.prefix'),
    prefixWindow: parsed.prefixWindow,
    keymap,
    history: parsed.history,
  }
}

/** The prompt-history affordances and the size the reader allows. */
interface HistorySettings {
  /** Whether prompts are recorded and offered at all. */
  readonly enabled: boolean
  /** Whether the dimmed completion is drawn; reverse search is unaffected. */
  readonly ghost: boolean
  /** Entries kept, newest first. */
  readonly maxEntries: number
}

/**
 * Give consumers resolved behavioral settings while keeping appearance overrides sparse,
 * so schema fills do not shadow the theme layers.
 */
export interface TuiSettings {
  /** The theme the reader named, or nothing to draw the package's own. */
  readonly theme: string | undefined
  readonly palette: Readonly<Partial<Record<PaletteName, string>>>
  readonly tokens: Readonly<Partial<Record<TuiToken, StyleSpec>>>
  readonly subcalls: SubCallDisplay
  readonly mermaid: MermaidMode
  /** The keys that start a chord; a key the surface answers itself is refused at parse. */
  readonly prefixes: readonly KeyId[]
  /** How long an armed chord waits for its second key, in seconds; zero waits for the next key. */
  readonly prefixWindow: number
  /** Every action's keys, with the reader's overrides already merged over the shipped ones. */
  readonly keymap: Keymap
  /** The prompt-history affordances, grouped so one key tunes them together. */
  readonly history: HistorySettings
  /** How each tool's cards draw: the block's own default, then the reader's per-tool rows. */
  readonly tools: ToolDisplayTable
  /** How much air the surface keeps: its own edges, and the gaps between what it draws. */
  readonly spacing: Spacing
}

/**
 * Seed appearance before the first settings read or when startup has no last-good section.
 * On rejected reads, readScope replaces these history defaults with salvaged switches and preserves prior opt-outs.
 */
export function defaultSettings(): TuiSettings {
  return {
    theme: undefined,
    palette: {},
    tokens: {},
    subcalls: DEFAULT_SUBCALL_DISPLAY,
    tools: toolDisplayTable(),
    spacing: DEFAULT_SPACING,
    mermaid: DEFAULT_MERMAID_MODE,
    prefixes: [...DEFAULT_PREFIX_KEYS],
    prefixWindow: DEFAULT_PREFIX_WINDOW_S,
    keymap: defaultKeymap(),
    history: {
      enabled: DEFAULT_HISTORY_ENABLED,
      ghost: DEFAULT_HISTORY_GHOST,
      maxEntries: DEFAULT_MAX_ENTRIES,
    },
  }
}

/** The theme inputs a parsed section implies. */
export interface ThemeOverrides {
  /** The shades in force: the shipped palette, then a theme's, then the reader's. */
  readonly palette: Readonly<Record<PaletteName, string>>
  /** Every element the reader drew themselves; a theme is a layer apart from this. */
  readonly tokens: ReadonlyMap<TuiToken, StyleSpec>
  /**
   * The theme in force, when one answers to the name the reader wrote.
   *
   * Carried whole rather than folded into the layers above, because the layers
   * answer differently: a theme moves every element it names, while a reader's
   * field wins over it one at a time — and `/theme` reports which of the two a
   * shade came from, which needs the file it came out of.
   */
  readonly theme?: LoadedTheme | undefined
}

/**
 * The layer the theme in force contributes, or nothing when no file answered.
 *
 * The table every theme is written against is the compiled one, so a theme is
 * always a layer over it and never a replacement: an element no theme names keeps
 * the shade the surface ships with.
 */
export function themeLayer(overrides: ThemeOverrides): ThemedSpecs | undefined {
  return overrides.theme?.tokens
}

/**
 * One sentence for a section the surface refused.
 *
 * Shared by registration and the reader-facing notice so a refusal the
 * schema makes at registration and one the parser makes on a read read alike.
 */
export function settingsProblemMessage(error: unknown): string {
  return failureNotice(`ignoring ${TUI_SETTINGS_NAMESPACE} settings`, error)
}

/**
 * Read a registered scope's section, or nothing when it cannot be read.
 *
 * A malformed candidate must not replace a working appearance or erase an
 * opt-out. Startup has no previous appearance, so only then do shipped defaults
 * supply the fallback. Notices stay visible above the alternate screen.
 */
export function readScope(
  scope: { get(): unknown },
  onProblem: (message: string) => void,
  previous?: TuiSettings,
): TuiSettings {
  let raw: unknown
  try {
    raw = scope.get()
    return parseSettings(raw)
  } catch (error) {
    const message = settingsProblemMessage(error)
    onProblem(message)
    // Last-good appearance and readable opt-outs survive a rejected candidate;
    // a switch that cannot be read must never authorize recording.
    const fallback = previous ?? defaultSettings()
    const history = salvageHistory(raw)
    // A rejected candidate cannot revoke an already applied opt-out.
    return {
      ...fallback,
      history: {
        ...history,
        enabled: previous?.history.enabled === false ? false : history.enabled,
        ghost: previous?.history.ghost === false ? false : history.ghost,
      },
    }
  }
}

/**
 * The history block as far as it can be read from a refused section.
 *
 * Only the primitive shapes the schema would have accepted are taken; missing
 * and malformed fields fall back to the shipped value, except an unreadable
 * `enabled`, which refuses.
 */
function salvageHistory(raw: unknown): HistorySettings {
  const fallback = defaultSettings().history
  const record = asRecord(raw)
  const history = asRecord(record?.history)
  if (history === undefined)
    return record !== undefined && record.history === undefined
      ? fallback
      : { ...fallback, enabled: false, ghost: false }
  const enabled =
    history.enabled === undefined
      ? fallback.enabled
      : typeof history.enabled === 'boolean'
        ? history.enabled
        : false
  const ghost =
    history.ghost === undefined
      ? fallback.ghost
      : typeof history.ghost === 'boolean'
        ? history.ghost
        : false
  const maxEntries =
    typeof history.maxEntries === 'number' &&
    Number.isSafeInteger(history.maxEntries) &&
    history.maxEntries >= 1 &&
    history.maxEntries <= MAX_ENTRIES_LIMIT
      ? history.maxEntries
      : fallback.maxEntries
  return { enabled, ghost, maxEntries }
}

/**
 * Turn a parsed section into the inputs the resolver takes.
 *
 * Shipped defaults fill anything the reader left out, so a partial section is
 * the normal case rather than something the resolver has to guard against.
 *
 * The name is looked up rather than trusted: a reader can rename or rewrite the
 * file behind it between two reads, and a theme that is gone leaves the package's
 * own in force rather than leaving the surface with nothing to draw.
 */
export function toOverrides(settings: TuiSettings, library: ThemeLibrary): ThemeOverrides {
  // An unnamed section and an unknown name land on the same answer: the theme the
  // package draws by default. The unknown name is reported beside this read, so
  // the reader hears which name stopped answering rather than guessing from shades.
  const theme = library.get(settings.theme) ?? library.get(DEFAULT_THEME)
  const tokens = new Map<TuiToken, StyleSpec>()
  for (const [token, spec] of Object.entries(settings.tokens)) {
    if (spec !== undefined) tokens.set(token as TuiToken, spec)
  }
  // The theme travels as its own layer rather than folded in here, so a reader's
  // field merges over it one element at a time instead of replacing it.
  return {
    palette: { ...DEFAULT_PALETTE, ...theme?.palette, ...settings.palette },
    tokens,
    theme,
  }
}
