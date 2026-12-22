#!/usr/bin/env node
/** Exercise the installed Harness and linked TUI through real PTY input, never imported handlers. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ENABLED_ENV_VALUE,
  EVIDENCE_PREFIX,
  EXIT_GRACE_MS,
  FREE_ENV,
  PERMISSION_MODE,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  parseDogfoodCli,
  TERMINAL_NAME,
} from './dogfood-constants.mjs'
import { prepareHome, runInvocationScenario, stageScenarioEnvironment } from './dogfood-probes.mjs'
import { createPtyHarness, executePtyScenario } from './dogfood-pty.mjs'
import { validateInventoryAndScenarios, writeDogfoodReport } from './dogfood-report.mjs'
import { buildAllowedEnv } from './dogfood-shared.mjs'
import { runFreeTransports } from './dogfood-transports.mjs'
import { saveProfilingEvidence, verifyProfilingEvidence } from './profiling-evidence.mjs'
import { verifyProfilingFailure, verifyProfilingRetention } from './profiling-retention.mjs'
import { preparePtyLaunch } from './pty-launch.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCENARIOS = JSON.parse(readFileSync(join(ROOT, 'tools/dogfood-scenarios.json'), 'utf8'))
const INVENTORY = JSON.parse(readFileSync(join(ROOT, 'tools/feature-inventory.json'), 'utf8'))

validateInventoryAndScenarios(ROOT, SCENARIOS, INVENTORY)
const { paid, selected, option, supplied, deadlineMs } = parseDogfoodCli(
  process.argv.slice(2),
  SCENARIOS,
)

// node-pty's macOS prebuild can lose its execute bit without needing a dependency reinstall.
if (process.platform === 'darwin') {
  const require = createRequire(import.meta.url)
  const helper = join(
    dirname(require.resolve('node-pty/package.json')),
    'prebuilds',
    `${process.platform}-${process.arch}`,
    'spawn-helper',
  )
  if (existsSync(helper)) chmodSync(helper, statSync(helper).mode | 0o755)
}
const evidence = realpathSync(mkdtempSync(join(tmpdir(), EVIDENCE_PREFIX)))
chmodSync(evidence, PRIVATE_DIR_MODE)

const observations = new Map()
const results = []
let herdr = {
  status: paid ? 'paid-not-run' : 'environment-not-run',
  reason: paid
    ? 'Paid verification runs only the explicitly selected scenario.'
    : 'Requires HERDR_ENV=1 and the installed Herdr CLI.',
}
let tmux = {
  status: paid ? 'paid-not-run' : 'environment-not-run',
  reason: 'Requires an installed tmux CLI.',
}

const report = () =>
  writeDogfoodReport({
    root: ROOT,
    evidence,
    paid,
    scenarios: SCENARIOS,
    inventory: INVENTORY,
    results,
    observations,
    herdr,
    tmux,
  })

function clean(home) {
  const canonical = realpathSync(home)
  if (!canonical.startsWith(evidence + sep) || canonical === evidence)
    throw new Error('dogfood: refusing unsafe scratch cleanup')
  rmSync(canonical, { recursive: true, force: true })
}

function prepareScenarioRuntime(scenario, reused, folder, home, workspace) {
  const osHome = join(folder, 'os-home')
  const scratchTemp = join(folder, 'tmp')
  mkdirSync(workspace, { recursive: true, mode: PRIVATE_DIR_MODE })
  mkdirSync(osHome, { mode: PRIVATE_DIR_MODE })
  mkdirSync(scratchTemp, { mode: PRIVATE_DIR_MODE })
  const safeFile = stageScenarioEnvironment({
    root: ROOT,
    scenario,
    reused,
    paid,
    home,
    folder,
    workspace,
  })
  const env = buildAllowedEnv(FREE_ENV)
  const launch = preparePtyLaunch({
    home,
    launcher: supplied('--launcher') ? option('--launcher') : '',
    env,
  })
  const childEnv = {
    ...env,
    HOME: osHome,
    DSH_HOME: home,
    TMPDIR: scratchTemp,
    TMP: scratchTemp,
    TEMP: scratchTemp,
    DSH_PERMISSION_MODE: PERMISSION_MODE,
    DSH_TELEMETRY_DISABLED: ENABLED_ENV_VALUE,
    TERM: TERMINAL_NAME,
  }
  if (scenario.editor)
    childEnv.VISUAL =
      scenario.editor === 'missing'
        ? join(workspace, 'missing-editor')
        : `${JSON.stringify(process.execPath)} ${JSON.stringify(join(ROOT, 'tools/dogfood-editor.mjs'))}`
  return { safeFile, launch, childEnv }
}

async function run(scenario, reused) {
  const steps = []
  observations.set(scenario.id, steps)
  const folder = join(evidence, scenario.id)
  mkdirSync(folder, { recursive: true, mode: PRIVATE_DIR_MODE })
  const profilingEvidence = (contents, name) => saveProfilingEvidence(folder, contents, name)
  const home =
    reused?.home ??
    (paid ? realpathSync(option('--home')) : prepareHome(ROOT, evidence, scenario.id))
  const workspace = reused?.workspace ?? join(folder, 'workspace')
  const { safeFile, launch, childEnv } = prepareScenarioRuntime(
    scenario,
    reused,
    folder,
    home,
    workspace,
  )
  if (scenario.invocation) {
    runInvocationScenario({
      root: ROOT,
      scenario,
      home,
      folder,
      workspace,
      childEnv,
      launch,
      deadlineMs,
      supplied,
      option,
      profilingEvidence,
      paid,
      reused,
      clean,
    })
    return
  }
  const harness = createPtyHarness(scenario, launch, childEnv, workspace, deadlineMs)
  const snapshot = (index) =>
    writeFileSync(
      join(folder, `${String(index).padStart(3, '0')}.txt`),
      `${harness.screen.text()}\n`,
      { mode: PRIVATE_FILE_MODE },
    )
  let failed
  try {
    await executePtyScenario({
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
      runContinuation: run,
    })
  } catch (error) {
    writeFileSync(join(folder, 'failed.txt'), `${harness.screen.text()}\n`, {
      mode: PRIVATE_FILE_MODE,
    })
    failed = error
  } finally {
    await finalizePtyScenarioRun(
      harness,
      folder,
      home,
      failed,
      scenario,
      profilingEvidence,
      paid,
      reused,
    )
  }
  if (failed) throw failed
}

async function finalizePtyScenarioRun(
  harness,
  folder,
  home,
  failed,
  scenario,
  profilingEvidence,
  paid,
  reused,
) {
  if (harness.getStatus() === undefined) {
    harness.child.kill('SIGTERM')
    let watchdog
    await Promise.race([
      harness.exit.promise,
      new Promise((resolveExit) => {
        watchdog = setTimeout(() => {
          harness.child.kill('SIGKILL')
          resolveExit()
        }, EXIT_GRACE_MS)
      }),
    ])
    clearTimeout(watchdog)
  }
  writeFileSync(join(folder, 'terminal.ansi'), harness.getRaw(), { mode: PRIVATE_FILE_MODE })
  writeFileSync(join(folder, 'final.txt'), `${harness.screen.text()}\n`, {
    mode: PRIVATE_FILE_MODE,
  })
  if (failed && scenario.profiling !== undefined) {
    try {
      verifyProfilingEvidence(
        home,
        scenario.profiling,
        harness.getRaw(),
        harness.getStatus()?.exitCode,
        profilingEvidence,
      )
    } catch {
      // Capture follows child shutdown; secondary validation must not replace the original PTY failure.
    }
  }
  if (!paid && !reused) clean(home)
}

console.log(
  `dogfood: ${paid ? 'PAID (explicit demand)' : 'free, credential-free'}; evidence ${evidence}`,
)
for (const scenario of selected) {
  try {
    let failure
    try {
      await run(scenario)
    } catch (error) {
      failure = error
    }
    if (scenario.profiling?.expectedFailure)
      verifyProfilingFailure(
        join(evidence, scenario.id),
        failure,
        scenario.profiling.expectedFailure,
      )
    else if (failure) throw failure
    if (scenario.profiling?.retentionProof) verifyProfilingRetention(join(evidence, scenario.id))
    results.push({ id: scenario.id, status: 'passed', assertions: scenario.steps?.length ?? 1 })
    console.log(`dogfood: PASS ${scenario.id}`)
  } catch (error) {
    results.push({ id: scenario.id, status: 'failed', error: error.message })
    console.error(error.message)
    process.exitCode = 1
  }
  report()
}
;({ herdr, tmux } = runFreeTransports({
  root: ROOT,
  paid,
  portableFailed: Boolean(process.exitCode),
  scenario: supplied('--scenario') ? option('--scenario') : undefined,
  launcher: supplied('--launcher') ? option('--launcher') : undefined,
}))
report()
console.log(`dogfood: Herdr ${herdr.status}${herdr.reason ? `; ${herdr.reason}` : ''}`)
console.log(`dogfood: tmux ${tmux.status}${tmux.reason ? `; ${tmux.reason}` : ''}`)
console.log(
  `dogfood: ${results.filter((row) => row.status === 'passed').length}/${selected.length} scenarios passed; paid scenarios ${paid ? 'requested' : 'not run'}`,
)
