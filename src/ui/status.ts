import { type Component, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { describeDuration } from '../jobs.ts'
import { oneRow } from '../text.ts'
import type { TuiTheme } from '../theme.ts'
import type { TuiToken } from '../theme-tokens.ts'
import { formatTokens } from '../tokens.ts'

/** Caller-supplied facts keep footer presentation independent of session services and activity tracking. */
export interface StatusFacts {
  /** The chord waiting for its second key, when one is armed. */
  readonly chord: string | undefined
  /** How the reader returns to the session this terminal drives, when another is on screen. */
  readonly back: string | undefined
  readonly activity: 'idle' | 'working'
  /** How long the running turn has been running, when one is. */
  readonly elapsedMs: number | undefined
  readonly provider: string | undefined
  readonly model: string | undefined
  readonly effort: string | undefined
  /** Optional route owners qualify the model, not unrelated session or permission facts. */
  readonly modelHints?: readonly string[] | undefined
  /** The agent preset (mode) the session runs; fixed once it has a turn. */
  readonly agentPreset: string | undefined
  /** The permission preset, which is a sandbox policy and a different thing. */
  readonly preset: string | undefined
  readonly contextTokens: number | undefined
  readonly contextWindow: number | undefined
  /** Share of prompt tokens served from the provider's cache, 0–1. */
  readonly cacheRate: number | undefined
  /** Prompt tokens the provider did not have cached, when it reported any. */
  readonly uncachedInputTokens: number | undefined
  /** Tokens this session has generated, when the provider reported any. */
  readonly outputTokens: number | undefined
  /** Drafts parked for this working directory; omitted when none are known. */
  readonly stashed?: number | undefined
  readonly cwd: string
  readonly home: string | undefined
}

/** Path segments kept for a directory outside the home; a terminal row is not a file browser. */
const PATH_SEGMENTS = 2
/** What sits between two facts that do not qualify each other. */
const SEPARATOR_TEXT = ' · '
/** Marks the point where a row was cut; the reader must know something is missing. */
const ELLIPSIS = '…'
/** Wrapping needs every fact before assigning terminal rows; clipping first loses the tail. */
const WRAPPING_WIDTH = Number.POSITIVE_INFINITY
/** The mark that says which of the two activities the session is in. */
const WORKING_MARK = '▶'
const READY_MARK = '●'
/** What the parked-draft count is labelled, so the number is not mistaken for tokens. */
const STASH_LABEL = 'stash'

/** One row segment: what it is, what it says, and how it joins the previous one. */
interface Segment {
  readonly token: TuiToken
  readonly text: string
  /** A qualifier attaches to the segment before it instead of standing alone. */
  readonly join: boolean
}

/**
 * Shorten an absolute path for the footer: the reader's own home becomes `~`,
 * and only a path from outside it is cut down to its tail.
 *
 * A home path keeps every directory between `~` and the leaf. Dropping those
 * away would name a location that does not exist, which is worse than a long one.
 */
function shortPath(path: string, home: string | undefined): string {
  if (home !== undefined && home !== '' && (path === home || path.startsWith(`${home}/`))) {
    const rest = path.slice(home.length).replace(/^\//u, '')
    return rest === '' ? '~/' : `~/${rest}`
  }
  const segments = path.split('/').filter((segment) => segment !== '')
  if (segments.length <= PATH_SEGMENTS) return path
  return `…/${segments.slice(-PATH_SEGMENTS).join('/')}`
}

type PushSegment = (token: TuiToken, text: string, join?: boolean) => void

/** Emit transient chord, return navigation, and live session state segments. */
function appendStateSegments(push: PushSegment, facts: StatusFacts): void {
  // An armed chord is transient and needs the reader's eye now, so it leads the
  // row: a row cut to width loses its tail, never what is about to happen.
  if (facts.chord !== undefined && facts.chord !== '') push('status.prefix', facts.chord)
  // The way back is the other thing the reader may need at once: a transcript of
  // a session they are not driving is exactly when they need it.
  if (facts.back !== undefined && facts.back !== '') push('status.back', facts.back)
  if (facts.activity === 'working') {
    push('status.activity.working', `${WORKING_MARK} working`)
    // Elapsed carries its own token so it can be toned apart from the activity,
    // but it qualifies that activity, so it attaches rather than standing alone.
    if (facts.elapsedMs !== undefined)
      push('status.elapsed', ` ${describeDuration(facts.elapsedMs)}`, true)
  } else {
    push('status.activity.ready', `${READY_MARK} ready`)
  }
}

/** Emit mode, selected model route qualifiers, and active permission preset segments. */
function appendRouteSegments(push: PushSegment, facts: StatusFacts): void {
  // The mode comes first: it decides which tools exist at all, so a reader who
  // saw a tool disappear needs it before the model that ran it.
  if (facts.agentPreset !== undefined && facts.agentPreset !== '')
    push('status.agentPreset', facts.agentPreset)
  if (facts.model !== undefined && facts.model !== '') {
    const route =
      facts.provider === undefined || facts.provider === ''
        ? facts.model
        : `${facts.provider}/${facts.model}`
    push('status.model', route)
    // Effort and addon hints qualify the same route, so they share one attached group.
    const qualifiers = [facts.effort, ...(facts.modelHints ?? [])].filter(
      (value) => value !== undefined && value !== '',
    )
    if (qualifiers.length > 0) push('status.effort', ` (${qualifiers.join(SEPARATOR_TEXT)})`, true)
  }
  if (facts.preset !== undefined && facts.preset !== '') push('status.permission', facts.preset)
}

/** Emit parked stash counts, context usage metrics, and working directory segments. */
function appendUsageSegments(push: PushSegment, facts: StatusFacts): void {
  // Parked drafts come before the running numbers: a row cut to width loses its
  // tail, and a reader who cannot see the count cannot know the directory is
  // holding work they meant to come back to.
  if (facts.stashed !== undefined && facts.stashed > 0)
    push('status.stash', `${STASH_LABEL} ${facts.stashed}`)
  // Compact context counts so the model and directory can share the footer with them.
  if (facts.contextTokens !== undefined) {
    push(
      'status.context',
      facts.contextWindow === undefined
        ? `ctx ${formatTokens(facts.contextTokens)}`
        : `ctx ${formatTokens(facts.contextTokens)}/${formatTokens(facts.contextWindow)}`,
    )
  }
  if (facts.cacheRate !== undefined)
    push('status.cache', `cache ${Math.round(facts.cacheRate * 100)}%`)
  push('status.cwd', shortPath(facts.cwd, facts.home))
}

/**
 * One line of state, ordered by what a reader asks first: is it working, what is
 * it, how full is the context, and where am I.
 *
 * Each segment is its own element, so a reader can quiet the path without
 * losing the model, and the separator is one too.
 */
function formatStatus(facts: StatusFacts, width: number, theme: TuiTheme): string {
  const segments: Segment[] = []
  /**
   * A segment is collected as its source wrote it and drawn when the row is
   * assembled: a sequence has to be read before its width is measured, and the
   * column it starts at is only known while the row is being built.
   */
  const push: PushSegment = (token, text, join = false) => {
    if (!theme.visible(token)) return
    segments.push({ token, text, join })
  }
  appendStateSegments(push, facts)
  appendRouteSegments(push, facts)
  appendUsageSegments(push, facts)
  // The row is one row whatever a fact carried: a break that survived the cut
  // would be written as a move down, over the row beneath the bar.
  return oneRow(renderSegments(segments, width, theme))
}

/**
 * Join drawn segments into one row, giving each the room the row has left.
 *
 * Each segment is drawn first and measured after, because a sequence is not a
 * column and a tab lands on the stop its own starting column reaches. A segment
 * is trimmed to the room left rather than dropped: a reader loses the tail of
 * the last fact, not the fact, and the ellipsis still says something was left out.
 */
function renderSegments(segments: readonly Segment[], width: number, theme: TuiTheme): string {
  // Hiding the separator means drawing no separator, not drawing a plain one:
  // "hidden" is the one promise the reader cannot see half-kept.
  const showSeparator = theme.visible('status.separator')
  const separator = showSeparator ? theme.style('status.separator', SEPARATOR_TEXT) : ''
  const ellipsisWidth = visibleWidth(ELLIPSIS)
  let out = ''
  let budget = width
  // An unbounded row still needs a finite column so tabs retain their terminal stops.
  let column = 0
  for (const [index, segment] of segments.entries()) {
    const joining = index === 0 || segment.join
    const lead = joining || !showSeparator ? 0 : visibleWidth(SEPARATOR_TEXT)
    // A separator is drawn only alongside text, so there must be room for the
    // separator and at least the mark that something was cut.
    if (budget - lead < ellipsisWidth) break
    const room = budget - lead
    // Flatten before measuring: a retained line break becomes a visible space in the status row.
    const drawn = oneRow(theme.rich(segment.text, { token: segment.token, column }))
    const textWidth = visibleWidth(drawn)
    if (textWidth > room) {
      out += `${lead > 0 ? separator : ''}${theme.cut(drawn, room, ELLIPSIS)}`
      return out
    }
    out += `${lead > 0 ? separator : ''}${drawn}`
    budget -= lead + textWidth
    column += lead + textWidth
  }
  return out === '' ? theme.cut('', Math.max(0, width), ELLIPSIS) : out
}

/** The session facts wrap so narrow terminals retain the same information as wide ones. */
export class StatusBar implements Component {
  constructor(
    private readonly facts: () => StatusFacts,
    private readonly theme: TuiTheme,
  ) {}

  invalidate(): void {
    // The facts are read on every render; nothing is cached.
  }

  render(width: number): string[] {
    return width <= 0
      ? []
      : wrapTextWithAnsi(formatStatus(this.facts(), WRAPPING_WIDTH, this.theme), width)
  }
}
