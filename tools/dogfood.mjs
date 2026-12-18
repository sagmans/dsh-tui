#!/usr/bin/env node
/** Exercise the installed Harness and linked TUI through real PTY input, never imported handlers. */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
// A named import: js-yaml 5 drops the default export that 4.x also offered.
import { dump as dumpYaml } from 'js-yaml'
import pty from 'node-pty'
import { ACTION_CATALOG } from '../lib/input/action-catalog.js'
import { LOCAL_COMMANDS } from '../lib/input/submission.js'
import { PALETTE_NAMES, TUI_TOKENS } from '../lib/theme-tokens.js'
import {
  framePostconditionLabel,
  hasFramePostcondition,
  matchesFramePostconditions,
  validateScenarioAddedPostconditions,
} from './dogfood-observation.mjs'
import { runFreeTransports } from './dogfood-transports.mjs'
import { saveProfilingEvidence, verifyProfilingEvidence } from './profiling-evidence.mjs'
import { verifyProfilingFailure, verifyProfilingRetention } from './profiling-retention.mjs'
import { preparePtyLaunch } from './pty-launch.mjs'
import { PtyScreen } from './pty-screen.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const ENTER_ALTERNATE_SCREEN = '\x1b[?1049h'
const REJECTED_STARTUP_SCREEN_ERROR = 'dogfood: rejected configuration entered the alternate screen'
const SCENARIOS = JSON.parse(readFileSync(join(ROOT, 'tools/dogfood-scenarios.json'), 'utf8'))
const INVENTORY = JSON.parse(readFileSync(join(ROOT, 'tools/feature-inventory.json'), 'utf8'))
if (
  JSON.stringify(INVENTORY.commands.map((row) => row.command).sort()) !==
  JSON.stringify([...LOCAL_COMMANDS].sort())
)
  throw new Error('dogfood: command inventory drifted')
if (
  JSON.stringify(INVENTORY.actions.map((row) => [row.id, row.defaultKeys])) !==
  JSON.stringify(ACTION_CATALOG.map((row) => [row.id, row.defaultKeys]))
)
  throw new Error('dogfood: action inventory drifted')
if (
  JSON.stringify(INVENTORY.appearance.tokens) !== JSON.stringify(TUI_TOKENS) ||
  JSON.stringify(INVENTORY.appearance.paletteNames) !== JSON.stringify(PALETTE_NAMES)
)
  throw new Error('dogfood: appearance inventory drifted')
for (const scenario of [...SCENARIOS.free, ...SCENARIOS.paid]) {
  if (!/^[a-z][a-z0-9-]*$/u.test(scenario.id)) throw new Error('dogfood: invalid scenario id')
  validateScenarioAddedPostconditions(scenario)
}
for (const feature of INVENTORY.features) {
  for (const source of feature.sources)
    if (!existsSync(join(ROOT, source))) throw new Error(`dogfood: missing feature owner ${source}`)
  for (const id of feature.scenarios)
    if (
      ![
        ...SCENARIOS.free,
        ...SCENARIOS.paid,
        ...SCENARIOS.manual,
        ...(SCENARIOS.herdr ?? []),
        ...(SCENARIOS.herdrPaid ?? []),
        ...(SCENARIOS.tmux ?? []),
      ].some((row) => row.id === id)
    )
      throw new Error(`dogfood: missing scenario ${id} for ${feature.id}`)
}
for (const scenario of SCENARIOS.free) {
  if (scenario.catalog)
    scenario.steps = INVENTORY.actions
      .flatMap((row) => [
        { command: `/keys ${row.layer}`, expect: 'actions' },
        { type: row.id, expect: `${row.id} =` },
        { key: 'escape', absent: 'actions' },
      ])
      .concat([{ command: '/quit', exit: true }])
}
const PROFILE = 'tui'
const PACKAGE = '@sagmans/dsh-tui'
const BASE = '@deepseek-ai/dsh-base'
const TIMER_PROBE_PACKAGE = 'dsh-tui-timer-probe'
const PROFILING_CRASH_PLUGIN = 'dogfood-profiling-crash.mjs'
const PROFILING_EXIT_PLUGIN = 'dogfood-profiling-exit.mjs'
const PROFILING_PROBE_ID = 'profiling-probe'
const INACTIVE_PLUGIN_SCENARIO = 'inactive-plugin'
const INACTIVE_PLUGIN = 'dogfood-inactive-plugin.mjs'
const INACTIVE_FAILED_ID = 'inactive-failed-probe'
const INACTIVE_PENDING_ID = 'inactive-pending-probe'
const INACTIVE_MISSING_SERVICE = 'dogfoodMissingService'
const FAILURE_NOTICES_PLUGIN = 'dogfood-failure-notices.mjs'
const FAILURE_NOTICES_PROBE_ID = 'failure-notices-probe'
const FAILURE_NOTICES_SCENARIO = 'export-failure-notices'
// Commands of the test-owned row: they fail at once and never reach a model route, so a free run stays free.
const FAILURE_NOTICES_COMMANDS = [
  '/failure-throw',
  '/failure-refuse',
  '/failure-lock',
  '/outside-success',
]
const PROFILING_PROBE_CONFIGURATION_ERROR =
  'dogfood: profiling probe requires a fresh credential-free profile'
const INITIAL_SESSION_ID = /tui-session-[a-f0-9-]+/u
const STARTUP_FIELDS = [
  'sessionId',
  'resume',
  'resumePicker',
  'model',
  'provider',
  'preset',
  'color',
  'bell',
]
const COLS = 100
const ROWS = 30
const FREE_DEADLINE_MS = 15_000
const PAID_DEADLINE_MS = 180_000
const DEADLINE_MS = process.argv.includes('--paid') ? PAID_DEADLINE_MS : FREE_DEADLINE_MS
const OSC52_PREFIX = '\x1b]52;'
const FRAME_SETTLE_MS = 50
const EXIT_GRACE_MS = 5000
const MAX_RAW_BYTES = 64 * 1024 * 1024
const PRIVATE_DIR_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600
const TERMINAL_NAME = 'xterm-256color'
const ISOLATION_SENTINEL = 'dogfood-isolation-sentinel'
/** Event fixtures stay tooling-only and mount exclusively in a fresh credential-free allocation. */
const PRUNING_SCENARIO_TOOL = 'pruning'
const PRUNING_PLUGIN = 'dogfood-pruning.mjs'
const PRUNING_PLUGIN_ID = 'dogfood-pruning'
const PRUNING_ALLOCATION_ERROR =
  'dogfood: pruning fixture requires a fresh free profile without overrides'
/** Continuations need the persisted identity without loading that session into the next process. */
const SESSION_ID_PLACEHOLDER = '{sessionId}'
const SESSION_ID_FIELDS = ['command', 'expect']
const SESSION_ID_PATTERN =
  /^tui-session-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
const SESSION_ID_ERROR = 'dogfood: invalid continuation session identity'
/**
 * The jobs registry mints job ids (sequential before dsh 0.2.1, random from it
 * on), so a scenario names its job by label and later steps read the id the
 * dock actually drew rather than one the runner guessed.
 */
const JOB_ID_PLACEHOLDER = '{jobId}'
const JOB_ID_FIELDS = ['command', 'expect']
const JOB_ID_PATTERN = /^[a-z]+-[a-z0-9]+$/u
const JOB_ID_ERROR = 'dogfood: no visible job id for the named label'
const JOB_ID_UNSET_ERROR = 'dogfood: job id placeholder used before a step captured it'
/** A dock row reads `▸ <id> · <state> — <label>`; only these separators bound the id. */
const JOB_ROW_MARKER = '▸ '
const JOB_ROW_SEPARATOR = ' · '
const JOB_LABEL_SEPARATOR = ' — '
const FRESH_SESSION_ERROR = 'dogfood: stored view requires a different driven session'
const RESTART_SUFFIX = '-restart'
const STORED_VIEW_SUFFIX = '-stored'
const ENABLED_ENV_VALUE = '1'
const PERMISSION_MODE = 'workspace-write'
const EVIDENCE_PREFIX = 'dsh-tui-dogfood-'
const READY = 'ready'
const STARTUP_PICKER = 'resume a session'
const RESTORE = ['\x1b[?1049l', '\x1b[?25h', '\x1b[?1006l']
const FREE_ENV = ['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SystemRoot']
// pnpm derives its store from PNPM_HOME; a helper build that loses it sees a different store
// than the install used and, with no TTY, aborts instead of purging node_modules.
const PNPM_ENV = ['PNPM_HOME', 'XDG_DATA_HOME']
const KEYS = {
  'ctrl+c': '\x03',
  'ctrl+d': '\x04',
  'ctrl+x': '\x18',
  'ctrl+u': '\x15',
  'ctrl+s': '\x13',
  'ctrl+enter': '\x1b[13;5u',
  'alt+enter': '\x1b\r',
  enter: '\r',
  escape: '\x1b',
  tab: '\t',
  backspace: '\x7f',
  left: '\x1b[D',
  right: '\x1b[C',
  up: '\x1b[A',
  down: '\x1b[B',
  home: '\x1b[H',
  end: '\x1b[F',
  delete: '\x1b[3~',
  'ctrl+a': '\x01',
  'ctrl+e': '\x05',
  'ctrl+w': '\x17',
  'ctrl+k': '\x0b',
  'ctrl+r': '\x12',
  'ctrl+t': '\x14',
  'ctrl+o': '\x0f',
  'ctrl+y': '\x19',
  'shift+tab': '\x1b[Z',
  'ctrl+shift+f': '\x1b[102;6u',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  f2: '\x1b[1;1:1Q',
  f3: '\x1b[1;1:1R',
  f4: '\x1b[1;1:1S',
  'f2-release': '\x1b[1;1:3Q',
  'ctrl+left': '\x1b[1;5D',
  'ctrl+right': '\x1b[1;5C',
  'alt+d': '\x1b[100;3u',
  'shift+enter': '\x1b[13;2u',
  '?': '?',
  m: 'm',
  p: 'p',
  y: 'y',
  n: 'n',
  s: 's',
  l: 'l',
  e: 'e',
  u: 'u',
  r: 'r',
  z: 'z',
}
KEYS['ctrl+b'] = '\x02'
const SUBMIT_KEYS = new Set(['ctrl+s', 'ctrl+enter', 'alt+enter'])
const options = process.argv.slice(2)
const ALLOWED = new Set([
  '--launcher',
  '--scenario',
  '--paid',
  '--home',
  '--provider',
  '--model',
  '--effort',
  '--list',
])
for (let i = 0; i < options.length; i++) {
  if (!ALLOWED.has(options[i])) throw new Error(`dogfood: unknown option ${options[i]}`)
  if (!['--paid', '--list'].includes(options[i])) {
    if (!options[i + 1] || options[i + 1].startsWith('--'))
      throw new Error(`dogfood: ${options[i]} needs a value`)
    i++
  }
}
const option = (name) => options[options.indexOf(name) + 1]
const supplied = (name) => options.includes(name)
const paid = supplied('--paid')
if (!paid && ['--home', '--provider', '--model', '--effort'].some(supplied))
  throw new Error('dogfood: model credentials and cloned homes require explicit --paid')
const selected = (paid ? SCENARIOS.paid : SCENARIOS.free).filter(
  (row) => !supplied('--scenario') || row.id === option('--scenario'),
)
if (selected.length === 0) throw new Error('dogfood: no matching scenarios')
if (supplied('--list')) {
  console.log(selected.map((row) => row.id).join('\n'))
  process.exit(0)
}
if (paid && !['--home', '--provider', '--model', '--scenario'].every(supplied))
  throw new Error(
    'dogfood: --paid requires --home, --provider, --model, and --scenario to bound billed work',
  )
if (
  paid &&
  ![option('--provider'), option('--model')].every((value) => /^[A-Za-z0-9_./:-]+$/u.test(value))
)
  throw new Error('dogfood: invalid paid provider/model identifier')

if (supplied('--effort') && !/^[A-Za-z0-9_-]+$/u.test(option('--effort')))
  throw new Error('dogfood: invalid paid effort identifier')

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
const INPUT_FIELDS = new Set([
  'command',
  'key',
  'type',
  'prompt',
  'paste',
  'paneZoom',
  'resize',
  'signal',
])

/** The id the jobs dock draws for a label, read from current cells so an older frame cannot supply it. */
function visibleJobId(text, label) {
  for (const line of text.split('\n')) {
    const start = line.indexOf(JOB_ROW_MARKER)
    if (start < 0 || !line.includes(JOB_LABEL_SEPARATOR + label)) continue
    const id = line.slice(start + JOB_ROW_MARKER.length).split(JOB_ROW_SEPARATOR)[0]
    if (JOB_ID_PATTERN.test(id)) return id
  }
  return undefined
}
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
const featureCoverage = () =>
  INVENTORY.features.map((feature) => ({
    id: feature.id,
    cost: feature.cost,
    scope: feature.description,
    scenarios: feature.scenarios.map((id) => ({
      id,
      status:
        results.find((row) => row.id === id)?.status ??
        herdr.scenarios?.find((row) => row.id === id)?.status ??
        tmux.scenarios?.find((row) => row.id === id)?.status ??
        ([...SCENARIOS.paid, ...(SCENARIOS.herdrPaid ?? [])].some((row) => row.id === id)
          ? 'paid-not-run'
          : 'environment-not-run'),
      transports: {
        pty: results.find((row) => row.id === id)?.status ?? 'not-run',
        herdr:
          herdr.scenarios?.find((row) => row.id === id)?.status ??
          (herdr.status === 'passed' ? 'not-selected-on-herdr' : herdr.status),
        tmux:
          tmux.scenarios?.find((row) => row.id === id)?.status ??
          (tmux.status === 'passed' ? 'not-selected-on-tmux' : tmux.status),
      },
    })),
  }))
const report = () =>
  writeFileSync(
    join(evidence, 'report.json'),
    `${JSON.stringify(
      {
        revision: spawnSync('git', ['rev-parse', 'HEAD'], {
          cwd: ROOT,
          encoding: 'utf8',
        }).stdout.trim(),
        dirty:
          spawnSync('git', ['status', '--porcelain'], {
            cwd: ROOT,
            encoding: 'utf8',
          }).stdout.trim() !== '',
        paid,
        runtime: { node: process.version, platform: process.platform, arch: process.arch },
        transports: { pty: 'real-installed-profile', herdr, tmux },
        featureCoverage: featureCoverage(),
        note: 'Scenario success is not exhaustive permutation or physical-device proof. Catalog visibility is not dispatch proof.',
        scenarios: results.map((row) => ({ ...row, steps: observations.get(row.id) ?? [] })),
        deferredPaid: paid
          ? []
          : [...SCENARIOS.paid, ...(SCENARIOS.herdrPaid ?? [])].map((row) => row.id),
      },
      null,
      2,
    )}\n`,
    { mode: PRIVATE_FILE_MODE },
  )

/** Only paths exclusively allocated by this run are eligible for recursive cleanup. */
function clean(home) {
  const canonical = realpathSync(home)
  if (!canonical.startsWith(evidence + sep) || canonical === evidence)
    throw new Error('dogfood: refusing unsafe scratch cleanup')
  rmSync(canonical, { recursive: true, force: true })
}

/** One failing row and one row waiting on a service nothing provides: the two ways a plugin stays inactive. */
function mountInactivePluginProbe(profile) {
  const probe = join(ROOT, 'tools', INACTIVE_PLUGIN)
  const patch = dumpYaml([
    {
      insert: [
        { id: INACTIVE_FAILED_ID, name: probe },
        { id: INACTIVE_PENDING_ID, name: probe, inject: [INACTIVE_MISSING_SERVICE] },
      ],
    },
  ])
  writeFileSync(join(profile, 'cordis.patch.yml'), patch, { mode: PRIVATE_FILE_MODE })
}

/** Failure events from a test-owned row, because a free run must not reach a model route to produce them. */
function mountFailureNoticesProbe(profile) {
  const insert = [
    { id: FAILURE_NOTICES_PROBE_ID, name: join(ROOT, 'tools', FAILURE_NOTICES_PLUGIN) },
  ]
  // History is off by default, and the probe needs a store that writes. The released patch replaces
  // config wholesale, so the row keeps the live launch identity, as a scenario config does.
  const startup = STARTUP_FIELDS.map((key) => `    ${key}: !!js ctx.tuiStartup.${key}`).join('\n')
  const history = `- id: tui\n  config:\n${startup}\n    history:\n      enabled: true\n`
  writeFileSync(join(profile, 'cordis.patch.yml'), dumpYaml([{ insert }]) + history, {
    mode: PRIVATE_FILE_MODE,
  })
}

/** A fresh base-backed profile avoids copying live credentials, sessions, or configuration. */
function prepareHome(id) {
  const home = join(evidence, id, 'home')
  const profile = join(home, 'profiles', PROFILE)
  mkdirSync(join(profile, 'node_modules', '@sagmans'), { recursive: true, mode: PRIVATE_DIR_MODE })
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({
      name: 'dsh-tui-dogfood-profile',
      private: true,
      type: 'module',
      dependencies: { [PACKAGE]: `link:${ROOT}` },
      dsh: { profile: { bundles: [BASE, PACKAGE] } },
    }),
    { mode: PRIVATE_FILE_MODE },
  )
  symlinkSync(ROOT, join(profile, 'node_modules', '@sagmans', 'dsh-tui'), 'dir')
  // Mounted here because only a fresh credential-free run allocates a home, so a probe can never reach a paid profile.
  if (id === INACTIVE_PLUGIN_SCENARIO) mountInactivePluginProbe(profile)
  if (id === FAILURE_NOTICES_SCENARIO) mountFailureNoticesProbe(profile)
  return home
}

/** A scenario passes only after its visible or durable postconditions and terminal restoration pass. */
async function run(scenario, reused) {
  const steps = []
  observations.set(scenario.id, steps)
  const folder = join(evidence, scenario.id)
  mkdirSync(folder, { recursive: true, mode: PRIVATE_DIR_MODE })
  // CLI and PTY failures need the same private byte sink before either path removes its scratch home.
  const profilingEvidence = (contents, name) => saveProfilingEvidence(folder, contents, name)
  const home = reused?.home ?? (paid ? realpathSync(option('--home')) : prepareHome(scenario.id))
  if (scenario.timerProbe) {
    if (paid || reused)
      throw new Error('dogfood: timer probe requires a fresh credential-free profile')
    // The probe stays test-owned; normal profiles never execute synthetic workloads.
    const module = join(home, 'profiles', PROFILE, 'node_modules', TIMER_PROBE_PACKAGE)
    mkdirSync(module, { mode: PRIVATE_DIR_MODE })
    writeFileSync(
      join(module, 'package.json'),
      JSON.stringify({ name: TIMER_PROBE_PACKAGE, type: 'module', exports: './index.mjs' }),
      { mode: PRIVATE_FILE_MODE },
    )
    writeFileSync(
      join(module, 'index.mjs'),
      'export { apply } from ' +
        JSON.stringify(pathToFileURL(join(ROOT, 'tests/fixtures/timer-probe.mjs')).href) +
        '\n',
      { mode: PRIVATE_FILE_MODE },
    )
    writeFileSync(
      join(home, 'profiles', PROFILE, 'cordis.patch.yml'),
      '- insert:\n    - id: timer-probe\n      name: ' +
        TIMER_PROBE_PACKAGE +
        '\n      inject: [tuiStartup, sessions, agents, jobs]\n',
      { mode: PRIVATE_FILE_MODE },
    )
  }
  if (scenario.config) {
    if (paid || reused)
      throw new Error('dogfood: configuration overrides require a fresh free profile')
    // The released patch replaces config wholesale, so preference scenarios must preserve live launch identity.
    const startup = STARTUP_FIELDS.map((key) => `    ${key}: !!js ctx.tuiStartup.${key}`).join('\n')
    const preferences = dumpYaml(scenario.config)
      .trimEnd()
      .split('\n')
      .map((line) => `    ${line}`)
      .join('\n')
    writeFileSync(
      join(home, 'profiles', PROFILE, 'cordis.patch.yml'),
      `- id: tui\n  config:\n${startup}\n${preferences}\n`,
      { mode: PRIVATE_FILE_MODE },
    )
  }
  if (scenario.tool === PRUNING_SCENARIO_TOOL) {
    if (paid || reused || scenario.config) throw new Error(PRUNING_ALLOCATION_ERROR)
    const patch = dumpYaml([
      { insert: [{ id: PRUNING_PLUGIN_ID, name: join(ROOT, 'tools', PRUNING_PLUGIN) }] },
    ])
    writeFileSync(join(home, 'profiles', PROFILE, 'cordis.patch.yml'), patch, {
      mode: PRIVATE_FILE_MODE,
    })
  }
  if (scenario.crashProbe || scenario.cliExitProbe) {
    if (paid || reused || scenario.config) throw new Error(PROFILING_PROBE_CONFIGURATION_ERROR)
    const patch = dumpYaml([
      {
        insert: [
          {
            id: PROFILING_PROBE_ID,
            name: join(
              ROOT,
              'tools',
              scenario.cliExitProbe ? PROFILING_EXIT_PLUGIN : PROFILING_CRASH_PLUGIN,
            ),
          },
        ],
      },
    ])
    writeFileSync(join(home, 'profiles', PROFILE, 'cordis.patch.yml'), patch, {
      mode: PRIVATE_FILE_MODE,
    })
  }
  for (const link of scenario.homeLinks ?? []) {
    const path = resolve(home, link.path)
    const target = resolve(home, link.target)
    if (![path, target].every((value) => value.startsWith(home + sep)))
      throw new Error('dogfood: invalid private home link')
    mkdirSync(target, { mode: PRIVATE_DIR_MODE })
    symlinkSync(target, path)
  }
  const workspace = reused?.workspace ?? join(folder, 'workspace')
  const osHome = join(folder, 'os-home')
  mkdirSync(workspace, { recursive: true, mode: PRIVATE_DIR_MODE })
  mkdirSync(osHome, { mode: PRIVATE_DIR_MODE })
  const scratchTemp = join(folder, 'tmp')
  mkdirSync(scratchTemp, { mode: PRIVATE_DIR_MODE })
  const safeFile = (name, ownedParent = false) => {
    // Approval effects may cross the workspace boundary, but never the runner's own private allocation.
    if (ownedParent && (!paid || ownedParent !== true))
      throw new Error('dogfood: owned parent assertions require paid approval verification')
    const scope = ownedParent ? folder : workspace
    const path = resolve(workspace, name)
    if (!path.startsWith(scope + sep) || isAbsolute(name))
      throw new Error('dogfood: file escaped scratch scope')
    return path
  }
  for (const file of scenario.files ?? []) {
    const path = safeFile(file.path)
    if (file.symlink) symlinkSync(safeFile(file.symlink), path)
    else if (file.hardlink) linkSync(safeFile(file.hardlink), path)
    else writeFileSync(path, file.content, { mode: file.mode ?? PRIVATE_FILE_MODE })
  }
  // A paid clone owns its one credential; unrelated inherited provider keys must not authorize fallback billing.
  const env = Object.fromEntries(
    FREE_ENV.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
  )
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
  if (scenario.invocation) {
    let result
    if (scenario.tool === 'clone-helper') {
      const helper = join(
        ROOT,
        '.agents/skills/dsh-tui-dogfood/scripts/run-plugin-from-worktree.sh',
      )
      const clone = join(folder, 'clone')
      // A private CI installation must stay selected when nested helpers cannot find dsh on PATH.
      const args = [
        helper,
        '--source-home',
        home,
        '--home',
        clone,
        ...(supplied('--launcher') ? ['--dsh', option('--launcher')] : []),
      ]
      const options = {
        cwd: workspace,
        env: {
          ...childEnv,
          ...Object.fromEntries(
            PNPM_ENV.flatMap((key) =>
              process.env[key] === undefined ? [] : [[key, process.env[key]]],
            ),
          ),
          DSH_DOGFOOD_DEFAULT_REPO: ROOT,
          DSH_DOGFOOD_REQUIRE_LISTED: ENABLED_ENV_VALUE,
          DSH_TUI_MOSHI_TOKEN: ISOLATION_SENTINEL,
          HERDR_DOGFOOD_SENTINEL: ISOLATION_SENTINEL,
        },
        encoding: 'utf8',
        timeout: DEADLINE_MS * 3,
      }
      const setup = spawnSync('bash', ['-x', ...args, '--no-launch'], options)
      writeFileSync(join(folder, 'setup.txt'), (setup.stdout ?? '') + (setup.stderr ?? ''), {
        mode: PRIVATE_FILE_MODE,
      })
      const status = setup.status === 0 ? spawnSync('bash', [...args, '--status'], options) : setup
      const cleanup = spawnSync('bash', [...args, '--clean'], options)
      if (cleanup.error || cleanup.status !== 0)
        throw new Error(`dogfood: clone cleanup failed: ${cleanup.stderr}`)
      if (
        !setup.stderr?.includes('unset DSH_TUI_MOSHI_TOKEN') ||
        !setup.stderr.includes('unset HERDR_DOGFOOD_SENTINEL')
      )
        throw new Error('dogfood: helper retained notification or pane authority')
      result = status
    } else
      result =
        scenario.tool === 'native-terminal'
          ? spawnSync(process.execPath, [join(ROOT, 'tools/terminal-behavior.mjs')], {
              cwd: workspace,
              env: childEnv,
              encoding: 'utf8',
              timeout: DEADLINE_MS * 3,
            })
          : scenario.tool === 'release'
            ? spawnSync('python3', [join(ROOT, 'scripts/npm/release.py'), ...scenario.invocation], {
                cwd: workspace,
                env: { ...childEnv, DRY_RUN: ENABLED_ENV_VALUE },
                encoding: 'utf8',
                timeout: DEADLINE_MS,
              })
            : spawnSync(
                launch.command,
                [...launch.argsPrefix, '--profile', PROFILE, ...scenario.invocation],
                { cwd: workspace, env: childEnv, encoding: 'utf8', timeout: DEADLINE_MS },
              )
    const output = (result.stdout ?? '') + (result.stderr ?? '')
    writeFileSync(join(folder, 'cli.txt'), output, { mode: PRIVATE_FILE_MODE })
    try {
      if (scenario.profiling !== undefined)
        verifyProfilingEvidence(home, scenario.profiling, output, result.status, profilingEvidence)
      if (
        result.error ||
        result.status !== (scenario.expectExit ?? 0) ||
        !output.includes(scenario.expect)
      )
        throw new Error(`dogfood: ${scenario.id}: CLI failed: ${result.error?.message ?? output}`)
    } finally {
      // CLI failures need the same bounded cleanup as PTY runs, after private raw receipts have been retained.
      if (!paid && !reused) clean(home)
    }
    return
  }
  const screen = new PtyScreen(COLS, ROWS)
  const child = pty.spawn(
    launch.command,
    [
      ...launch.argsPrefix,
      ...(scenario.alias ? [PROFILE] : ['--profile', PROFILE]),
      ...(scenario.args ?? []),
    ],
    {
      name: TERMINAL_NAME,
      cols: COLS,
      rows: ROWS,
      cwd: workspace,
      env: childEnv,
    },
  )
  let raw = ''
  let rawBytes = 0
  let generation = 0
  let status
  let pending
  let decodeFailure
  const exit = Promise.withResolvers()
  child.onData((chunk) => {
    rawBytes += Buffer.byteLength(chunk)
    generation++
    if (rawBytes > MAX_RAW_BYTES)
      decodeFailure ??= new Error('dogfood: terminal output exceeded 64 MiB budget')
    if (!decodeFailure) {
      raw += chunk
      try {
        screen.write(chunk)
      } catch (error) {
        decodeFailure = error
      }
    }
    pending?.()
  })
  child.onExit((info) => {
    status = info
    exit.resolve(info)
    pending?.()
  })

  /** Wait on output events, then require a settled current frame rather than a prior redraw. */
  const wait = (predicate, label, after = -1) =>
    new Promise((resolveWait, rejectWait) => {
      let settle
      const stop = (error) => {
        clearTimeout(deadline)
        clearTimeout(settle)
        pending = undefined
        if (error) rejectWait(error)
        else resolveWait()
      }
      const deadline = setTimeout(
        () => stop(new Error(`dogfood: ${scenario.id}: timed out waiting for ${label}`)),
        DEADLINE_MS,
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
          const settledMatch = evaluate()
          if (settledMatch === undefined) return
          if (settledMatch) {
            stop()
            return
          }
        }
        check()
      }
      const check = () => {
        clearTimeout(settle)
        if (decodeFailure) {
          stop(decodeFailure)
          return
        }
        if (status) {
          const matched = evaluate()
          if (matched === undefined) return
          if (!matched) {
            stop(new Error(`dogfood: ${scenario.id}: exited ${status.exitCode} before ${label}`))
            return
          }
        }
        if (generation > after && !screen.synchronized && evaluate() === true)
          settle = setTimeout(confirmSettled, FRAME_SETTLE_MS)
      }
      pending = check
      check()
    })
  const snapshot = (index) =>
    writeFileSync(join(folder, `${String(index).padStart(3, '0')}.txt`), `${screen.text()}\n`, {
      mode: PRIVATE_FILE_MODE,
    })
  let priorScreen
  const checkStep = (step) =>
    matchesFramePostconditions(step, {
      screenText: screen.text(),
      priorScreen,
      hardwareCursorVisible: () => screen.hardwareCursorVisible(),
      settled: () => screen.cells.slice(-4).some((row) => row.join('').includes(READY)),
    })
  let failed
  try {
    if (scenario.startupError) {
      // Cordis reports rejected activation without exiting the host; cleanup still owns that
      // private process. Long validation stack traces can scroll the diagnostic headline above
      // the 24-row viewport, so match stripped raw primary-screen bytes alongside the screen.
      await wait(
        () =>
          screen.text().includes(scenario.startupError) ||
          stripVTControlCharacters(raw).includes(scenario.startupError),
        'rejected startup',
      )
      if (raw.includes(ENTER_ALTERNATE_SCREEN)) throw new Error(REJECTED_STARTUP_SCREEN_ERROR)
      snapshot(0)
      if (scenario.profiling !== undefined) {
        await wait(() => status !== undefined, 'failed launch exit')
        if (status.exitCode !== scenario.expectExit)
          throw new Error(`dogfood: rejected launch exited ${status.exitCode}`)
        verifyProfilingEvidence(home, scenario.profiling, raw, status.exitCode, profilingEvidence)
      }
      return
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
    // A ready footer precedes late settings application; a status receipt proves the command plane settled before chords.
    const bootstrapGeneration = generation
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
        generation - 1,
      )
      child.write(`/status${KEYS['ctrl+s']}`)
      await wait(
        () =>
          screen
            .text()
            .replace(/\s+/gu, ' ')
            .includes(`model ${route}${effort ? ` (${effort})` : ''}`),
        'paid model and effort readback',
        generation - 1,
      )
    }
    let jobId
    for (let i = 0; i < scenario.steps.length; i++) {
      const step = { ...scenario.steps[i] }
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
      // Retain attempts as distinct from postconditions so a transport receipt cannot inflate behavior proof.
      const observation = {
        index: i + 1,
        status: 'attempted',
        input: Object.fromEntries(Object.entries(step).filter(([name]) => INPUT_FIELDS.has(name))),
        postconditions: Object.fromEntries(
          Object.entries(step).filter(([name]) => !INPUT_FIELDS.has(name)),
        ),
        artifact: `${scenario.id}/${String(i + 1).padStart(3, '0')}.txt`,
      }
      steps.push(observation)
      const before = generation
      priorScreen = screen.text()
      const rawBefore = raw.length
      if (step.command !== undefined) {
        if (/[\x00-\x1f\x7f]/u.test(step.command))
          throw new Error('dogfood: command contained terminal control input')
        const commandName = step.command.split(' ')[0]
        const probeCommand =
          scenario.id === FAILURE_NOTICES_SCENARIO && FAILURE_NOTICES_COMMANDS.includes(commandName)
        if (!LOCAL_COMMANDS.includes(commandName) && !probeCommand)
          throw new Error(`dogfood: nonlocal free command ${step.command}`)
        const submit = step.submit ?? 'ctrl+s'
        if (!SUBMIT_KEYS.has(submit)) throw new Error(`dogfood: invalid submit key ${submit}`)
        child.write(KEYS['ctrl+u'] + step.command + KEYS[submit])
      } else if (step.prompt !== undefined) {
        if (!paid) throw new Error('dogfood: model prompt refused without --paid')
        if (/[\x00-\x08\x0b-\x1f\x7f]/u.test(step.prompt))
          throw new Error('dogfood: model prompt contained terminal control input')
        child.write(`\x1b[200~${step.prompt}\x1b[201~${KEYS['ctrl+s']}`)
      } else if (step.key !== undefined) {
        if (KEYS[step.key] === undefined || SUBMIT_KEYS.has(step.key))
          throw new Error(`dogfood: invalid standalone key ${step.key}`)
        child.write(KEYS[step.key])
      } else if (step.type !== undefined) {
        if (/[\x00-\x08\x0b-\x1f\x7f]/u.test(step.type))
          throw new Error('dogfood: control characters are not permitted in typed text')
        child.write(step.paste ? `\x1b[200~${step.type}\x1b[201~` : step.type)
      } else if (step.resize !== undefined) {
        screen.resize(...step.resize)
        child.resize(...step.resize)
      } else if (step.signal !== undefined) {
        if (!['SIGTERM', 'SIGINT'].includes(step.signal))
          throw new Error('dogfood: unsupported shutdown signal')
        process.kill(-child.pid, step.signal)
      } else if (step.file !== undefined) {
        const path = safeFile(step.file, step.ownedParent)
        const scope = step.ownedParent ? folder : workspace
        // Absence counts only in a proven private parent; missing or redirected search domains do not establish rejection.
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
        } else {
          // Model-created paths must not turn verification into a read of unrelated user data.
          if (!realpathSync(path).startsWith(scope + sep) || lstatSync(path).isSymbolicLink())
            throw new Error('dogfood: file assertion followed an unsafe link')
          const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
          try {
            const stat = fstatSync(fd)
            if (!stat.isFile() || stat.nlink !== 1)
              throw new Error('dogfood: file assertion requires an unshared regular file')
            const content = readFileSync(fd, 'utf8')
            const proof = step.unquoted
              ? content
                  .split('\n')
                  .filter((line) => !line.startsWith('>') && !line.startsWith('<!--'))
                  .join('\n')
              : content
            if (step.contains !== undefined && !proof.includes(step.contains))
              throw new Error(`dogfood: missing file content ${step.contains}`)
            if (step.excludes !== undefined && proof.includes(step.excludes))
              throw new Error(`dogfood: forbidden file content ${step.excludes}`)
            if (step.mode !== undefined && (stat.mode & 0o777) !== step.mode)
              throw new Error(`dogfood: wrong mode for ${step.file}`)
          } finally {
            closeSync(fd)
          }
        }
      }
      if (step.exit) await wait(() => status !== undefined, 'clean exit', before)
      else if (hasFramePostcondition(step)) {
        await wait(
          () => checkStep(step),
          framePostconditionLabel(step),
          step.file === undefined && (step.command || step.key || step.type || step.resize)
            ? before
            : -1,
        )
      } else if (step.file === undefined)
        throw new Error(`dogfood: step ${i + 1} has no postcondition`)
      if (step.osc52 && !raw.slice(rawBefore).includes(OSC52_PREFIX))
        throw new Error('dogfood: no OSC52 transport after copy')
      // Captured only after the step's postconditions hold, so the id comes from the frame that proved the job exists.
      if (step.jobId !== undefined) {
        jobId = visibleJobId(screen.text(), step.jobId)
        if (jobId === undefined) throw new Error(JOB_ID_ERROR)
      }
      snapshot(i + 1)
      Object.assign(observation, {
        status: 'postconditions-satisfied',
        frameChanged: screen.text() !== priorScreen,
      })
    }
    if (status === undefined) {
      child.write(`${KEYS['ctrl+c'] + KEYS['ctrl+u']}/quit${KEYS['ctrl+s']}`)
      await wait(() => status !== undefined, 'clean shutdown')
    }
    if (status.exitCode !== (scenario.expectExit ?? 0))
      throw new Error(`dogfood: exit code ${status.exitCode}`)
    const enteredAt = raw.lastIndexOf('\x1b[?1049h')
    for (const sequence of RESTORE)
      if (raw.lastIndexOf(sequence) <= enteredAt)
        throw new Error(`dogfood: missing terminal restoration ${JSON.stringify(sequence)}`)
    for (const forbidden of scenario.absentAnsi ?? [])
      if (raw.includes(forbidden))
        throw new Error(`dogfood: forbidden styling ${JSON.stringify(forbidden)}`)
    if (scenario.profiling !== undefined)
      verifyProfilingEvidence(
        home,
        scenario.profiling,
        raw,
        status.exitCode,
        profilingEvidence,
        initialSessionId,
      )
    if (scenario.continuation) {
      const id = screen.text().match(INITIAL_SESSION_ID)?.[0]
      if (!id || !SESSION_ID_PATTERN.test(id)) throw new Error(SESSION_ID_ERROR)
      const next = scenario.continuation
      // A fresh driver leaves the old session inactive, forcing child navigation through durable storage.
      await run(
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
    if (!paid && /tokens in [1-9]|out [1-9]/u.test(screen.text()))
      throw new Error('dogfood: free run unexpectedly used model tokens')
  } catch (error) {
    writeFileSync(join(folder, 'failed.txt'), `${screen.text()}\n`, { mode: PRIVATE_FILE_MODE })
    failed = error
  } finally {
    if (status === undefined) {
      child.kill('SIGTERM')
      let watchdog
      await Promise.race([
        exit.promise,
        new Promise((resolveExit) => {
          watchdog = setTimeout(() => {
            child.kill('SIGKILL')
            resolveExit()
          }, EXIT_GRACE_MS)
        }),
      ])
      clearTimeout(watchdog)
    }
    writeFileSync(join(folder, 'terminal.ansi'), raw, { mode: PRIVATE_FILE_MODE })
    writeFileSync(join(folder, 'final.txt'), `${screen.text()}\n`, { mode: PRIVATE_FILE_MODE })
    if (failed && scenario.profiling !== undefined) {
      try {
        verifyProfilingEvidence(home, scenario.profiling, raw, status?.exitCode, profilingEvidence)
      } catch {
        // Capture follows child shutdown; secondary validation must not replace the original PTY failure.
      }
    }
    if (!paid && !reused) clean(home)
  }
  if (failed) throw failed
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
// Independent native evidence supplements, never replaces, the portable real-profile gate.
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
