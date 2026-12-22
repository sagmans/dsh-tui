/**
 * Isolated home/profile preparation, workspace file staging, and non-PTY invocation probes
 * for the portable dogfood runner.
 */
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dump as dumpYaml } from 'js-yaml'
import {
  BASE,
  ENABLED_ENV_VALUE,
  FAILURE_NOTICES_PLUGIN,
  FAILURE_NOTICES_PROBE_ID,
  FAILURE_NOTICES_SCENARIO,
  INACTIVE_FAILED_ID,
  INACTIVE_MISSING_SERVICE,
  INACTIVE_PENDING_ID,
  INACTIVE_PLUGIN,
  INACTIVE_PLUGIN_SCENARIO,
  ISOLATION_SENTINEL,
  PACKAGE,
  PNPM_ENV,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  PROFILE,
  PROFILING_CRASH_PLUGIN,
  PROFILING_EXIT_PLUGIN,
  PROFILING_PROBE_CONFIGURATION_ERROR,
  PROFILING_PROBE_ID,
  PRUNING_ALLOCATION_ERROR,
  PRUNING_PLUGIN,
  PRUNING_PLUGIN_ID,
  PRUNING_SCENARIO_TOOL,
  STARTUP_FIELDS,
  TIMER_PROBE_PACKAGE,
} from './dogfood-constants.mjs'
import { buildAllowedEnv, formatPreferenceConfigPatch } from './dogfood-shared.mjs'
import { verifyProfilingEvidence } from './profiling-evidence.mjs'

/** One failing row and one row waiting on a service nothing provides: the two ways a plugin stays inactive. */
function mountInactivePluginProbe(root, profile) {
  const probe = join(root, 'tools', INACTIVE_PLUGIN)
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
function mountFailureNoticesProbe(root, profile) {
  const insert = [
    { id: FAILURE_NOTICES_PROBE_ID, name: join(root, 'tools', FAILURE_NOTICES_PLUGIN) },
  ]
  const startup = STARTUP_FIELDS.map((key) => `    ${key}: !!js ctx.tuiStartup.${key}`).join('\n')
  const history = `- id: tui\n  config:\n${startup}\n    history:\n      enabled: true\n`
  writeFileSync(join(profile, 'cordis.patch.yml'), dumpYaml([{ insert }]) + history, {
    mode: PRIVATE_FILE_MODE,
  })
}

/** A fresh base-backed profile avoids copying live credentials, sessions, or configuration. */
export function prepareHome(root, evidence, id) {
  const home = join(evidence, id, 'home')
  const profile = join(home, 'profiles', PROFILE)
  mkdirSync(join(profile, 'node_modules', '@sagmans'), { recursive: true, mode: PRIVATE_DIR_MODE })
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({
      name: 'dsh-tui-dogfood-profile',
      private: true,
      type: 'module',
      dependencies: { [PACKAGE]: `link:${root}` },
      dsh: { profile: { bundles: [BASE, PACKAGE] } },
    }),
    { mode: PRIVATE_FILE_MODE },
  )
  symlinkSync(root, join(profile, 'node_modules', '@sagmans', 'dsh-tui'), 'dir')
  if (id === INACTIVE_PLUGIN_SCENARIO) mountInactivePluginProbe(root, profile)
  if (id === FAILURE_NOTICES_SCENARIO) mountFailureNoticesProbe(root, profile)
  return home
}

function writeTimerProbePatch(root, profileDir, paid, reused) {
  if (paid || reused)
    throw new Error('dogfood: timer probe requires a fresh credential-free profile')
  const module = join(profileDir, 'node_modules', TIMER_PROBE_PACKAGE)
  mkdirSync(module, { mode: PRIVATE_DIR_MODE })
  writeFileSync(
    join(module, 'package.json'),
    JSON.stringify({ name: TIMER_PROBE_PACKAGE, type: 'module', exports: './index.mjs' }),
    { mode: PRIVATE_FILE_MODE },
  )
  writeFileSync(
    join(module, 'index.mjs'),
    `export { apply } from ${JSON.stringify(pathToFileURL(join(root, 'tests/fixtures/timer-probe.mjs')).href)}\n`,
    { mode: PRIVATE_FILE_MODE },
  )
  writeFileSync(
    join(profileDir, 'cordis.patch.yml'),
    `- insert:\n    - id: timer-probe\n      name: ${TIMER_PROBE_PACKAGE}\n      inject: [tuiStartup, sessions, agents, jobs]\n`,
    { mode: PRIVATE_FILE_MODE },
  )
}

function writeScenarioProfilePatches(root, scenario, profileDir, paid, reused) {
  if (scenario.timerProbe) writeTimerProbePatch(root, profileDir, paid, reused)
  if (scenario.config) {
    if (paid || reused)
      throw new Error('dogfood: configuration overrides require a fresh free profile')
    writeFileSync(
      join(profileDir, 'cordis.patch.yml'),
      formatPreferenceConfigPatch(scenario.config, STARTUP_FIELDS, dumpYaml),
      { mode: PRIVATE_FILE_MODE },
    )
  }
  if (scenario.tool === PRUNING_SCENARIO_TOOL) {
    if (paid || reused || scenario.config) throw new Error(PRUNING_ALLOCATION_ERROR)
    const patch = dumpYaml([
      { insert: [{ id: PRUNING_PLUGIN_ID, name: join(root, 'tools', PRUNING_PLUGIN) }] },
    ])
    writeFileSync(join(profileDir, 'cordis.patch.yml'), patch, { mode: PRIVATE_FILE_MODE })
  }
  if (scenario.crashProbe || scenario.cliExitProbe) {
    if (paid || reused || scenario.config) throw new Error(PROFILING_PROBE_CONFIGURATION_ERROR)
    const probe = scenario.cliExitProbe ? PROFILING_EXIT_PLUGIN : PROFILING_CRASH_PLUGIN
    const patch = dumpYaml([
      { insert: [{ id: PROFILING_PROBE_ID, name: join(root, 'tools', probe) }] },
    ])
    writeFileSync(join(profileDir, 'cordis.patch.yml'), patch, { mode: PRIVATE_FILE_MODE })
  }
}

function stageScenarioHomeLinks(scenario, home) {
  for (const link of scenario.homeLinks ?? []) {
    const path = resolve(home, link.path)
    const target = resolve(home, link.target)
    if (![path, target].every((value) => value.startsWith(home + sep)))
      throw new Error('dogfood: invalid private home link')
    mkdirSync(target, { mode: PRIVATE_DIR_MODE })
    symlinkSync(target, path)
  }
}

/** Mount test-owned probe packages, profile config overrides, private links, and workspace files. */
export function stageScenarioEnvironment({
  root,
  scenario,
  reused,
  paid,
  home,
  folder,
  workspace,
}) {
  const profileDir = join(home, 'profiles', PROFILE)
  writeScenarioProfilePatches(root, scenario, profileDir, paid, reused)
  stageScenarioHomeLinks(scenario, home)
  const safeFile = (name, ownedParent = false) => {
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
  return safeFile
}

/** Execute non-PTY CLI/script scenarios such as clone-helper, native-terminal, or release dry-runs. */
export function runInvocationScenario({
  root,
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
}) {
  let result
  if (scenario.tool === 'clone-helper') {
    result = runCloneHelperScenario(
      root,
      home,
      folder,
      workspace,
      childEnv,
      deadlineMs,
      supplied,
      option,
    )
  } else if (scenario.tool === 'native-terminal') {
    result = spawnSync(process.execPath, [join(root, 'tools/terminal-behavior.mjs')], {
      cwd: workspace,
      env: childEnv,
      encoding: 'utf8',
      timeout: deadlineMs * 3,
    })
  } else if (scenario.tool === 'release') {
    result = spawnSync('python3', [join(root, 'scripts/npm/release.py'), ...scenario.invocation], {
      cwd: workspace,
      env: { ...childEnv, DRY_RUN: ENABLED_ENV_VALUE },
      encoding: 'utf8',
      timeout: deadlineMs,
    })
  } else {
    result = spawnSync(
      launch.command,
      [...launch.argsPrefix, '--profile', PROFILE, ...scenario.invocation],
      { cwd: workspace, env: childEnv, encoding: 'utf8', timeout: deadlineMs },
    )
  }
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
    if (!paid && !reused) clean(home)
  }
}

function runCloneHelperScenario(
  root,
  home,
  folder,
  workspace,
  childEnv,
  deadlineMs,
  supplied,
  option,
) {
  const helper = join(root, '.agents/skills/dsh-tui-dogfood/scripts/run-plugin-from-worktree.sh')
  const clone = join(folder, 'clone')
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
      ...buildAllowedEnv(PNPM_ENV),
      DSH_DOGFOOD_DEFAULT_REPO: root,
      DSH_DOGFOOD_REQUIRE_LISTED: ENABLED_ENV_VALUE,
      DSH_TUI_MOSHI_TOKEN: ISOLATION_SENTINEL,
      HERDR_DOGFOOD_SENTINEL: ISOLATION_SENTINEL,
    },
    encoding: 'utf8',
    timeout: deadlineMs * 3,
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
  return status
}
