/**
 * Shared step-observation records, safe file assertions, env filtering, and patch
 * formatting reused by the portable PTY and Herdr dogfood drivers.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { sep } from 'node:path'

const ASCII_SPACE_CODE = 0x20
const ASCII_DEL_CODE = 0x7f
const ASCII_TAB_CODE = 0x09
const ASCII_LF_CODE = 0x0a
const MODE_PERMISSION_MASK = 0o777

/** Retain attempts distinct from postconditions so a transport receipt cannot inflate behavior proof. */
export function buildStepObservation(step, index, scenarioId, inputFields) {
  return {
    index: index + 1,
    status: 'attempted',
    input: Object.fromEntries(Object.entries(step).filter(([name]) => inputFields.has(name))),
    postconditions: Object.fromEntries(
      Object.entries(step).filter(([name]) => !inputFields.has(name)),
    ),
    artifact: `${scenarioId}/${String(index + 1).padStart(3, '0')}.txt`,
  }
}

/** Pick an allowlisted environment subset without inheriting ambient credentials or coordinates. */
export function buildAllowedEnv(keys, base = process.env) {
  return Object.fromEntries(
    keys.flatMap((key) => (base[key] === undefined ? [] : [[key, base[key]]])),
  )
}

/** Format a whole-config Cordis patch that preserves live launch identity alongside scenario overrides. */
export function formatPreferenceConfigPatch(config, startupFields, dumpYaml) {
  const startup = startupFields.map((key) => `    ${key}: !!js ctx.tuiStartup.${key}`).join('\n')
  const preferences = dumpYaml(config)
    .trimEnd()
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n')
  return `- id: tui\n  config:\n${startup}\n${preferences}\n`
}

/** Check whether text contains C0/DEL control bytes other than optional tabs and newlines. */
export function hasDisallowedControlChars(text, allowTabsAndNewlines = false) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (allowTabsAndNewlines && (code === ASCII_TAB_CODE || code === ASCII_LF_CODE)) continue
    if (code < ASCII_SPACE_CODE || code === ASCII_DEL_CODE) return true
  }
  return false
}

/** Read and verify an unshared regular file inside a canonical scratch scope without following symlinks. */
export function assertRegularFileAssertions(path, scope, step, labels) {
  if (!realpathSync(path).startsWith(scope + sep) || lstatSync(path).isSymbolicLink())
    throw new Error(labels.unsafeLink)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(labels.notRegular)
    const content = readFileSync(fd, 'utf8')
    // Prompt quotes and hidden export annotations cannot establish a genuine tool transcript.
    const proof = step.unquoted
      ? content
          .split('\n')
          .filter((line) => !line.startsWith('>') && !line.startsWith('<!--'))
          .join('\n')
      : content
    if (step.contains !== undefined && !proof.includes(step.contains))
      throw new Error(labels.missingContent(step.contains))
    if (step.excludes !== undefined && labels.forbiddenContent && proof.includes(step.excludes))
      throw new Error(labels.forbiddenContent(step.excludes))
    if (step.mode !== undefined && (stat.mode & MODE_PERMISSION_MASK) !== step.mode)
      throw new Error(labels.wrongMode(step.file))
  } finally {
    closeSync(fd)
  }
}
