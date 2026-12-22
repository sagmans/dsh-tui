/**
 * Strict key and section-override helpers for dsh-tui settings so typos refuse
 * loudly instead of silently passing schema defaults over named themes.
 */

import type { KeyListValue } from './input/actions.ts'
import { isActionId } from './input/keymap-settings.ts'
import { DEFAULT_PALETTE } from './theme-defaults.ts'
import { asRecord, PALETTE_NAME_SET, TOKEN_NAME_SET } from './theme-schema.ts'
import type { PaletteName, StyleSpec } from './theme-tokens.ts'
import {
  TOOL_DISPLAY_LIMITS,
  TOOL_OUTPUT_DISPLAYS,
  type ToolOutputDisplay,
  type WrittenToolDisplay,
} from './tool-display.ts'

/** Settings namespace owned by the terminal surface. */
export const TUI_SETTINGS_NAMESPACE = 'dsh-tui'

/** The history keys, declared once so a typo is refused by name. */
const HISTORY_KEYS = new Set(['enabled', 'ghost', 'maxEntries'])

/** The section's own keys: schemastery keeps what it does not declare, so misspellings must be refused here. */
const SECTION_KEYS = new Set([
  'theme',
  'palette',
  'tokens',
  'subcalls',
  'mermaid',
  'prefix',
  'prefixWindow',
  'keys',
  'history',
  'tools',
  'spacing',
])

/** The fields one tool's row may carry, for the same reason the section's own keys are spelled out. */
const TOOL_FIELDS = new Set(['collapsed', 'output', 'tail'])

/** Minimal parsed section shape used when stripping schema fill-ins back down to user-written overrides. */
export interface SectionOverridesSource {
  readonly palette: Record<PaletteName, string>
  readonly tokens: Record<string, StyleSpec>
  readonly prefix: string
  readonly keys: Record<string, KeyListValue>
}

function assertAllowedRecordKeys(
  raw: unknown,
  isAllowed: (key: string) => boolean,
  singular: string,
  plural: string,
): void {
  const unknown = Object.keys(asRecord(raw) ?? {}).filter((name) => !isAllowed(name))
  if (unknown.length === 0) return
  const label = unknown.length === 1 ? singular : plural
  throw new Error(`unknown ${TUI_SETTINGS_NAMESPACE} ${label}: ${unknown.join(', ')}`)
}

/** Reject undeclared names across every configurable dsh-tui section before schema normalization runs. */
export function rejectUnknownKeys(raw: unknown): void {
  const section = asRecord(raw)
  if (section === undefined) return
  const checks: readonly (readonly [unknown, (key: string) => boolean, string, string])[] = [
    [section, (name) => SECTION_KEYS.has(name), 'key', 'keys'],
    [section.tokens, (name) => TOKEN_NAME_SET.has(name), 'token', 'tokens'],
    [section.palette, (name) => PALETTE_NAME_SET.has(name), 'palette entry', 'palette entries'],
    [section.keys, isActionId, 'key action', 'key actions'],
    [section.history, (name) => HISTORY_KEYS.has(name), 'history key', 'history keys'],
  ]
  for (const [block, isAllowed, singular, plural] of checks) {
    assertAllowedRecordKeys(block, isAllowed, singular, plural)
  }
  const unknownToolFields = Object.entries(asRecord(section.tools) ?? {}).flatMap(([tool, spec]) =>
    Object.keys(asRecord(spec) ?? {})
      .filter((field) => !TOOL_FIELDS.has(field))
      .map((field) => `${tool}.${field}`),
  )
  if (unknownToolFields.length > 0) {
    const label = unknownToolFields.length === 1 ? 'tool field' : 'tool fields'
    throw new Error(`unknown ${TUI_SETTINGS_NAMESPACE} ${label}: ${unknownToolFields.join(', ')}`)
  }
}

function toolFlag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`)
  return value
}

function toolInteger(
  value: unknown,
  field: string,
  bounds: { readonly min: number; readonly max: number },
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    throw new Error(`${field} must be an integer between ${bounds.min} and ${bounds.max}`)
  }
  return value
}

function toolOutput(value: unknown, field: string): ToolOutputDisplay {
  if (typeof value !== 'string' || !(TOOL_OUTPUT_DISPLAYS as readonly string[]).includes(value)) {
    throw new Error(`${field} must be one of: ${TOOL_OUTPUT_DISPLAYS.join(', ')}`)
  }
  return value as ToolOutputDisplay
}

/** Validate and parse the open-ended per-tool display settings block. */
export function parseTools(raw: unknown): Record<string, WrittenToolDisplay> {
  if (raw !== undefined && asRecord(raw) === undefined)
    throw new Error('tools must be a mapping of display fields')
  const block = asRecord(raw) ?? {}
  const specs: Record<string, WrittenToolDisplay> = {}
  for (const [tool, value] of Object.entries(block)) {
    const spec = asRecord(value)
    if (spec === undefined) throw new Error(`tools.${tool} must be a mapping of display fields`)
    const written: WrittenToolDisplay = {}
    if (spec.collapsed !== undefined)
      written.collapsed = toolFlag(spec.collapsed, `tools.${tool}.collapsed`)
    if (spec.output !== undefined) written.output = toolOutput(spec.output, `tools.${tool}.output`)
    if (spec.tail !== undefined)
      written.tail = toolInteger(spec.tail, `tools.${tool}.tail`, TOOL_DISPLAY_LIMITS.tail)
    specs[tool] = written
  }
  return specs
}

function hasAnyField(spec: StyleSpec | undefined): boolean {
  if (spec === undefined) return false
  return Object.values(spec).some((value) => value !== undefined)
}

/** Extract only palette entries the reader explicitly changed away from shipped defaults. */
export function writtenPaletteOf(
  section: Record<string, unknown>,
  parsed: Record<PaletteName, string>,
): Record<string, string> {
  const palette: Record<string, string> = {}
  for (const [name, value] of Object.entries(asRecord(section.palette) ?? {})) {
    if (value === undefined || value === DEFAULT_PALETTE[name as PaletteName]) continue
    palette[name] = parsed[name as PaletteName]
  }
  return palette
}

/** Extract only style token entries with non-empty reader overrides. */
export function writtenTokensOf(
  section: Record<string, unknown>,
  parsed: Record<string, StyleSpec>,
): Record<string, StyleSpec> {
  const tokens: Record<string, StyleSpec> = {}
  for (const [name, value] of Object.entries(asRecord(section.tokens) ?? {})) {
    if (value === undefined || !hasAnyField(parsed[name])) continue
    tokens[name] = parsed[name] ?? {}
  }
  return tokens
}

/** Extract key binding overrides while rejecting simultaneous legacy `prefix` and `keys.chord.prefix`. */
export function writtenKeysOf(
  section: Record<string, unknown>,
  parsed: SectionOverridesSource,
): Record<string, KeyListValue> {
  const writtenKeys = asRecord(section.keys) ?? {}
  if (section.prefix !== undefined && writtenKeys['chord.prefix'] !== undefined) {
    throw new Error('prefix and keys.chord.prefix set the same key; write keys.chord.prefix alone')
  }
  const overrides: Record<string, KeyListValue> = {}
  for (const [id, value] of Object.entries(parsed.keys)) {
    if (value !== undefined) overrides[id] = value
  }
  if (parsed.prefix !== undefined) overrides['chord.prefix'] = parsed.prefix
  return overrides
}
