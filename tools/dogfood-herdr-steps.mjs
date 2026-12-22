/**
 * CLI option validation, scenario staging, and step execution helpers for the Herdr dogfood runner.
 */
import { lstatSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { dump as dumpYaml } from 'js-yaml'
import {
  assertRegularFileAssertions,
  buildAllowedEnv,
  formatPreferenceConfigPatch,
  hasDisallowedControlChars,
} from './dogfood-shared.mjs'

const PROFILE = 'tui'
const PACKAGE = '@sagmans/dsh-tui'
const BASE = '@deepseek-ai/dsh-base'
const PRIVATE_DIR_MODE = 0o700
const TERMINAL = 'xterm-256color'
const PERMISSION_MODE = 'workspace-write'
const ENABLED = '1'
const FREE_ENV = ['PATH', 'LANG', 'LC_ALL', 'SystemRoot', 'USER', 'LOGNAME', 'SHELL']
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
const SUPPORTED = new Set([
  'commands',
  'pickers',
  'stash',
  'chords',
  'guards',
  'stash-confirm',
  'appearance',
  'history',
  'bindings',
  'external-editor',
  'completion',
  'history-consent',
  'external-editor-failure',
])
const SUBMIT_KEYS = new Set(['ctrl+s', 'ctrl+enter', 'alt+enter'])
const ALLOWED = new Set([
  '--scenario',
  '--launcher',
  '--list',
  '--paid',
  '--home',
  '--provider',
  '--model',
  '--effort',
])
const BOOLEAN_OPTIONS = new Set(['--list', '--paid'])
const PAID_OPTIONS = ['--home', '--provider', '--model', '--effort']
const MODEL_ROUTE_PATTERN = /^[A-Za-z0-9_./:-]+$/u
export const HERDR_INPUT_FIELDS = new Set([
  'command',
  'key',
  'type',
  'prompt',
  'paste',
  'paneZoom',
  'resize',
  'signal',
])
const SUPPORTED_STEP_FIELDS = new Set([
  ...HERDR_INPUT_FIELDS,
  'expect',
  'absent',
  'scope',
  'settled',
  'changed',
  'submit',
  'file',
  'contains',
  'mode',
  'unquoted',
  'exit',
  'reporter',
  'changedSession',
])
const REPORTER_AGENT = 'dsh'
const SESSION_ID = /\btui-session-[a-f0-9-]{36}\b/gu
const FILE_ASSERTION_LABELS = {
  unsafeLink: 'herdr dogfood: shared or symlinked assertion refused',
  notRegular: 'herdr dogfood: shared file assertion refused',
  missingContent: () => 'herdr dogfood: missing durable content',
  wrongMode: () => 'herdr dogfood: wrong private file mode',
}

/** Validate Herdr dogfood CLI arguments and resolve selected scenarios. */
export function parseHerdrArgs(options, scenarios) {
  for (let i = 0; i < options.length; i++) {
    if (!ALLOWED.has(options[i])) throw new Error(`herdr dogfood: unknown option ${options[i]}`)
    if (!BOOLEAN_OPTIONS.has(options[i]) && (!options[++i] || options[i].startsWith('--')))
      throw new Error('herdr dogfood: option requires a value')
  }
  const option = (name) => options[options.indexOf(name) + 1]
  const paid = options.includes('--paid')
  if (!paid && PAID_OPTIONS.some((name) => options.includes(name)))
    throw new Error('herdr dogfood: model options require explicit --paid')
  const selected = (
    paid
      ? (scenarios.herdrPaid ?? [])
      : [...scenarios.free.filter((row) => SUPPORTED.has(row.id)), ...(scenarios.herdr ?? [])]
  ).filter((row) => !options.includes('--scenario') || row.id === option('--scenario'))
  if (!selected.length) throw new Error('herdr dogfood: no supported matching scenarios')
  if (options.includes('--list')) {
    console.log(selected.map((row) => row.id).join('\n'))
    process.exit(0)
  }
  if (paid && ![...PAID_OPTIONS, '--scenario'].every((name) => options.includes(name)))
    throw new Error(
      'herdr dogfood: --paid requires an explicit home, provider, model, effort, and scenario',
    )
  if (
    paid &&
    ![option('--provider'), option('--model'), option('--effort')].every((value) =>
      MODEL_ROUTE_PATTERN.test(value),
    )
  )
    throw new Error('herdr dogfood: invalid explicit model route')
  return { paid, selected, option }
}

/** Create isolated workspace, scratch profile, and minimal env for one Herdr scenario. */
export function stageHerdrScenarioFiles({
  root,
  paid,
  pane,
  serverHome,
  ownedSession,
  scenario,
  folder,
  home,
  workspace,
  save,
}) {
  const osHome = join(folder, 'os-home')
  const temp = join(folder, 'tmp')
  const profile = join(home, 'profiles', PROFILE)
  for (const path of [workspace, osHome, temp])
    mkdirSync(path, { recursive: true, mode: PRIVATE_DIR_MODE })
  if (!paid) {
    mkdirSync(join(profile, 'node_modules', '@sagmans'), {
      recursive: true,
      mode: PRIVATE_DIR_MODE,
    })
    save(
      join(profile, 'package.json'),
      JSON.stringify({
        name: 'dsh-herdr-dogfood-profile',
        private: true,
        type: 'module',
        dependencies: { [PACKAGE]: `link:${root}` },
        dsh: { profile: { bundles: [BASE, PACKAGE] } },
      }),
    )
    symlinkSync(root, join(profile, 'node_modules', '@sagmans', 'dsh-tui'), 'dir')
  }
  if (paid && scenario.config)
    throw new Error('herdr dogfood: configuration overrides require a fresh free profile')
  if (scenario.config) {
    save(
      join(profile, 'cordis.patch.yml'),
      formatPreferenceConfigPatch(scenario.config, STARTUP_FIELDS, dumpYaml),
    )
  }
  for (const file of scenario.files ?? []) {
    const path = resolve(workspace, file.path)
    if (!path.startsWith(workspace + sep))
      throw new Error('herdr dogfood: escaped scratch workspace')
    save(path, file.content)
  }
  return buildHerdrScenarioEnv({
    root,
    scenario,
    osHome,
    home,
    temp,
    workspace,
    pane,
    serverHome,
    ownedSession,
  })
}

function buildHerdrScenarioEnv({
  root,
  scenario,
  osHome,
  home,
  temp,
  workspace,
  pane,
  serverHome,
  ownedSession,
}) {
  const env = Object.assign(buildAllowedEnv(FREE_ENV), {
    HOME: osHome,
    DSH_HOME: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    DSH_PERMISSION_MODE: PERMISSION_MODE,
    DSH_TELEMETRY_DISABLED: ENABLED,
    TERM: TERMINAL,
  })
  if (scenario.editor) {
    env.VISUAL =
      scenario.editor === 'missing'
        ? join(workspace, 'missing-editor')
        : `${JSON.stringify(process.execPath)} ${JSON.stringify(join(root, 'tools/dogfood-editor.mjs'))}`
  }
  if (scenario.herdrIntegration) {
    const socket = ownedSession.socket_path
    if (
      ownedSession.default ||
      !ownedSession.running ||
      typeof socket !== 'string' ||
      !realpathSync(ownedSession.session_dir).startsWith(serverHome + sep) ||
      !realpathSync(socket).startsWith(ownedSession.session_dir + sep) ||
      !lstatSync(socket).isSocket()
    )
      throw new Error('herdr dogfood: reporter target is not owned')
    Object.assign(env, { HERDR_ENV: ENABLED, HERDR_PANE_ID: pane, HERDR_SOCKET_PATH: socket })
  }
  return env
}

/** Execute one Herdr step input against the managed pane or verify a workspace file assertion. */
export async function applyHerdrStepInput({
  step,
  index,
  paid,
  pane,
  workspace,
  inventory,
  folder,
  cli,
  json,
  key,
  wait,
  save,
}) {
  if (Object.keys(step).some((field) => !SUPPORTED_STEP_FIELDS.has(field)))
    throw new Error(`herdr dogfood: unsupported step ${index + 1}`)
  if (
    step.command !== undefined ||
    step.prompt !== undefined ||
    step.key !== undefined ||
    step.type !== undefined
  ) {
    sendHerdrInputAction({ step, paid, pane, inventory, cli, key })
    return
  }
  if (step.paneZoom !== undefined) {
    const previousRows = json(['pane', 'get', pane]).result.pane.scroll.viewport_rows
    cli(['pane', 'zoom', pane, step.paneZoom ? '--on' : '--off'])
    const geometry = await wait(
      (text) => {
        const rows = JSON.parse(text).result.pane.scroll.viewport_rows
        return rows > 0 && rows !== previousRows
      },
      'actual terminal geometry change',
      () => cli(['pane', 'get', pane]),
    )
    save(`${folder}/geometry-${String(index + 1)}.json`, geometry)
    return
  }
  if (step.file !== undefined) {
    const path = resolve(workspace, step.file)
    if (!path.startsWith(workspace + sep))
      throw new Error('herdr dogfood: escaped scratch workspace')
    if (!realpathSync(path).startsWith(workspace + sep) || lstatSync(path).isSymbolicLink())
      throw new Error('herdr dogfood: unsafe file assertion')
    assertRegularFileAssertions(path, workspace, step, FILE_ASSERTION_LABELS)
  }
}

function sendHerdrInputAction({ step, paid, pane, inventory, cli, key }) {
  if (step.command !== undefined) {
    if (
      hasDisallowedControlChars(step.command) ||
      !inventory.commands.some((row) => row.command === step.command.split(' ')[0])
    )
      throw new Error('herdr dogfood: nonlocal or unsafe command')
    const submit = step.submit ?? 'ctrl+s'
    if (!SUBMIT_KEYS.has(submit)) throw new Error('herdr dogfood: unsupported submit key')
    key('ctrl+u')
    cli(['pane', 'send-text', pane, step.command])
    key(submit)
    return
  }
  if (step.prompt !== undefined) {
    if (!paid || hasDisallowedControlChars(step.prompt, true))
      throw new Error('herdr dogfood: unapproved model prompt')
    cli(['pane', 'send-text', pane, step.prompt])
    key('ctrl+s')
    return
  }
  if (step.key !== undefined) {
    if (SUBMIT_KEYS.has(step.key)) throw new Error('herdr dogfood: standalone submit refused')
    key(step.key)
    return
  }
  if (step.type !== undefined) {
    if (hasDisallowedControlChars(step.type, true))
      throw new Error('herdr dogfood: unsafe typed input')
    cli(['pane', 'send-text', pane, step.type])
  }
}

/** Assert manager-owned Herdr reporter states and return updated session token when observed. */
export async function awaitHerdrStepPostconditions({
  step,
  index,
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
}) {
  let nextSession = reportedSession
  if (step.reporter !== undefined) {
    if (
      !scenario.herdrIntegration ||
      !['idle', 'working', 'blocked', 'released'].includes(step.reporter)
    )
      throw new Error('herdr dogfood: unsupported reporter postcondition')
    const expectedSession = [...before.matchAll(SESSION_ID)].at(-1)?.[0] ?? reportedSession
    if (step.reporter === 'idle' && expectedSession === undefined)
      throw new Error('herdr dogfood: visible session identity absent')
    const observed = await wait(
      (text) =>
        matchesReporterPane(
          JSON.parse(text).result,
          step.reporter,
          pane,
          workspace,
          expectedSession,
          reportedSession,
          step.changedSession,
        ),
      `owned reporter ${step.reporter}`,
      () => cli(['pane', 'get', pane]),
    )
    nextSession = JSON.parse(observed).result.pane.tokens?.dsh_session
    const artifact = `${String(index + 1).padStart(3, '0')}-agent.json`
    save(`${folder}/${artifact}`, observed)
    observation.artifact = `${scenario.id}/${artifact}`
  }
  if (step.exit) {
    await wait((text) => text.includes('HERDR_DOGFOOD_EXIT'), 'exit receipt')
  } else if (step.expect !== undefined || step.absent !== undefined || step.changed) {
    await wait(
      (text) => matchesHerdrFrame(text, step, before, normalized, editorText),
      JSON.stringify(step.expect ?? step.absent ?? 'changed frame'),
    )
  } else if (step.file === undefined && step.reporter === undefined) {
    throw new Error('herdr dogfood: missing postcondition')
  }
  const observed = visible()
  save(`${folder}/${String(index + 1).padStart(3, '0')}.txt`, observed)
  Object.assign(observation, {
    status: 'postconditions-satisfied',
    frameChanged: observed !== before,
  })
  return nextSession
}

function matchesReporterPane(
  result,
  expectedStatus,
  pane,
  workspace,
  expectedSession,
  reportedSession,
  changedSession,
) {
  const row = result.pane
  if (expectedStatus === 'released') {
    return (
      result.type === 'pane_info' &&
      row.pane_id === pane &&
      (row.agent === null || !Object.hasOwn(row, 'agent')) &&
      row.agent_status === 'unknown'
    )
  }
  return (
    row.agent === REPORTER_AGENT &&
    row.agent_status === expectedStatus &&
    row.tokens?.dsh_cwd === workspace &&
    row.tokens?.dsh_session === expectedSession &&
    (!changedSession || row.tokens.dsh_session !== reportedSession)
  )
}

function matchesHerdrFrame(text, step, before, normalized, editorText) {
  const scoped = step.scope === 'editor' ? editorText(text) : text
  if (scoped === undefined) return false
  const value = normalized(scoped)
  return (
    (step.expect === undefined || value.includes(normalized(step.expect))) &&
    (step.absent === undefined || !value.includes(normalized(step.absent))) &&
    (!step.changed || text !== before) &&
    (!step.settled ||
      text
        .trimEnd()
        .split('\n')
        .slice(-4)
        .some((line) => line.includes('ready')))
  )
}
