/**
 * Step placeholder substitution, input dispatch, and scratch file assertions
 * for the portable PTY dogfood runner.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, sep } from 'node:path'
import { LOCAL_COMMANDS } from '../lib/input/submission.js'
import {
  FAILURE_NOTICES_COMMANDS,
  FAILURE_NOTICES_SCENARIO,
  JOB_ID_FIELDS,
  JOB_ID_PLACEHOLDER,
  JOB_ID_UNSET_ERROR,
  KEYS,
  SESSION_ID_ERROR,
  SESSION_ID_FIELDS,
  SESSION_ID_PATTERN,
  SESSION_ID_PLACEHOLDER,
  SUBMIT_KEYS,
} from './dogfood-constants.mjs'
import { assertRegularFileAssertions, hasDisallowedControlChars } from './dogfood-shared.mjs'

const FILE_ASSERTION_LABELS = {
  unsafeLink: 'dogfood: file assertion followed an unsafe link',
  notRegular: 'dogfood: file assertion requires an unshared regular file',
  missingContent: (needle) => `dogfood: missing file content ${needle}`,
  forbiddenContent: (needle) => `dogfood: forbidden file content ${needle}`,
  wrongMode: (file) => `dogfood: wrong mode for ${file}`,
}

/** Replace dynamic `{sessionId}` and `{jobId}` markers in a scenario step. */
export function resolveStepPlaceholders(rawStep, reused, jobId) {
  const step = { ...rawStep }
  for (const field of SESSION_ID_FIELDS) {
    if (!step[field]?.includes(SESSION_ID_PLACEHOLDER)) continue
    if (!SESSION_ID_PATTERN.test(reused?.sessionId ?? '')) throw new Error(SESSION_ID_ERROR)
    step[field] = step[field].replaceAll(SESSION_ID_PLACEHOLDER, reused.sessionId)
  }
  for (const field of JOB_ID_FIELDS) {
    if (!step[field]?.includes(JOB_ID_PLACEHOLDER)) continue
    if (jobId === undefined) throw new Error(JOB_ID_UNSET_ERROR)
    step[field] = step[field].replaceAll(JOB_ID_PLACEHOLDER, jobId)
  }
  return step
}

/** Check existence/absence and content/mode postconditions for a scratch-scoped file step. */
export function verifyPtyStepFile(step, workspace, folder, safeFile) {
  const path = safeFile(step.file, step.ownedParent)
  const scope = step.ownedParent ? folder : workspace
  const parent = realpathSync(dirname(path))
  if (parent !== scope && !parent.startsWith(scope + sep))
    throw new Error('dogfood: file assertion followed an unsafe parent')
  if (step.missing === true) {
    try {
      lstatSync(path)
      throw new Error(`dogfood: unexpected file ${step.file}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return
  }
  assertRegularFileAssertions(path, scope, step, FILE_ASSERTION_LABELS)
}

function sendPtyTextInput(step, scenarioId, paid, child) {
  if (step.command !== undefined) {
    if (hasDisallowedControlChars(step.command))
      throw new Error('dogfood: command contained terminal control input')
    const commandName = step.command.split(' ')[0]
    const probeCommand =
      scenarioId === FAILURE_NOTICES_SCENARIO && FAILURE_NOTICES_COMMANDS.includes(commandName)
    if (!LOCAL_COMMANDS.includes(commandName) && !probeCommand)
      throw new Error(`dogfood: nonlocal free command ${step.command}`)
    const submit = step.submit ?? 'ctrl+s'
    if (!SUBMIT_KEYS.has(submit)) throw new Error(`dogfood: invalid submit key ${submit}`)
    child.write(KEYS['ctrl+u'] + step.command + KEYS[submit])
    return
  }
  if (step.prompt !== undefined) {
    if (!paid) throw new Error('dogfood: model prompt refused without --paid')
    if (hasDisallowedControlChars(step.prompt, true))
      throw new Error('dogfood: model prompt contained terminal control input')
    child.write(`\x1b[200~${step.prompt}\x1b[201~${KEYS['ctrl+s']}`)
    return
  }
  if (step.type !== undefined) {
    if (hasDisallowedControlChars(step.type, true))
      throw new Error('dogfood: control characters are not permitted in typed text')
    child.write(step.paste ? `\x1b[200~${step.type}\x1b[201~` : step.type)
  }
}

/** Dispatch one PTY step action (command, prompt, key, typing, resize, or shutdown signal). */
export function sendPtyInputAction({ step, scenarioId, paid, child, screen }) {
  if (step.command !== undefined || step.prompt !== undefined || step.type !== undefined) {
    sendPtyTextInput(step, scenarioId, paid, child)
    return
  }
  if (step.key !== undefined) {
    if (KEYS[step.key] === undefined || SUBMIT_KEYS.has(step.key))
      throw new Error(`dogfood: invalid standalone key ${step.key}`)
    child.write(KEYS[step.key])
    return
  }
  if (step.resize !== undefined) {
    screen.resize(...step.resize)
    child.resize(...step.resize)
    return
  }
  if (step.signal !== undefined) {
    if (!['SIGTERM', 'SIGINT'].includes(step.signal))
      throw new Error('dogfood: unsupported shutdown signal')
    process.kill(-child.pid, step.signal)
  }
}
