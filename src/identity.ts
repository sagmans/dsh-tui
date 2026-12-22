import { SessionId } from '@deepseek-ai/dsh-session'
import { escapeTerminalText } from './terminal-text.ts'

const HINT_TEXT_OPTIONS = { tab: 'keep' } as const
const SHELL_WORD = /^[A-Za-z0-9_./:-]+$/u
const SHELL_QUOTE = "'"
const SHELL_QUOTE_ESCAPE = "'\\''"

/** Let startup report argument conflicts as CLI usage errors without treating unrelated failures as invalid arguments. */
export class LaunchUsageError extends Error {}

/** Separate argument validation from identity construction so startup rejects conflicts before publishing a session. */
export interface LaunchIntent {
  /** Exact session id to resume, or empty for a fresh session. */
  readonly resumeId: string
  /** Whether to open the history picker instead of starting a turn immediately. */
  readonly resumePicker: boolean
}

/**
 * Resolve the app's own arguments into one identity decision.
 *
 * The three ways to name a session (positional `resume <id>`, `--resume [id]`,
 * and `--new`) overlap, so an ambiguous combination is refused here rather
 * than silently picking one: a wrong guess would resume the wrong conversation.
 */
/** Parse explicit resume flags and positional arguments before applying session conflict checks. */
function resolveResumeSelection(
  mode: string,
  flagValue: string,
  positional: string,
  hasResumeFlag: boolean,
): {
  readonly resumeId: string
  readonly resumePicker: boolean
  readonly resumeRequested: boolean
} {
  if (flagValue !== '' && positional !== '' && flagValue !== positional) {
    throw new LaunchUsageError(
      'session id given twice with different values (--resume and positional)',
    )
  }
  const byModeOrFlag = mode === 'resume' || hasResumeFlag
  if (positional !== '' && mode === '' && !hasResumeFlag) {
    throw new LaunchUsageError('a session id requires resume mode or --resume')
  }
  const resumeId = flagValue !== '' ? flagValue : positional
  return {
    resumeId,
    // An empty --resume (bare flag) asks for the picker rather than a fresh session.
    resumePicker: resumeId === '' && byModeOrFlag,
    resumeRequested: byModeOrFlag || positional !== '',
  }
}

export function resolveLaunchIntent(input: {
  readonly mode: string | undefined
  readonly session: string | undefined
  readonly resumeFlag: string | boolean | undefined
  readonly newSession: boolean | undefined
}): LaunchIntent {
  const mode = input.mode?.trim() ?? ''
  if (mode !== '' && mode !== 'resume') {
    throw new LaunchUsageError(`unknown argument "${mode}" (expected "resume")`)
  }
  const flagValue = typeof input.resumeFlag === 'string' ? input.resumeFlag.trim() : ''
  const positional = input.session?.trim() ?? ''
  const selection = resolveResumeSelection(
    mode,
    flagValue,
    positional,
    input.resumeFlag !== undefined,
  )
  if (input.newSession === true && selection.resumeRequested) {
    throw new LaunchUsageError('--new cannot be combined with a resume session id or mode')
  }
  return {
    resumeId: selection.resumeId,
    resumePicker: selection.resumePicker,
  }
}

/**
 * Use the same fresh-session naming convention as /new and forks; the UUID
 * distinguishes conversations. Resuming must preserve the supplied lookup key.
 */
export function launchSessionOf(
  intent: LaunchIntent,
  uuid: string,
): { readonly sessionId: SessionId; readonly resume: boolean } {
  return intent.resumeId === ''
    ? { sessionId: SessionId(`tui-session-${uuid}`), resume: false }
    : { sessionId: SessionId(intent.resumeId), resume: true }
}

/** Profile the surface is installed into; only used for the resume hint. */
export const PROFILE_NAME = 'tui'

/** Pasted recovery commands must retain identity tokens rather than interpreting them as shell syntax. */
function hintToken(value: string): string {
  // Quoting already protects whitespace; tab expansion would change the identity being resumed.
  const text = escapeTerminalText(value, HINT_TEXT_OPTIONS)
  return SHELL_WORD.test(text)
    ? text
    : `${SHELL_QUOTE}${text.replaceAll(SHELL_QUOTE, SHELL_QUOTE_ESCAPE)}${SHELL_QUOTE}`
}

/** Line printed after the terminal is handed back, so the session is recoverable. */
export function resumeHint(sessionId: string, profile: string): string {
  // Launch arguments and stored identities must not regain terminal privileges in the shell-facing hint.
  return `To resume this session: dsh --profile ${hintToken(profile)} --resume=${hintToken(sessionId)}`
}
