/**
 * Share one dispatch contract between typed lines, chords, and plugin bindings
 * so equivalent requests reach the same surface handler. Draft-only actions
 * remain distinct because typing a command consumes the draft it would edit.
 */
export type Submission =
  | { readonly kind: 'empty' }
  | { readonly kind: 'quit' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'help' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'status' }
  | { readonly kind: 'model'; readonly argument: string }
  | { readonly kind: 'plugin-action'; readonly id: string }
  | { readonly kind: 'preset'; readonly argument: string }
  | { readonly kind: 'jobs'; readonly argument: string }
  | { readonly kind: 'rename'; readonly title: string }
  | { readonly kind: 'export'; readonly path: string }
  | { readonly kind: 'subagents'; readonly argument: string }
  | { readonly kind: 'fork'; readonly title: string }
  | { readonly kind: 'new'; readonly title: string }
  /** Steps the transcript back over the newest prompt without deleting it. */
  | { readonly kind: 'undo' }
  /** Steps the transcript forward again after an undo. */
  | { readonly kind: 'redo' }
  | { readonly kind: 'reload' }
  | { readonly kind: 'todo' }
  | { readonly kind: 'theme'; readonly argument: string }
  | { readonly kind: 'keys'; readonly argument: string }
  | { readonly kind: 'copy' }
  | { readonly kind: 'plan' }
  | { readonly kind: 'history'; readonly argument: string }
  | { readonly kind: 'stash'; readonly argument: string }
  /** The chord: park whatever the editor is holding, which a typed command cannot do. */
  | { readonly kind: 'stash-draft' }
  /**
   * The chord: edit the draft in the reader's own editor.
   *
   * Typed, this would be a command whose own line is already consumed by the
   * time it runs, so the chord is the only way to hand over the draft in hand.
   */
  | { readonly kind: 'editor' }
  | { readonly kind: 'stash-pop'; readonly selector: string }
  | { readonly kind: 'stash-apply'; readonly selector: string }
  | { readonly kind: 'stash-list' }
  | { readonly kind: 'stash-drop'; readonly selector: string }
  | { readonly kind: 'stash-clear' }
  | { readonly kind: 'command'; readonly name: string; readonly line: string }
  | { readonly kind: 'prompt'; readonly text: string }

/** Keep local command discovery shared by help and completion, aligned with classifySubmission. */
export const LOCAL_COMMANDS = [
  '/help',
  '/status',
  '/model',
  '/preset',
  '/todo',
  '/theme',
  '/keys',
  '/jobs',
  '/subagents',
  '/fork',
  '/new',
  '/reload',
  '/undo',
  '/redo',
  '/rename',
  '/export',
  '/copy',
  '/history',
  '/clear',
  '/resume',
  '/quit',
  '/exit',
  '/stash',
  '/stash-pop',
  '/stash-apply',
  '/stash-list',
  '/stash-drop',
  '/stash-clear',
] as const

/** Keep descriptions keyed to LOCAL_COMMANDS so completion can explain every advertised local command. */
export const LOCAL_COMMAND_DESCRIPTIONS: Readonly<Record<string, string>> = {
  '/help': 'list registered and local commands',
  '/status': 'show the session, model, permissions, and context',
  '/model': 'open the model picker (type to filter); /model <provider>/<model> switches directly',
  '/preset': 'choose the agent preset (mode) this session runs',
  '/jobs': 'list background jobs, read one, or kill one',
  '/subagents':
    'list delegations; /subagents open <id|last> reads one, /subagents kill <id> stops one',
  '/todo': 'show the list of tasks the agent is keeping',
  '/theme':
    'open the theme picker, the screen previewing each row; /theme <name> applies one; /theme tokens lists the elements',
  '/keys': 'open the key map and filter it by typing; /keys <layer> narrows it',
  '/fork': 'branch this conversation and continue in the branch',
  '/new': 'start a fresh session without leaving the terminal',
  '/reload': 'recompose this session from its preset and replay the transcript',
  '/undo': 'hide the newest prompt and its turn, and put that prompt back in the bar',
  '/redo': 'step forward again after an undo',
  '/copy': 'copy the last answer to the clipboard through the terminal',
  '/history': 'show where prompt history is kept; /history clear forgets every prompt',
  '/rename': 'give this session a title the picker will show',
  '/export': 'write the visible transcript to a markdown file',
  '/clear': 'clear the visible transcript',
  '/resume': 'open another stored session',
  '/stash': 'store the draft typed after it; ctrl+x then s parks the editor',
  '/stash-pop': 'put a stashed draft (newest by default) into the editor and remove it',
  '/stash-apply': 'put a stashed draft (newest by default) into the editor and keep it',
  '/stash-list': 'open the current stash bank; enter pops one',
  '/stash-drop': 'delete a stashed draft (newest by default) without using it',
  '/stash-clear': 'delete every draft in the current stash bank after a confirmation',
  '/quit': 'leave and print the resume command',
  '/exit': 'leave and print the resume command',
}

/** Fixed zero-argument local slash commands mapped directly to their Submission kind. */
const FIXED_SUBMISSIONS: Readonly<Record<string, Submission>> = {
  '/quit': { kind: 'quit' },
  '/exit': { kind: 'quit' },
  '/clear': { kind: 'clear' },
  '/help': { kind: 'help' },
  '/resume': { kind: 'resume' },
  '/status': { kind: 'status' },
  '/undo': { kind: 'undo' },
  '/redo': { kind: 'redo' },
  '/todo': { kind: 'todo' },
  '/copy': { kind: 'copy' },
  '/reload': { kind: 'reload' },
  '/stash-list': { kind: 'stash-list' },
  '/stash-clear': { kind: 'stash-clear' },
}

/** Ordered argument-accepting slash commands preserving specific stash subcommands before /stash. */
const PREFIX_SUBMISSIONS: readonly (readonly [string, (rest: string) => Submission])[] = [
  ['/model', (argument) => ({ kind: 'model', argument })],
  ['/preset', (argument) => ({ kind: 'preset', argument })],
  ['/jobs', (argument) => ({ kind: 'jobs', argument })],
  ['/rename', (title) => ({ kind: 'rename', title })],
  ['/export', (path) => ({ kind: 'export', path })],
  ['/subagents', (argument) => ({ kind: 'subagents', argument })],
  ['/fork', (title) => ({ kind: 'fork', title })],
  ['/theme', (argument) => ({ kind: 'theme', argument })],
  ['/keys', (argument) => ({ kind: 'keys', argument })],
  ['/history', (argument) => ({ kind: 'history', argument })],
  ['/new', (title) => ({ kind: 'new', title })],
  ['/stash-pop', (selector) => ({ kind: 'stash-pop', selector })],
  ['/stash-apply', (selector) => ({ kind: 'stash-apply', selector })],
  ['/stash-drop', (selector) => ({ kind: 'stash-drop', selector })],
  ['/stash', (argument) => ({ kind: 'stash', argument })],
]

/** Match exact and space-delimited argument local slash commands via ordered builders. */
function matchPrefixSubmission(trimmed: string): Submission | undefined {
  for (const [command, build] of PREFIX_SUBMISSIONS) {
    if (trimmed === command || trimmed.startsWith(`${command} `)) {
      return build(trimmed.slice(command.length).trim())
    }
  }
  return undefined
}

/**
 * Classify one submitted line.
 *
 * Deciding this in one pure place keeps the plugin's wiring a switch instead of
 * a chain of string comparisons, and a slash line that is not a local command
 * is still routed as a command rather than guessed at by the model.
 */
export function classifySubmission(text: string): Submission {
  const trimmed = text.trim()
  if (trimmed === '') return { kind: 'empty' }
  const fixed = FIXED_SUBMISSIONS[trimmed]
  if (fixed !== undefined) return fixed
  const prefixed = matchPrefixSubmission(trimmed)
  if (prefixed !== undefined) return prefixed
  if (trimmed.startsWith('/')) {
    const [head = ''] = trimmed.slice(1).split(/\s+/u, 1)
    const name = head.toLowerCase()
    return name === '' ? { kind: 'empty' } : { kind: 'command', name, line: trimmed }
  }
  return { kind: 'prompt', text: trimmed }
}
