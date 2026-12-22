#!/usr/bin/env node
/** Credential-free native PTY proof protects input and terminal ownership without host-dependent timing budgets. */
import assert from 'node:assert/strict'
import { chmodSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pty from 'node-pty'
import { CURSOR_MODES } from '../lib/terminal/cursor.js'
import { barePaneEnv } from './pty-launch.mjs'
import { PtyScreen } from './pty-screen.mjs'
import {
  advanceCursorProbe,
  exerciseModeWorkload,
  verifyModeReceipt,
} from './terminal-behavior-phases.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

// node-pty 1.1.0 ships its macOS spawn-helper prebuild without the execute
// bit, so every spawn fails with posix_spawnp on a Mac install. Repair it the
// way tools/pty-drive.mjs and tools/dogfood.mjs do; Linux builds from source.
if (process.platform === 'darwin') {
  const require = createRequire(import.meta.url)
  const helper = join(
    dirname(require.resolve('node-pty/package.json')),
    'prebuilds',
    `${process.platform}-${process.arch}`,
    'spawn-helper',
  )
  try {
    const mode = statSync(helper).mode
    if ((mode & 0o111) === 0) chmodSync(helper, mode | 0o755)
  } catch {
    // Best effort, as in pty-drive: a failed spawn still reports the real error.
  }
}
const CHILD = join(ROOT, 'tests/fixtures/terminal-behavior.mjs')
const READY = 'terminal-behavior-ready'
const TERM = 'xterm-256color'
const COLS = 100
const ROWS = 30
const TIMEOUT_MS = 30_000
const QUIT_BYTES = '\x03'
const CRASH_BYTES = '\x07'
const CRASH_MESSAGE = 'terminal-behavior-forced-crash'
const EXIT_FAILURE = 1
const EXIT_SCREEN = '\x1b[?1049l'
const CURSOR_MODES_RESTORED = '\x1b[?1004r\x1b[?12r'
const RESIZE_WIDTHS = [1, COLS]
const DIAGNOSTIC_TAIL_CHARACTERS = 2000
const CURSOR_PROBE_TIMEOUT_MS = TIMEOUT_MS
const CURSOR_ERRORS = {
  hardware: 'software mode exposed the hardware cursor',
  stopped: 'stopped owner wrote while terminal was borrowed',
}

/** Build the timeout watchdog rejection with live screen diagnostics for a stalled PTY phase. */
function startModeWatchdog(child, isExited, deadline, cursorMode, readState) {
  return setTimeout(() => {
    if (!isExited()) child.kill()
    const state = readState()
    // Shared-runner failures must identify the stalled ownership boundary, not suggest extending the deadline.
    deadline.reject(
      new Error('terminal-behavior: ready/exit deadline exceeded', {
        cause: { cursorMode, ...state },
      }),
    )
  }, TIMEOUT_MS)
}

function createModeSession(cursorMode) {
  const screen = new PtyScreen(COLS, ROWS)
  const state = {
    cursorProbe: undefined,
    frameWaiter: undefined,
    cursorChecks: 0,
    output: '',
    readyOffset: undefined,
    restoreOffset: undefined,
    exited: false,
  }
  const ready = Promise.withResolvers()
  const restored = Promise.withResolvers()
  const exit = Promise.withResolvers()
  const deadline = Promise.withResolvers()
  const child = pty.spawn(process.execPath, [CHILD, cursorMode], {
    name: TERM,
    cols: COLS,
    rows: ROWS,
    cwd: ROOT,
    env: barePaneEnv(),
  })
  const watchdog = startModeWatchdog(
    child,
    () => state.exited,
    deadline,
    cursorMode,
    () => ({
      cursorChecks: state.cursorChecks,
      phases: state.cursorProbe?.phases,
      frameWaiting: state.frameWaiter !== undefined,
      hardwareCursorVisible: screen.hardwareCursorVisible(),
      inverse: screen.inverseAt(screen.x, screen.y),
      cursor: { x: screen.x, y: screen.y },
      cursorRow: screen.cells[screen.y]?.join(''),
    }),
  )
  child.onData((data) => {
    state.output += data
    screen.write(data)
    if (state.frameWaiter && !screen.synchronized && state.frameWaiter.predicate())
      state.frameWaiter.resolve()
    advanceCursorProbe(screen, state.cursorProbe)
    if (state.restoreOffset !== undefined && state.output.includes(READY, state.restoreOffset))
      restored.resolve()
    if (state.readyOffset === undefined && state.output.includes(READY)) {
      state.readyOffset = state.output.length
      ready.resolve()
    }
  })
  child.onExit((status) => {
    state.exited = true
    restored.resolve()
    exit.resolve(status)
    if (state.readyOffset === undefined)
      ready.reject(
        new Error(`terminal-behavior: child exited before readiness (${status.exitCode})`),
      )
  })
  return { screen, state, ready, restored, exit, deadline, child, watchdog }
}

async function waitForModeFrame(state, deadline, predicate) {
  const wait = Promise.withResolvers()
  state.frameWaiter = { predicate, resolve: wait.resolve }
  try {
    await Promise.race([wait.promise, deadline.promise])
  } finally {
    state.frameWaiter = undefined
  }
}

async function expectModeBlink(screen, state, deadline, message) {
  const probe = Promise.withResolvers()
  state.cursorProbe = { phases: [], text: screen.text(), resolve: probe.resolve }
  const probeDeadline = setTimeout(() => probe.reject(new Error(message)), CURSOR_PROBE_TIMEOUT_MS)
  try {
    await Promise.race([probe.promise, deadline.promise])
    state.cursorChecks++
  } finally {
    clearTimeout(probeDeadline)
    state.cursorProbe = undefined
  }
}

/** Both modes must retain native input and terminal ownership under the same workload. */
async function verifyMode(cursorMode) {
  const { screen, state, ready, restored, exit, deadline, child, watchdog } =
    createModeSession(cursorMode)
  try {
    await Promise.race([ready.promise, deadline.promise])
    const { tinyHeights } = await exerciseModeWorkload({
      cursorMode,
      child,
      screen,
      cols: COLS,
      rows: ROWS,
      resizeWidths: RESIZE_WIDTHS,
      readyText: READY,
      output: () => state.output,
      isExited: () => state.exited,
      markRestoreOffset: () => {
        state.restoreOffset = state.output.length
      },
      restoredPromise: restored.promise,
      deadlinePromise: deadline.promise,
      waitForFrame: (predicate) => waitForModeFrame(state, deadline, predicate),
      expectBlink: (message) => expectModeBlink(screen, state, deadline, message),
    })
    child.write(QUIT_BYTES)
    const status = await Promise.race([exit.promise, deadline.promise])
    verifyModeReceipt(state.output, status, state.readyOffset, RESIZE_WIDTHS, {
      cursorMode,
      cursorChecks: state.cursorChecks,
      cols: COLS,
      rows: ROWS,
      tinyHeights,
    })
  } finally {
    clearTimeout(watchdog)
    if (!state.exited) child.kill()
  }
}

/** Fatal-monitor restoration needs a real process failure, not a manually invoked cleanup callback. */
async function verifyCrash(cursorMode) {
  const screen = new PtyScreen(COLS, ROWS)
  const exit = Promise.withResolvers()
  const child = pty.spawn(process.execPath, [CHILD, cursorMode], {
    name: TERM,
    cols: COLS,
    rows: ROWS,
    cwd: ROOT,
    env: barePaneEnv(),
  })
  let output = ''
  let triggered = false
  let exited = false
  const watchdog = setTimeout(() => {
    child.kill()
    exit.reject(new Error(CRASH_MESSAGE))
  }, TIMEOUT_MS)
  child.onData((data) => {
    output += data
    screen.write(data)
    if (!triggered && !screen.synchronized && screen.text().includes(READY)) {
      triggered = true
      child.write(CRASH_BYTES)
    }
  })
  child.onExit((status) => {
    exited = true
    exit.resolve(status)
  })
  try {
    const status = await exit.promise
    assert.equal(status.exitCode, EXIT_FAILURE, output.slice(-DIAGNOSTIC_TAIL_CHARACTERS))
    assert.ok(
      triggered && output.includes(CRASH_MESSAGE),
      output.slice(-DIAGNOSTIC_TAIL_CHARACTERS),
    )
    assert.ok(
      output.includes(EXIT_SCREEN) && output.includes(CURSOR_MODES_RESTORED),
      CURSOR_ERRORS.stopped,
    )
    assert.equal(screen.hardwareCursorVisible(), true, CURSOR_ERRORS.hardware)
    console.log(JSON.stringify({ cursorMode, fatalRestoration: true }))
  } finally {
    clearTimeout(watchdog)
    if (!exited) child.kill()
  }
}

for (const cursorMode of CURSOR_MODES) {
  await verifyMode(cursorMode)
  await verifyCrash(cursorMode)
}
