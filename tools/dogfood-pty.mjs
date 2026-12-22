/**
 * PTY process harness, step orchestration, and completion checks for portable dogfood runs.
 */
import { stripVTControlCharacters } from 'node:util'
import pty from 'node-pty'
import {
  COLS,
  ENTER_ALTERNATE_SCREEN,
  FRAME_SETTLE_MS,
  FRESH_SESSION_ERROR,
  INITIAL_SESSION_ID,
  INPUT_FIELDS,
  JOB_ID_ERROR,
  KEYS,
  MAX_RAW_BYTES,
  OSC52_PREFIX,
  PROFILE,
  READY,
  REJECTED_STARTUP_SCREEN_ERROR,
  RESTART_SUFFIX,
  RESTORE,
  ROWS,
  SESSION_ID_ERROR,
  SESSION_ID_PATTERN,
  STARTUP_PICKER,
  STORED_VIEW_SUFFIX,
  TERMINAL_NAME,
  visibleJobId,
} from './dogfood-constants.mjs'
import {
  framePostconditionLabel,
  hasFramePostcondition,
  matchesFramePostconditions,
} from './dogfood-observation.mjs'
import {
  resolveStepPlaceholders,
  sendPtyInputAction,
  verifyPtyStepFile,
} from './dogfood-pty-steps.mjs'
import { buildStepObservation } from './dogfood-shared.mjs'
import { verifyProfilingEvidence } from './profiling-evidence.mjs'
import { PtyScreen } from './pty-screen.mjs'

/** Spawn the target TUI inside an isolated PTY and manage frame settling waits. */
export function createPtyHarness(scenario, launch, childEnv, workspace, deadlineMs) {
  const screen = new PtyScreen(COLS, ROWS)
  const child = pty.spawn(
    launch.command,
    [
      ...launch.argsPrefix,
      ...(scenario.alias ? [PROFILE] : ['--profile', PROFILE]),
      ...(scenario.args ?? []),
    ],
    { name: TERMINAL_NAME, cols: COLS, rows: ROWS, cwd: workspace, env: childEnv },
  )
  const state = {
    raw: '',
    rawBytes: 0,
    generation: 0,
    status: undefined,
    pending: undefined,
    decodeFailure: undefined,
  }
  const exit = Promise.withResolvers()
  child.onData((chunk) => {
    state.rawBytes += Buffer.byteLength(chunk)
    state.generation++
    if (state.rawBytes > MAX_RAW_BYTES)
      state.decodeFailure ??= new Error('dogfood: terminal output exceeded 64 MiB budget')
    if (!state.decodeFailure) {
      state.raw += chunk
      try {
        screen.write(chunk)
      } catch (error) {
        state.decodeFailure = error
      }
    }
    state.pending?.()
  })
  child.onExit((info) => {
    state.status = info
    exit.resolve(info)
    state.pending?.()
  })
  const wait = (predicate, label, after = -1) =>
    waitForSettledPtyFrame(screen, state, scenario.id, deadlineMs, predicate, label, after)
  return {
    screen,
    child,
    exit,
    wait,
    getRaw: () => state.raw,
    getGeneration: () => state.generation,
    getStatus: () => state.status,
  }
}

function waitForSettledPtyFrame(screen, state, scenarioId, deadlineMs, predicate, label, after) {
  return new Promise((resolveWait, rejectWait) => {
    let settle
    const stop = (error) => {
      clearTimeout(deadline)
      clearTimeout(settle)
      state.pending = undefined
      if (error) rejectWait(error)
      else resolveWait()
    }
    const deadline = setTimeout(
      () => stop(new Error(`dogfood: ${scenarioId}: timed out waiting for ${label}`)),
      deadlineMs,
    )
    const evaluate = () => {
      try {
        return predicate()
      } catch (error) {
        stop(error)
        return undefined
      }
    }
    const confirmSettled = () => {
      if (!screen.synchronized) {
        const matched = evaluate()
        if (matched === undefined) return
        if (matched) {
          stop()
          return
        }
      }
      check()
    }
    const check = () => {
      clearTimeout(settle)
      if (state.decodeFailure) {
        stop(state.decodeFailure)
        return
      }
      if (state.status) {
        const matched = evaluate()
        if (matched === undefined) return
        if (!matched) {
          stop(new Error(`dogfood: ${scenarioId}: exited ${state.status.exitCode} before ${label}`))
          return
        }
      }
      if (state.generation > after && !screen.synchronized && evaluate() === true)
        settle = setTimeout(confirmSettled, FRAME_SETTLE_MS)
    }
    state.pending = check
    check()
  })
}

async function prepareReadyPtySession({
  scenario,
  reused,
  home,
  harness,
  paid,
  option,
  supplied,
  snapshot,
  profilingEvidence,
}) {
  const { screen, child, wait, getRaw, getGeneration, getStatus } = harness
  if (scenario.startupError) {
    await wait(
      () =>
        screen.text().includes(scenario.startupError) ||
        stripVTControlCharacters(getRaw()).includes(scenario.startupError),
      'rejected startup',
    )
    if (getRaw().includes(ENTER_ALTERNATE_SCREEN)) throw new Error(REJECTED_STARTUP_SCREEN_ERROR)
    snapshot(0)
    if (scenario.profiling !== undefined) {
      await wait(() => getStatus() !== undefined, 'failed launch exit')
      if (getStatus().exitCode !== scenario.expectExit)
        throw new Error(`dogfood: rejected launch exited ${getStatus().exitCode}`)
      verifyProfilingEvidence(
        home,
        scenario.profiling,
        getRaw(),
        getStatus().exitCode,
        profilingEvidence,
      )
    }
    return { finishedEarly: true, initialSessionId: undefined }
  }
  if (scenario.initialPicker) {
    await wait(() => screen.text().includes(STARTUP_PICKER), 'startup history picker')
    snapshot(0)
    child.write(KEYS.enter)
  }
  await wait(
    () => screen.text().includes(READY) && screen.text().includes('tui-session-'),
    'ready session',
  )
  const initialSessionId = screen.text().match(INITIAL_SESSION_ID)?.[0]
  if (scenario.newSession && screen.text().includes(reused?.sessionId))
    throw new Error(FRESH_SESSION_ERROR)
  const bootstrapGeneration = getGeneration()
  child.write(`/status${KEYS['ctrl+s']}`)
  await wait(
    () => screen.text().includes('tokens in 0 out 0'),
    'initial status receipt',
    bootstrapGeneration,
  )
  snapshot(0)
  if (paid) {
    const route = `${option('--provider')}/${option('--model')}`
    const effort = supplied('--effort') ? option('--effort') : undefined
    child.write(`/model ${route}${effort ? `/${effort}` : ''}${KEYS['ctrl+s']}`)
    await wait(
      () => screen.text().includes(`model set to ${route}`),
      'explicit paid model route',
      getGeneration() - 1,
    )
    child.write(`/status${KEYS['ctrl+s']}`)
    await wait(
      () =>
        screen
          .text()
          .replace(/\s+/gu, ' ')
          .includes(`model ${route}${effort ? ` (${effort})` : ''}`),
      'paid model and effort readback',
      getGeneration() - 1,
    )
  }
  return { finishedEarly: false, initialSessionId }
}

async function runSinglePtyStep({
  step,
  index,
  scenarioId,
  workspace,
  folder,
  harness,
  safeFile,
  paid,
  jobId,
  checkStep,
}) {
  const { screen, child, wait, getRaw, getGeneration, getStatus } = harness
  const before = getGeneration()
  const rawBefore = getRaw().length
  if (step.file !== undefined) verifyPtyStepFile(step, workspace, folder, safeFile)
  else sendPtyInputAction({ step, scenarioId, paid, child, screen })
  if (step.exit) await wait(() => getStatus() !== undefined, 'clean exit', before)
  else if (hasFramePostcondition(step)) {
    const afterGen =
      step.file === undefined && (step.command || step.key || step.type || step.resize)
        ? before
        : -1
    await wait(() => checkStep(step), framePostconditionLabel(step), afterGen)
  } else if (step.file === undefined) {
    throw new Error(`dogfood: step ${index + 1} has no postcondition`)
  }
  if (step.osc52 && !getRaw().slice(rawBefore).includes(OSC52_PREFIX))
    throw new Error('dogfood: no OSC52 transport after copy')
  if (step.jobId !== undefined) {
    const resolved = visibleJobId(screen.text(), step.jobId)
    if (resolved === undefined) throw new Error(JOB_ID_ERROR)
    return resolved
  }
  return jobId
}

/** Run PTY startup, every step assertion, shutdown checks, and optional session continuation. */
export async function executePtyScenario({
  scenario,
  reused,
  home,
  folder,
  workspace,
  harness,
  safeFile,
  steps,
  snapshot,
  profilingEvidence,
  paid,
  option,
  supplied,
  runContinuation,
}) {
  const { finishedEarly, initialSessionId } = await prepareReadyPtySession({
    scenario,
    reused,
    home,
    harness,
    paid,
    option,
    supplied,
    snapshot,
    profilingEvidence,
  })
  if (finishedEarly) return
  const { screen } = harness
  let jobId
  let priorScreen
  const checkStep = (step) =>
    matchesFramePostconditions(step, {
      screenText: screen.text(),
      priorScreen,
      hardwareCursorVisible: () => screen.hardwareCursorVisible(),
      settled: () => screen.cells.slice(-4).some((row) => row.join('').includes(READY)),
    })
  for (let i = 0; i < scenario.steps.length; i++) {
    const step = resolveStepPlaceholders(scenario.steps[i], reused, jobId)
    const observation = buildStepObservation(step, i, scenario.id, INPUT_FIELDS)
    steps.push(observation)
    priorScreen = screen.text()
    jobId = await runSinglePtyStep({
      step,
      index: i,
      scenarioId: scenario.id,
      workspace,
      folder,
      harness,
      safeFile,
      paid,
      jobId,
      checkStep,
    })
    snapshot(i + 1)
    Object.assign(observation, {
      status: 'postconditions-satisfied',
      frameChanged: screen.text() !== priorScreen,
    })
  }
  await verifyPtyShutdownAndContinuation({
    scenario,
    home,
    workspace,
    initialSessionId,
    harness,
    profilingEvidence,
    paid,
    runContinuation,
  })
}

async function runScenarioContinuation(scenario, screen, home, workspace, runContinuation) {
  if (!scenario.continuation) return
  const id = screen.text().match(INITIAL_SESSION_ID)?.[0]
  if (!id || !SESSION_ID_PATTERN.test(id)) throw new Error(SESSION_ID_ERROR)
  const next = scenario.continuation
  await runContinuation(
    {
      ...next,
      id: scenario.id + (next.newSession ? STORED_VIEW_SUFFIX : RESTART_SUFFIX),
      args: next.initialPicker
        ? ['--resume', ...(next.args ?? [])]
        : [...(next.newSession ? [] : ['--resume', id]), ...(next.args ?? [])],
    },
    { home, workspace, sessionId: id },
  )
}

async function verifyPtyShutdownAndContinuation({
  scenario,
  home,
  workspace,
  initialSessionId,
  harness,
  profilingEvidence,
  paid,
  runContinuation,
}) {
  const { screen, child, wait, getRaw, getStatus } = harness
  if (getStatus() === undefined) {
    child.write(`${KEYS['ctrl+c'] + KEYS['ctrl+u']}/quit${KEYS['ctrl+s']}`)
    await wait(() => getStatus() !== undefined, 'clean shutdown')
  }
  if (getStatus().exitCode !== (scenario.expectExit ?? 0))
    throw new Error(`dogfood: exit code ${getStatus().exitCode}`)
  const enteredAt = getRaw().lastIndexOf(ENTER_ALTERNATE_SCREEN)
  for (const sequence of RESTORE)
    if (getRaw().lastIndexOf(sequence) <= enteredAt)
      throw new Error(`dogfood: missing terminal restoration ${JSON.stringify(sequence)}`)
  for (const forbidden of scenario.absentAnsi ?? [])
    if (getRaw().includes(forbidden))
      throw new Error(`dogfood: forbidden styling ${JSON.stringify(forbidden)}`)
  if (scenario.profiling !== undefined)
    verifyProfilingEvidence(
      home,
      scenario.profiling,
      getRaw(),
      getStatus().exitCode,
      profilingEvidence,
      initialSessionId,
    )
  await runScenarioContinuation(scenario, screen, home, workspace, runContinuation)
  if (!paid && /tokens in [1-9]|out [1-9]/u.test(screen.text()))
    throw new Error('dogfood: free run unexpectedly used model tokens')
}
