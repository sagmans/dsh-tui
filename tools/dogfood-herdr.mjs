#!/usr/bin/env node
/** Herdr's real terminal boundary exposes dispatch and lifecycle failures invisible to standalone PTYs. */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pty from 'node-pty'
import {
  applyHerdrStepInput,
  awaitHerdrStepPostconditions,
  HERDR_INPUT_FIELDS,
  parseHerdrArgs,
  stageHerdrScenarioFiles,
} from './dogfood-herdr-steps.mjs'
import { editorText } from './dogfood-observation.mjs'
import { buildAllowedEnv, buildStepObservation } from './dogfood-shared.mjs'
import { preparePtyLaunch } from './pty-launch.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCENARIOS = JSON.parse(readFileSync(join(ROOT, 'tools/dogfood-scenarios.json'), 'utf8'))
const INVENTORY = JSON.parse(readFileSync(join(ROOT, 'tools/feature-inventory.json'), 'utf8'))
const PROFILE = 'tui'
const PRIVATE_DIR_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600
const DEADLINE_MS = 30_000
const CLI_TIMEOUT_MS = 10_000
const READ_INTERVAL_MS = 100
const SETTLE_MS = 100
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024
const FREE_ENV = ['PATH', 'LANG', 'LC_ALL', 'SystemRoot', 'USER', 'LOGNAME', 'SHELL']
const KEY_NAMES = { escape: 'esc', backspace: 'backspace', pageup: 'pageup', pagedown: 'pagedown' }
const EXIT_MARKER = 'HERDR_DOGFOOD_EXIT'
const SHELL_MARKER = 'HERDR_DOGFOOD_SHELL_RESTORED'
const SESSION_PREFIX = 'dsh-dogfood-'
const EVIDENCE_PREFIX = '/var/tmp/dsh-tui-herdr-'
const TERMINAL = 'xterm-256color'
const CONTROL_COLS = 100
const CONTROL_ROWS = 40
const ENABLED = '1'
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 }
const PRIVATE_CONFIG = `${[
  'onboarding = false',
  '[terminal]',
  'default_shell = "/bin/sh"',
  'shell_mode = "non_login"',
  '[experimental]',
  'allow_nested = true',
  '[update]',
  'version_check = false',
  'manifest_check = false',
  '[ui.toast]',
  'delivery = "off"',
].join('\n')}\n`

const options = process.argv.slice(2)
const { paid, selected, option } = parseHerdrArgs(options, SCENARIOS)
if (process.env.HERDR_ENV !== ENABLED)
  throw new Error('herdr dogfood: requires a Herdr-managed caller pane')
const evidence = realpathSync(mkdtempSync(EVIDENCE_PREFIX))
chmodSync(evidence, PRIVATE_DIR_MODE)
const session = SESSION_PREFIX + evidence.split('-').at(-1).toLowerCase()
const config = join(evidence, 'herdr.toml')
writeFileSync(config, PRIVATE_CONFIG, { mode: PRIVATE_FILE_MODE })
const parentEnv = { ...process.env }
const serverHome = join(evidence, 'herdr-home')
mkdirSync(serverHome, { mode: PRIVATE_DIR_MODE })
const sessionEnv = buildAllowedEnv(FREE_ENV)
// macOS user-service startup needs the real account home; XDG state and the test config stay isolated.
sessionEnv.HOME = process.env.HOME
sessionEnv.XDG_CONFIG_HOME = serverHome
sessionEnv.XDG_STATE_HOME = serverHome
sessionEnv.TERM = TERMINAL
sessionEnv.HERDR_ENV = ENABLED
sessionEnv.HERDR_CONFIG_PATH = config
sessionEnv.HERDR_SESSION = session
const quote = (value) => `'${String(value).replaceAll("'", "'\"'\"'")}'`
const observations = new Map()
const results = []
let ownedSession
let control
let controlExit
let controlBytes = 0
let pane
let started = false
let cleanup = 'not-started'
let cancelled
let cleaning = false
const cleanupErrors = []
const signalHandlers = Object.fromEntries(
  Object.keys(SIGNAL_EXIT_CODES).map((signal) => [
    signal,
    () => {
      cancelled ??= signal
    },
  ]),
)
for (const [signal, handler] of Object.entries(signalHandlers)) process.on(signal, handler)
const herdrVersion = cli(['--version'], parentEnv).trim()

function cli(args, env = sessionEnv) {
  const result = spawnSync('herdr', args, {
    env,
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES,
  })
  if (result.error || result.status !== 0)
    throw new Error(
      `herdr dogfood: ${args.join(' ')}: ${result.error?.message ?? result.stderr.trim()}`,
    )
  return result.stdout
}
const json = (args, env) => JSON.parse(cli(args, env))
const save = (path, content) => writeFileSync(path, content, { mode: PRIVATE_FILE_MODE })
const visible = () => cli(['pane', 'read', pane, '--source', 'visible', '--format', 'text'])
const normalized = (text) => text.replace(/\s+/gu, ' ')
const key = (name) => cli(['pane', 'send-keys', pane, KEY_NAMES[name] ?? name])

async function wait(predicate, label, read = visible) {
  const deadline = Date.now() + DEADLINE_MS
  let last = ''
  while (Date.now() < deadline) {
    if (cancelled && !cleaning) throw new Error(`herdr dogfood: cancelled by ${cancelled}`)
    if (!cleaning && controlExit !== undefined)
      throw new Error('herdr dogfood: control terminal exited prematurely')
    if (!cleaning && controlBytes > MAX_OUTPUT_BYTES)
      throw new Error('herdr dogfood: control output budget exceeded')
    last = read()
    if (predicate(last)) {
      await delay(SETTLE_MS)
      const settled = read()
      if (predicate(settled)) return settled
    }
    await delay(READ_INTERVAL_MS)
  }
  throw new Error(`herdr dogfood: timed out waiting for ${label}; current screen: ${last}`)
}

function clean(path) {
  const canonical = realpathSync(path)
  if (!canonical.startsWith(evidence + sep))
    throw new Error('herdr dogfood: refusing unsafe cleanup')
  rmSync(canonical, { recursive: true })
}

function launchHerdrScenarioPane(scenario, folder, home, workspace, env) {
  const launch = preparePtyLaunch({
    home,
    env,
    launcher: options.includes('--launcher') ? option('--launcher') : '',
  })
  const exitFile = join(folder, 'exit-code')
  const script = join(folder, 'launch.sh')
  const command = [
    'env',
    '-i',
    ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    launch.command,
    ...launch.argsPrefix,
    '--profile',
    PROFILE,
    ...(scenario.args ?? []),
  ]
    .map(quote)
    .join(' ')
  save(
    script,
    `#!/bin/sh\ncd ${quote(workspace)} || exit 1\n${command}\ncode=$?\nprintf '%s\\n' "$code" > ${quote(exitFile)}\nprintf '%s %s\\n' ${quote(EXIT_MARKER)} "$code"\n`,
  )
  cli(['pane', 'run', pane, `sh ${quote(script)}`])
  return exitFile
}

async function initializeHerdrScenario(scenario, folder) {
  await wait((text) => text.includes('ready') && text.includes('tui-session-'), 'ready session')
  cli(['pane', 'send-text', pane, '/status'])
  key('ctrl+s')
  await wait((text) => normalized(text).includes('tokens in 0 out 0'), 'initial status receipt')
  save(join(folder, '000.txt'), visible())
  if (scenario.herdrIntegration) save(join(folder, 'agent-before.json'), cli(['pane', 'get', pane]))
  if (!paid) return
  const route = `${option('--provider')}/${option('--model')}`
  cli(['pane', 'send-text', pane, `/model ${route}/${option('--effort')}`])
  key('ctrl+s')
  await wait((text) => normalized(text).includes(`model set to ${route}`), 'explicit paid model')
  cli(['pane', 'send-text', pane, '/status'])
  key('ctrl+s')
  await wait(
    (text) => normalized(text).includes(`model ${route} (${option('--effort')})`),
    'explicit paid model and effort readback',
  )
}

async function verifyHerdrScenarioCompletion(scenario, folder, exitFile) {
  if (!existsSync(exitFile)) {
    key('ctrl+c')
    key('ctrl+u')
    cli(['pane', 'send-text', pane, '/quit'])
    key('ctrl+s')
  }
  await wait(() => existsSync(exitFile), 'durable process exit')
  if (readFileSync(exitFile, 'utf8').trim() !== String(scenario.expectExit ?? 0))
    throw new Error('herdr dogfood: unexpected process exit')
  cli(['pane', 'run', pane, `printf '%s\\n' ${quote(SHELL_MARKER)}`])
  await wait((text) => text.includes(SHELL_MARKER), 'usable shell restoration')
  save(join(folder, 'final.txt'), visible())
}

async function run(scenario) {
  const steps = []
  let reportedSession
  observations.set(scenario.id, steps)
  const folder = join(evidence, scenario.id)
  const home = paid ? realpathSync(option('--home')) : join(folder, 'home')
  const workspace = join(folder, 'workspace')
  const env = stageHerdrScenarioFiles({
    root: ROOT,
    paid,
    pane,
    serverHome,
    ownedSession,
    scenario,
    folder,
    home,
    workspace,
    save,
  })
  const exitFile = launchHerdrScenarioPane(scenario, folder, home, workspace, env)
  try {
    await initializeHerdrScenario(scenario, folder)
    for (let i = 0; i < scenario.steps.length; i++) {
      const step = scenario.steps[i]
      const observation = buildStepObservation(step, i, scenario.id, HERDR_INPUT_FIELDS)
      steps.push(observation)
      const before = visible()
      await applyHerdrStepInput({
        step,
        index: i,
        paid,
        pane,
        workspace,
        inventory: INVENTORY,
        folder,
        cli,
        json,
        key,
        wait,
        save,
      })
      reportedSession = await awaitHerdrStepPostconditions({
        step,
        index: i,
        scenario,
        before,
        reportedSession,
        pane,
        workspace,
        folder,
        observation,
        cli,
        wait,
        save,
        visible,
        normalized,
        editorText,
      })
    }
    await verifyHerdrScenarioCompletion(scenario, folder, exitFile)
  } catch (error) {
    try {
      save(join(folder, 'failed.txt'), visible())
    } catch (observationError) {
      console.error(observationError.message)
    }
    throw error
  } finally {
    if (!paid && existsSync(exitFile)) clean(home)
  }
}

const report = () =>
  save(
    join(evidence, 'report.json'),
    `${JSON.stringify(
      {
        transport: 'herdr',
        cost: paid ? 'paid' : 'free',
        selectedModel: paid
          ? { provider: option('--provider'), model: option('--model'), effort: option('--effort') }
          : null,
        session,
        resources: {
          controllerPid: control?.pid,
          controlExit,
          controlBytes,
          pane,
          started,
          ownedSession,
        },
        cleanup,
        cleanupErrors,
        cancelled: cancelled ?? null,
        runtime: { node: process.version, platform: process.platform, arch: process.arch },
        preconditions: {
          managedCaller: process.env.HERDR_ENV === ENABLED,
          credentials: paid
            ? 'private selected credential; inherited credentials excluded'
            : 'excluded',
          profileHome: 'private',
          shell: 'non_login',
          serverHome: 'account HOME; private XDG; remote update checks disabled',
        },
        revision: spawnSync('git', ['rev-parse', 'HEAD'], {
          cwd: ROOT,
          encoding: 'utf8',
        }).stdout.trim(),
        dirty:
          spawnSync('git', ['status', '--porcelain'], {
            cwd: ROOT,
            encoding: 'utf8',
          }).stdout.trim() !== '',
        herdrVersion,
        scenarios: results.map((row) => ({ ...row, steps: observations.get(row.id) ?? [] })),
        featureCoverage: INVENTORY.features.map((feature) => ({
          id: feature.id,
          scenarios: feature.scenarios.map((id) => ({
            id,
            status: results.find((row) => row.id === id)?.status ?? 'not-run-on-herdr',
          })),
        })),
        limits: [
          'Current pane cells and durable effects only; no physical keyboard or hardware-latency proof.',
          'Shell usability is restoration evidence; standalone PTY gate owns raw escape restoration assertions.',
        ],
      },
      null,
      2,
    )}\n`,
  )

console.log(
  `herdr dogfood: ${paid ? 'PAID (explicit demand)' : 'free, credential-free'}; evidence ${evidence}`,
)
try {
  cli(['config', 'check'])
  control = pty.spawn('herdr', ['--session', session], {
    name: TERMINAL,
    cols: CONTROL_COLS,
    rows: CONTROL_ROWS,
    cwd: evidence,
    env: sessionEnv,
  })
  control.onData((data) => {
    controlBytes += Buffer.byteLength(data)
  })
  control.onExit((result) => {
    controlExit = result
  })
  started = true
  await wait(
    (text) => {
      try {
        return JSON.parse(text).result.panes.length > 0
      } catch {
        return false
      }
    },
    'named session readiness',
    () => {
      try {
        return cli(['pane', 'list'])
      } catch {
        return ''
      }
    },
  )
  const managed = json(['session', 'list', '--json'])
  ownedSession = (Array.isArray(managed) ? managed : managed.sessions)?.find(
    (row) => row.name === session,
  )
  if (ownedSession === undefined) throw new Error('herdr dogfood: owned session metadata absent')
  save(join(evidence, 'session.json'), `${JSON.stringify(ownedSession, null, 2)}\n`)
  const anchor = json(['pane', 'list']).result.panes[0].pane_id
  for (const scenario of selected) {
    try {
      pane = json(['pane', 'split', anchor, '--direction', 'down', '--cwd', evidence, '--no-focus'])
        .result.pane.pane_id
      cli(['pane', 'zoom', pane, '--on'])
      await run(scenario)
      cli(['pane', 'close', pane])
      results.push({ id: scenario.id, status: 'passed', assertions: scenario.steps.length })
      console.log(`herdr dogfood: PASS ${scenario.id}`)
    } catch (error) {
      results.push({ id: scenario.id, status: 'failed', error: error.message })
      console.error(error.message)
      process.exitCode = 1
      break
    }
    report()
  }
} catch (error) {
  save(
    join(evidence, 'startup-control.json'),
    JSON.stringify({ pid: control?.pid, controlExit, controlBytes }, null, 2),
  )
  console.error(error.message)
  process.exitCode = 1
} finally {
  cleaning = true
  const attempt = (operation) => {
    try {
      operation()
    } catch (error) {
      cleanupErrors.push(error.message)
      console.error(error.message)
    }
  }
  if (started) {
    let owned
    attempt(() => {
      const current = json(['session', 'list', '--json'])
      owned = (Array.isArray(current) ? current : current.sessions)?.find(
        (row) => row.name === session,
      )
    })
    if (owned?.running) attempt(() => cli(['session', 'stop', session, '--json']))
    if (owned) attempt(() => cli(['session', 'delete', session, '--json']))
    attempt(() => {
      const listed = json(['session', 'list', '--json'])
      const sessions = Array.isArray(listed) ? listed : listed.sessions
      if (!Array.isArray(sessions) || sessions.some((row) => row.name === session))
        throw new Error('herdr dogfood: owned session survived cleanup')
    })
  }
  if (control) {
    if (controlExit === undefined) attempt(() => control.kill('SIGTERM'))
    try {
      await wait(
        (text) => text === 'exited',
        'owned control terminal exit',
        () => (controlExit === undefined ? 'running' : 'exited'),
      )
    } catch (error) {
      cleanupErrors.push(error.message)
      console.error(error.message)
    }
  }
  for (const scenario of selected) {
    const home = join(evidence, scenario.id, 'home')
    if (existsSync(home)) attempt(() => clean(home))
  }
  cleanup = cleanupErrors.length ? 'failed' : 'verified'
  if (cleanupErrors.length) process.exitCode = 1
  if (cancelled) process.exitCode = SIGNAL_EXIT_CODES[cancelled]
  report()
  for (const [signal, handler] of Object.entries(signalHandlers))
    process.removeListener(signal, handler)
}
console.log(
  `herdr dogfood: ${results.filter((row) => row.status === 'passed').length}/${selected.length} passed; cleanup ${cleanup}`,
)
