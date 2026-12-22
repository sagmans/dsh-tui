/**
 * Telling a containing Herdr what this pane is doing.
 *
 * The reporter is inert unless Herdr started this process and exported its
 * socket, so the surface behaves identically in a bare terminal and never
 * depends on the multiplexer being there. Nothing here may reach the reader:
 * a report is best-effort, its failures are dropped, and the alternate screen
 * owns stdout.
 */

import { spawnSync } from 'node:child_process'
import { createHerdrClient, type HerdrEnvironment } from './client.ts'
import {
  EXIT_RELEASE_TIMEOUT_MS,
  FALLBACK_HERDR_BIN,
  HERDR_AGENT,
  HERDR_BIN_PATH_VAR,
  HERDR_ENV_FLAG,
  HERDR_ENV_VAR,
  HERDR_PANE_ID_VAR,
  HERDR_SOCKET_PATH_VAR,
  HERDR_SOURCE,
  METADATA_TOKENS,
  RECLAIM_INTERVAL_MS,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  type SessionStartReason,
} from './constants.ts'
import {
  boundedMessage,
  createReportSequence,
  type DriverStatus,
  isReportChange,
  type LifecycleReport,
  lifecycleReport,
  stateLabelFor,
} from './state.ts'

interface HerdrSessionInput {
  readonly id: string
  readonly cwd: string
  readonly reason: SessionStartReason
}

export interface HerdrReporter {
  readonly enabled: boolean
  /**
   * The agent's driver started or stopped running.
   *
   * Deliberately not a turn boundary: the harness chains turns through a
   * pending inbox inside one driver run, and reporting each turn's end would
   * read as done between two turns of an agent that is still working.
   */
  driver(status: DriverStatus): void
  /** Driver settlement is not completion while delegated agents or jobs still run. */
  background(running: boolean): void
  /**
   * A decision is waiting on the reader, under the key of the slot holding it.
   *
   * Reporting a wait is what makes Herdr raise a needs-attention notification,
   * so only a decision the agent owes the reader is one: a menu the reader
   * opened themselves is navigation, not a wait. The title is offered to Herdr
   * twice, as the state's message and as its display label, because the message
   * is stored without being drawn and the label is what its sidebar renders.
   */
  block(key: string, message: string): void
  /** The wait held under that key was settled, answered, or abandoned. */
  unblock(key: string): void
  /** The pane opened, resumed, forked, or switched to a session. */
  session(input: HerdrSessionInput): void
  /** Send the current facts, or resend them with `force`. */
  publish(force?: boolean): void
  /** Hand the pane's agent row back before the process leaves. */
  releaseSync(): void
  /** Hand the row back with the reports already on the wire settled. */
  release(): Promise<void>
  /** Release on process exit; returns the unregister function. */
  registerExitRelease(): () => void
}

interface ReporterState {
  readonly env: HerdrEnvironment
  readonly client: ReturnType<typeof createHerdrClient>
  readonly nextSeq: ReturnType<typeof createReportSequence>
  /** Key waits by slot so replacements do not double-count a decision. */
  readonly waits: Map<string, string>
  driverRunning: boolean
  backgroundRunning: boolean
  sessionId: string | undefined
  wantedState: LifecycleReport | undefined
  wantedSession: { readonly sessionId: string; readonly reason: SessionStartReason } | undefined
  wantedMetadata: Readonly<Record<string, string | undefined>> | undefined
  /** Starts settled rather than owed until a wait exists to name. */
  wantedLabel: string | undefined
  stateSent: boolean
  sessionSent: boolean
  metadataSent: boolean
  labelSent: boolean
  released: boolean
  retryTimer: ReturnType<typeof setTimeout> | undefined
  retryAttempt: number
  releasing: Promise<void> | undefined
  reclaimTimer: ReturnType<typeof setInterval> | undefined
  reclaiming: boolean
}

function createReporterState(): ReporterState {
  const env = process.env
  return {
    env,
    client: createHerdrClient(env),
    nextSeq: createReportSequence(),
    waits: new Map(),
    driverRunning: false,
    backgroundRunning: false,
    sessionId: undefined,
    wantedState: undefined,
    wantedSession: undefined,
    wantedMetadata: undefined,
    wantedLabel: undefined,
    stateSent: false,
    sessionSent: false,
    metadataSent: false,
    labelSent: true,
    released: false,
    retryTimer: undefined,
    retryAttempt: 0,
    releasing: undefined,
    reclaimTimer: undefined,
    reclaiming: false,
  }
}

function hasOwedReports(state: ReporterState): boolean {
  return (
    (state.wantedState !== undefined && !state.stateSent) ||
    (state.wantedSession !== undefined && !state.sessionSent) ||
    (state.wantedMetadata !== undefined && !state.metadataSent) ||
    !state.labelSent
  )
}

function cancelRetryTimer(state: ReporterState): void {
  if (state.retryTimer !== undefined) clearTimeout(state.retryTimer)
  state.retryTimer = undefined
  state.retryAttempt = 0
}

function scheduleReporterRetry(state: ReporterState): void {
  if (state.released || state.retryTimer !== undefined) return
  state.retryAttempt += 1
  const wait = Math.min(RETRY_BASE_MS * 2 ** (state.retryAttempt - 1), RETRY_MAX_MS)
  state.retryTimer = setTimeout(() => {
    state.retryTimer = undefined
    flushReporter(state)
  }, wait)
  state.retryTimer.unref()
}

function trackReporterSend(state: ReporterState, send: Promise<boolean>, onFail: () => void): void {
  void send.then((delivered) => {
    if (!delivered) {
      onFail()
      scheduleReporterRetry(state)
      return
    }
    if (!hasOwedReports(state)) cancelRetryTimer(state)
  })
}

/**
 * Send what Herdr has not acknowledged. Each flag is set before the send and
 * cleared only by failure so the next publish retries only missing reports.
 */
function flushReporter(state: ReporterState): void {
  if (state.released) return
  if (state.wantedSession !== undefined && !state.sessionSent) {
    const report = state.wantedSession
    state.sessionSent = true
    trackReporterSend(
      state,
      state.client.reportSession({
        sessionId: report.sessionId,
        seq: state.nextSeq(),
        reason: report.reason,
      }),
      () => {
        state.sessionSent = false
      },
    )
  }
  if (state.wantedMetadata !== undefined && !state.metadataSent) {
    const tokens = state.wantedMetadata
    state.metadataSent = true
    trackReporterSend(state, state.client.reportMetadata(tokens), () => {
      state.metadataSent = false
    })
  }
  if (!state.labelSent) {
    // Ahead of state so the sidebar displays the block reason immediately.
    const label = state.wantedLabel
    state.labelSent = true
    trackReporterSend(state, state.client.reportStateLabel(label), () => {
      state.labelSent = false
    })
  }
  if (state.wantedState !== undefined && !state.stateSent) {
    const next = state.wantedState
    state.stateSent = true
    trackReporterSend(
      state,
      state.client.reportState({
        state: next.state,
        message: next.message,
        seq: state.nextSeq(),
        sessionId: state.sessionId,
      }),
      () => {
        state.stateSent = false
      },
    )
  }
}

async function reclaimReporterRow(state: ReporterState): Promise<void> {
  if (state.released || state.reclaiming || !state.client.enabled) return
  state.reclaiming = true
  try {
    const row = await state.client.readRow()
    if (row !== 'none') return
    state.stateSent = false
    state.sessionSent = false
    state.metadataSent = false
    state.labelSent = state.wantedLabel === undefined
    flushReporter(state)
  } finally {
    state.reclaiming = false
  }
}

function startReporterReclaim(state: ReporterState): void {
  if (state.reclaimTimer !== undefined || state.released || !state.client.enabled) return
  state.reclaimTimer = setInterval(() => void reclaimReporterRow(state), RECLAIM_INTERVAL_MS)
  state.reclaimTimer.unref()
}

function stopReporterReclaim(state: ReporterState): void {
  if (state.reclaimTimer === undefined) return
  clearInterval(state.reclaimTimer)
  state.reclaimTimer = undefined
}

function publishReporterState(state: ReporterState, force: boolean): void {
  const next = lifecycleReport({
    blockedCount: state.waits.size,
    blockedMessage: [...state.waits.values()].at(-1),
    driverRunning: state.driverRunning,
    backgroundRunning: state.backgroundRunning,
  })
  if (force || isReportChange(state.wantedState, next)) {
    state.wantedState = next
    state.stateSent = false
  }
  const label = stateLabelFor(next)
  if (label !== state.wantedLabel) {
    state.wantedLabel = label
    state.labelSent = false
  }
  flushReporter(state)
}

function releaseReporterSync(state: ReporterState): void {
  if (state.released) return
  state.released = true
  cancelRetryTimer(state)
  stopReporterReclaim(state)
  state.client.stop()
  // A fresh sequence drops stale post-exit claims on Herdr's side.
  releaseAgentSync(state.env, state.nextSeq())
}

export function createHerdrReporter(): HerdrReporter {
  const state = createReporterState()
  const reporter: HerdrReporter = {
    enabled: state.client.enabled,
    driver(status) {
      state.driverRunning = status === 'running'
      publishReporterState(state, false)
    },
    background(running) {
      state.backgroundRunning = running
      publishReporterState(state, false)
    },
    block(key, message) {
      state.waits.set(key, boundedMessage(message))
      publishReporterState(state, false)
    },
    unblock(key) {
      // Slot keys carry no owner identity: callers must avoid clearing replacement waits.
      state.waits.delete(key)
      publishReporterState(state, false)
    },
    session(input) {
      state.sessionId = input.id
      state.wantedSession = { sessionId: input.id, reason: input.reason }
      state.sessionSent = false
      state.wantedMetadata = {
        [METADATA_TOKENS.session]: input.id,
        [METADATA_TOKENS.cwd]: input.cwd,
      }
      state.metadataSent = false
      publishReporterState(state, true)
      startReporterReclaim(state)
    },
    publish(force = false) {
      publishReporterState(state, force)
    },
    releaseSync() {
      releaseReporterSync(state)
    },
    release() {
      if (state.released) return Promise.resolve()
      state.releasing ??= (async () => {
        state.client.stop()
        await state.client.settle()
        releaseReporterSync(state)
      })()
      return state.releasing
    },
    registerExitRelease() {
      const listener = (): void => releaseReporterSync(state)
      process.once('exit', listener)
      return () => {
        process.off('exit', listener)
      }
    },
  }
  return reporter
}

/**
 * Release the pane's agent row synchronously.
 *
 * The process is leaving, so an awaited report would be dropped with the event
 * loop and Herdr would keep showing a state nothing owns any more — a pane that
 * reads as blocked forever is worse than one that reads as ordinary. The CLI is
 * the only channel that still works at this point.
 *
 * `seq` is what makes the release land, so it is required rather than optional:
 * Herdr sequences reports per source and treats a release that cannot beat them
 * as stale, which would leave the row of a process that is already gone.
 *
 * The binary Herdr exported is tried first and the one on `PATH` second: the
 * exported path names the release that started this pane, and a multiplexer
 * upgraded while the pane ran can take that file away. A release that could not
 * spawn is silent by design, so the fallback is the only thing standing between
 * an exit and a row that reads as a live agent forever.
 */
function releaseAgentSync(env: HerdrEnvironment, seq: number): void {
  const paneId = env[HERDR_PANE_ID_VAR]
  if (
    env[HERDR_ENV_VAR] !== HERDR_ENV_FLAG ||
    paneId === undefined ||
    env[HERDR_SOCKET_PATH_VAR] === undefined
  )
    return
  const argv = [
    'pane',
    'release-agent',
    paneId,
    '--source',
    HERDR_SOURCE,
    '--agent',
    HERDR_AGENT,
    '--seq',
    String(seq),
  ]
  const exported = env[HERDR_BIN_PATH_VAR]
  for (const bin of exported === undefined || exported === FALLBACK_HERDR_BIN
    ? [FALLBACK_HERDR_BIN]
    : [exported, FALLBACK_HERDR_BIN]) {
    // Only a spawn that could not start the binary at all is worth a second try:
    // a CLI that ran and refused the release would refuse it the same way again.
    if (
      spawnSync(bin, argv, {
        env: { ...process.env, ...env },
        stdio: 'ignore',
        timeout: EXIT_RELEASE_TIMEOUT_MS,
      }).error === undefined
    )
      return
  }
}
