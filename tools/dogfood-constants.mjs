/**
 * Constants and CLI argument parser for the portable PTY dogfood runner.
 */
export const PROFILE = 'tui'
export const PACKAGE = '@sagmans/dsh-tui'
export const BASE = '@deepseek-ai/dsh-base'
export const ENTER_ALTERNATE_SCREEN = '\x1b[?1049h'
export const REJECTED_STARTUP_SCREEN_ERROR =
  'dogfood: rejected configuration entered the alternate screen'
// Commands of the test-owned row: they fail at once and never reach a model route, so a free run stays free.
export const FAILURE_NOTICES_COMMANDS = [
  '/failure-throw',
  '/failure-refuse',
  '/failure-lock',
  '/outside-success',
]
export const PROFILING_PROBE_CONFIGURATION_ERROR =
  'dogfood: profiling probe requires a fresh credential-free profile'
export const INITIAL_SESSION_ID = /tui-session-[a-f0-9-]+/u
export const STARTUP_FIELDS = [
  'sessionId',
  'resume',
  'resumePicker',
  'model',
  'provider',
  'preset',
  'color',
  'bell',
]
export const COLS = 100
export const ROWS = 30
const FREE_DEADLINE_MS = 15_000
const PAID_DEADLINE_MS = 180_000
export const OSC52_PREFIX = '\x1b]52;'
export const FRAME_SETTLE_MS = 50
export const EXIT_GRACE_MS = 5000
export const MAX_RAW_BYTES = 64 * 1024 * 1024
export const PRIVATE_DIR_MODE = 0o700
export const PRIVATE_FILE_MODE = 0o600
export const TERMINAL_NAME = 'xterm-256color'
export const ISOLATION_SENTINEL = 'dogfood-isolation-sentinel'
export const TIMER_PROBE_PACKAGE = 'dsh-tui-timer-probe'
export const PROFILING_CRASH_PLUGIN = 'dogfood-profiling-crash.mjs'
export const PROFILING_EXIT_PLUGIN = 'dogfood-profiling-exit.mjs'
export const PROFILING_PROBE_ID = 'profiling-probe'
export const INACTIVE_PLUGIN_SCENARIO = 'inactive-plugin'
export const INACTIVE_PLUGIN = 'dogfood-inactive-plugin.mjs'
export const INACTIVE_FAILED_ID = 'inactive-failed-probe'
export const INACTIVE_PENDING_ID = 'inactive-pending-probe'
export const INACTIVE_MISSING_SERVICE = 'dogfoodMissingService'
export const FAILURE_NOTICES_PLUGIN = 'dogfood-failure-notices.mjs'
export const FAILURE_NOTICES_PROBE_ID = 'failure-notices-probe'
export const FAILURE_NOTICES_SCENARIO = 'export-failure-notices'
export const PRUNING_SCENARIO_TOOL = 'pruning'
export const PRUNING_PLUGIN = 'dogfood-pruning.mjs'
export const PRUNING_PLUGIN_ID = 'dogfood-pruning'
export const PRUNING_ALLOCATION_ERROR =
  'dogfood: pruning fixture requires a fresh free profile without overrides'
export const SESSION_ID_PLACEHOLDER = '{sessionId}'
export const SESSION_ID_FIELDS = ['command', 'expect']
export const SESSION_ID_PATTERN =
  /^tui-session-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
export const SESSION_ID_ERROR = 'dogfood: invalid continuation session identity'
export const JOB_ID_PLACEHOLDER = '{jobId}'
export const JOB_ID_FIELDS = ['command', 'expect']
const JOB_ID_PATTERN = /^[a-z]+-[a-z0-9]+$/u
export const JOB_ID_ERROR = 'dogfood: no visible job id for the named label'
export const JOB_ID_UNSET_ERROR = 'dogfood: job id placeholder used before a step captured it'
const JOB_ROW_MARKER = '▸ '
const JOB_ROW_SEPARATOR = ' · '
const JOB_LABEL_SEPARATOR = ' — '
export const FRESH_SESSION_ERROR = 'dogfood: stored view requires a different driven session'
export const RESTART_SUFFIX = '-restart'
export const STORED_VIEW_SUFFIX = '-stored'
export const ENABLED_ENV_VALUE = '1'
export const PERMISSION_MODE = 'workspace-write'
export const EVIDENCE_PREFIX = 'dsh-tui-dogfood-'
export const READY = 'ready'
export const STARTUP_PICKER = 'resume a session'
export const RESTORE = ['\x1b[?1049l', '\x1b[?25h', '\x1b[?1006l']
export const FREE_ENV = ['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SystemRoot']
export const PNPM_ENV = ['PNPM_HOME', 'XDG_DATA_HOME']
export const KEYS = {
  'ctrl+c': '\x03',
  'ctrl+d': '\x04',
  'ctrl+x': '\x18',
  'ctrl+u': '\x15',
  'ctrl+s': '\x13',
  'ctrl+b': '\x02',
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
export const SUBMIT_KEYS = new Set(['ctrl+s', 'ctrl+enter', 'alt+enter'])
export const INPUT_FIELDS = new Set([
  'command',
  'key',
  'type',
  'prompt',
  'paste',
  'paneZoom',
  'resize',
  'signal',
])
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

/** Validate `--paid` model route/effort arguments once scenario selection is confirmed. */
function assertPaidCliOptions(paid, option, supplied) {
  if (!paid) return
  if (!['--home', '--provider', '--model', '--scenario'].every(supplied))
    throw new Error(
      'dogfood: --paid requires --home, --provider, --model, and --scenario to bound billed work',
    )
  if (
    ![option('--provider'), option('--model')].every((value) => /^[A-Za-z0-9_./:-]+$/u.test(value))
  )
    throw new Error('dogfood: invalid paid provider/model identifier')
  if (supplied('--effort') && !/^[A-Za-z0-9_-]+$/u.test(option('--effort')))
    throw new Error('dogfood: invalid paid effort identifier')
}

/** Parse CLI options and return the selected scenario list and timing deadline. */
export function parseDogfoodCli(options, scenarios) {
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
  const selected = (paid ? scenarios.paid : scenarios.free).filter(
    (row) => !supplied('--scenario') || row.id === option('--scenario'),
  )
  if (selected.length === 0) throw new Error('dogfood: no matching scenarios')
  if (supplied('--list')) {
    console.log(selected.map((row) => row.id).join('\n'))
    process.exit(0)
  }
  assertPaidCliOptions(paid, option, supplied)
  return {
    paid,
    selected,
    option,
    supplied,
    deadlineMs: paid ? PAID_DEADLINE_MS : FREE_DEADLINE_MS,
  }
}

/** The id the jobs dock draws for a label, read from current cells so an older frame cannot supply it. */
export function visibleJobId(text, label) {
  for (const line of text.split('\n')) {
    const start = line.indexOf(JOB_ROW_MARKER)
    if (start < 0 || !line.includes(JOB_LABEL_SEPARATOR + label)) continue
    const id = line.slice(start + JOB_ROW_MARKER.length).split(JOB_ROW_SEPARATOR)[0]
    if (JOB_ID_PATTERN.test(id)) return id
  }
  return undefined
}
