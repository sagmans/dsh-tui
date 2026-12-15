/** Credential-free mounted-session evidence protects clocks and job ownership without model billing. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeDuration } from '../../lib/jobs.js'

const START_DELAY_MS = 2000
const TURN = 1
const STEP = 1
const POLL_MS = 100
const READY_TIMEOUT_MS = 10000
const CANCEL_WAIT_TIMEOUT_MS = 1000
const TOOL_MS = 4000
const RECEIPT_MS = 7000
const PRIVATE_MODE = 0o600
const CALL_ID = 'timer-probe-call'
const RESULT_ID = 'timer-probe-result'
const SUB_CALL_ID = 'timer-probe-dispatch'
const CHILD_ID = 'timer-probe-child'
const CHILD_RUN = 'timer-probe-run'
const TOOL_LABEL = 'timer-probe-tool'
const CHILD_TOOL_LABEL = 'timer-probe-child-tool'
const CHILD_CALL = 'timer-probe-child-call'
const CHILD_RESULT = 'timer-probe-child-result'
// Native assistant rows require model attribution even for test-owned event production.
const SOURCE_KIND = 'model'
const SOURCE_PROVIDER = 'timer-probe'
const SOURCE_MODEL = 'timer-probe'
const SOURCE_STREAM = []
const JOB_LABEL = 'timer-probe-job'
const OUTPUT = 'timer-probe-output'
const RECEIPT = 'timer-probe-check-complete'
const RECEIPT_FILE = 'timer-probe.json'
const BOUNDARIES = [0, 119500, 3599500]

/** Emit the deterministic four-event `run_code` turn start shared by parent and child sessions. */
function startRunCodeTurn(session, { callId, code, description }) {
  const argumentsText = JSON.stringify({ code, description })
  session.append('turn/start', { turn: TURN })
  session.append('step/start', { turn: TURN, step: STEP })
  session.append(
    'assistant/message',
    {
      turn: TURN,
      step: STEP,
      stream: SOURCE_STREAM,
      message: {
        id: callId,
        role: 'assistant',
        source: { kind: SOURCE_KIND, provider: SOURCE_PROVIDER, model: SOURCE_MODEL },
        content: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: argumentsText }],
      },
    },
    { surfaceOp: 'append' },
  )
  session.append('tool/call', {
    turn: TURN,
    step: STEP,
    callId,
    name: 'run_code',
    arguments: argumentsText,
  })
}

/** Emit the matching three-event `run_code` turn completion shared by parent and child sessions. */
function finishRunCodeTurn(session, { callId, resultId }) {
  session.append(
    'tool/result',
    {
      turn: TURN,
      step: STEP,
      message: {
        id: resultId,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: OUTPUT }],
        isError: false,
      },
    },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn: TURN, step: STEP })
  session.append('turn/end', { turn: TURN, reason: { type: 'completed' } })
}

/**
 * Create, prepare, and flush writable child `SessionData` on harness 0.3+.
 * Keeps ownership local until flush completes so dispose cannot race flush or
 * double-close; callers retain synchronous `enter`/`announce` rollback ownership.
 */
async function prepareProbeChildSession(sessions, sessionData, isDisposed) {
  const data = await sessionData.create(CHILD_ID, { cwd: process.cwd() })
  try {
    if (isDisposed()) {
      await data.close()
      return undefined
    }
    const child = sessions.prepare(data, { mode: 'create' })
    await data.flush()
    if (isDisposed()) {
      await data.close()
      return undefined
    }
    return { child, data }
  } catch (error) {
    await data.close().catch(() => {})
    throw error
  }
}

/** Start one deterministic owned background job for output-cursor and ownership assertions. */
function startProbeJob(registry, sessionId) {
  const done = Promise.withResolvers()
  return registry.start({
    kind: 'bash',
    label: JOB_LABEL,
    owner: sessionId,
    run: (job) => {
      job.append(OUTPUT)
      return {
        cancel: () => {
          // Awaited fixture completion must not wake a credential-free model.
          void registry.wait(job.id, CANCEL_WAIT_TIMEOUT_MS, sessionId).catch((error) => {
            // A broken waiter must fail the gate instead of hiding an inference attempt.
            setImmediate(() => {
              throw error
            })
          })
          done.resolve({ status: 'killed' })
        },
        done: done.promise,
      }
    },
  })
}

/** Complete the parent PTC dispatch and turn after the first probe interval. */
function completeParentTurn(ctx, session) {
  // Duplicate service delivery must not replace the start time of an existing run.
  ctx.emit('subagent/start', { runId: CHILD_RUN, id: CHILD_ID, provider: 'timer-probe' })
  session.append('tool/ptc-dispatch', {
    rootCallId: CALL_ID,
    parentCallId: CALL_ID,
    subCallId: SUB_CALL_ID,
    name: 'bash',
    arguments: { command: 'timer-probe' },
    content: [{ type: 'text', text: OUTPUT }],
    isError: false,
  })
  finishRunCodeTurn(session, { callId: CALL_ID, resultId: RESULT_ID })
}

/** Finish the child session, verify job ownership/retention, and emit the probe receipt. */
function completeChildAndReceipt(ctx, child, registry, jobId, sessionId) {
  finishRunCodeTurn(child, { callId: CHILD_CALL, resultId: CHILD_RESULT })
  // UI reads cannot consume the model's independent output cursor.
  const read = registry.read(jobId, sessionId)
  const retainedOutput = read.chunks.map((chunk) => chunk.text).join('')
  let rejectsOtherOwner = false
  try {
    registry.get(jobId, 'timer-probe-other-session')
  } catch {
    rejectsOtherOwner = true
  }
  writeFileSync(
    join(process.cwd(), RECEIPT_FILE),
    JSON.stringify({
      jobId,
      retainedOutput,
      rejectsOtherOwner,
      durations: BOUNDARIES.map((ms) => describeDuration(ms)),
    }),
    { mode: PRIVATE_MODE },
  )
  ctx.emit('subagent/end', {
    runId: CHILD_RUN,
    id: CHILD_ID,
    provider: 'timer-probe',
    stopReason: 'completed',
  })
  ctx.emit('subagent/end', {
    runId: RECEIPT,
    id: RECEIPT,
    provider: RECEIPT,
    stopReason: 'completed',
  })
}

/** The installed registry and session publish real lifecycle effects; only their workload is deterministic. */
export function apply(ctx) {
  const timers = new Set()
  let disposed = false
  let leaveChild
  let childData
  const deadline = Date.now() + READY_TIMEOUT_MS
  const later = (work, ms) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (disposed) return
      Promise.resolve(work()).catch((error) => {
        setImmediate(() => {
          throw error
        })
      })
    }, ms)
    timers.add(timer)
  }
  ctx.on('dispose', () => {
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    leaveChild?.()
    leaveChild = undefined
    const owned = childData
    childData = undefined
    void owned?.close().catch(() => {})
  })
  const begin = async () => {
    const sessionId = ctx.get('tuiStartup')?.sessionId
    const sessions = ctx.get('sessions')
    const sessionData = ctx.get('sessionData')
    const session = sessions?.get(sessionId)
    const agent = ctx.get('agents')?.get(sessionId)
    const registry = ctx.get('jobs')
    if (!sessions || !sessionData || !session || !agent || !registry) {
      if (Date.now() >= deadline)
        throw new Error('timer-probe: session services did not become ready')
      later(begin, POLL_MS)
      return
    }
    startRunCodeTurn(session, {
      callId: CALL_ID,
      code: 'return await tools.bash({ command: "timer-probe" })',
      description: TOOL_LABEL,
    })
    session.append('tool/ptc-dispatch-start', {
      rootCallId: CALL_ID,
      parentCallId: CALL_ID,
      subCallId: SUB_CALL_ID,
      name: 'bash',
      arguments: { command: 'timer-probe' },
    })
    // A stored child supplies real view-switch replay without requesting inference.
    const prepared = await prepareProbeChildSession(sessions, sessionData, () => disposed)
    if (prepared === undefined) return
    if (disposed) {
      await prepared.data.close().catch(() => {})
      return
    }
    childData = prepared.data
    leaveChild = sessions.enter(prepared.child)
    sessions.announce(prepared.child)
    startRunCodeTurn(prepared.child, {
      callId: CHILD_CALL,
      code: 'return null',
      description: CHILD_TOOL_LABEL,
    })
    if (disposed) return
    ctx.emit('subagent/start', { runId: CHILD_RUN, id: CHILD_ID, provider: 'timer-probe' })
    const jobId = startProbeJob(registry, sessionId)
    later(() => completeParentTurn(ctx, session), TOOL_MS)
    later(
      () => completeChildAndReceipt(ctx, prepared.child, registry, jobId, sessionId),
      RECEIPT_MS,
    )
  }
  later(begin, START_DELAY_MS)
}
