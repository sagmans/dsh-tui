/**
 * Rank ordered fragment matches by their boundaries, runs, and gaps.
 *
 * A greedy scan can establish that all characters appear without distinguishing
 * useful alignments. Boundary and consecutive credit favour segment starts and
 * compact runs; gap penalties distinguish scattered matches.
 *
 * Classes are read from the original text, so a camel hump keeps its bonus
 * while the comparison itself stays case-insensitive. Matching works in code
 * points rather than UTF-16 units, and each one is folded on its own, so a
 * letter outside ASCII cannot change how many positions the text has.
 *
 * Where the match starts is deliberately unscored: a caller that ranks
 * different kinds of rows needs that concern in its own bands, and the bands
 * in {@link matchScore} keep an early hit above a late one.
 *
 * A one-character fragment considers every position so a later, stronger
 * boundary can outrank the first occurrence.
 */

/**
 * Character classes the bonus matrix distinguishes.
 *
 * Path and field separators receive a distinct class because a segment start
 * is a boundary a reader aims at even though no whitespace precedes it.
 */
const WHITE = 0
const NON_WORD = 1
const DELIMITER = 2
const LOWER = 3
const UPPER = 4
const LETTER = 5
const NUMBER = 6

/** What one aligned character is worth, and what a gap costs. */
const SCORE_MATCH = 16
const SCORE_GAP_START = -3
const SCORE_GAP_EXTENSION = -1

/** What starting a word is worth, before the boundary class is considered. */
const BONUS_BOUNDARY = SCORE_MATCH / 2
const BONUS_NON_WORD = SCORE_MATCH / 2
/** A camel hump or a digit beside a letter pays one gap step less than a word start. */
const BONUS_CAMEL_123 = BONUS_BOUNDARY + SCORE_GAP_EXTENSION
/** What continuing a run is worth, priced against the gap it avoids opening. */
const BONUS_CONSECUTIVE = -(SCORE_GAP_START + SCORE_GAP_EXTENSION)
/** The first character of a fragment carries its bonus twice, because it is what the reader aimed at. */
const BONUS_FIRST_CHAR_MULTIPLIER = 2
/** A word after whitespace or the start of the text is the strongest boundary there is. */
const BONUS_BOUNDARY_WHITE = BONUS_BOUNDARY + 2
/** A word after a delimiter is next, because no whitespace marks it. */
const BONUS_BOUNDARY_DELIMITER = BONUS_BOUNDARY + 1

/** The class a text begins in, so its first character can open a word. */
const INITIAL_CLASS = WHITE
const DELIMITER_CHARACTERS = '/,:;|'
const WHITE_CHARACTERS = ' \t\n\v\f\r\u0085\u00a0'

const NUMBER_PATTERN = /[0-9]/

/**
 * Preserve word boundaries for characters outside ASCII.
 *
 * Treating a letter such as é as punctuation would grant an artificial boundary
 * bonus to the following letter and distort ranking across scripts.
 */
const UNICODE_SPACE_PATTERN = /\p{White_Space}/u
const UNICODE_LOWER_PATTERN = /\p{Ll}/u
const UNICODE_UPPER_PATTERN = /\p{Lu}/u
const UNICODE_NUMBER_PATTERN = /\p{N}/u
const UNICODE_LETTER_PATTERN = /\p{L}/u

function classOf(character: string): number {
  if (character >= 'a' && character <= 'z') return LOWER
  if (character >= 'A' && character <= 'Z') return UPPER
  if (NUMBER_PATTERN.test(character)) return NUMBER
  if (WHITE_CHARACTERS.includes(character)) return WHITE
  if (DELIMITER_CHARACTERS.includes(character)) return DELIMITER
  if (UNICODE_SPACE_PATTERN.test(character)) return WHITE
  if (UNICODE_LOWER_PATTERN.test(character)) return LOWER
  if (UNICODE_UPPER_PATTERN.test(character)) return UPPER
  if (UNICODE_NUMBER_PATTERN.test(character)) return NUMBER
  if (UNICODE_LETTER_PATTERN.test(character)) return LETTER
  return NON_WORD
}

/**
 * What a character earns given the class before it.
 *
 * Boundary credit takes precedence over camel and digit transitions so an
 * opening segment is not scored as an internal hump. Separator matches retain
 * credit because the fragment may name the separator itself.
 */
function bonusFor(previous: number, current: number): number {
  if (current >= NON_WORD) {
    if (previous === WHITE) return BONUS_BOUNDARY_WHITE
    if (previous === DELIMITER) return BONUS_BOUNDARY_DELIMITER
    if (previous === NON_WORD) return BONUS_BOUNDARY
  }
  if ((previous === LOWER && current === UPPER) || (previous !== NUMBER && current === NUMBER)) {
    return BONUS_CAMEL_123
  }
  if (current === NON_WORD || current === DELIMITER) return BONUS_NON_WORD
  if (current === WHITE) return BONUS_BOUNDARY_WHITE
  return 0
}

/**
 * The lowercase of one code point, always exactly one code point back.
 *
 * JavaScript's whole-string lowercase can expand a character into two, or pick
 * a form that depends on its neighbours, and either one would move every index
 * after it in a table that has to line up with the original text.
 */
function simpleLower(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code + 0x20
  if (code < 0x80) return code
  return String.fromCodePoint(code).toLowerCase().codePointAt(0) ?? code
}

/** The comparison view of a text: one folded code point and one bonus per code point. */
interface PreparedText {
  readonly folded: Uint32Array
  readonly bonuses: Int32Array
}

function prepare(text: string): PreparedText {
  const characters = [...text]
  const folded = new Uint32Array(characters.length)
  const bonuses = new Int32Array(characters.length)
  let previousClass = INITIAL_CLASS
  for (let at = 0; at < characters.length; at += 1) {
    const character = characters[at] ?? ''
    const currentClass = classOf(character)
    folded[at] = simpleLower(character.codePointAt(0) ?? 0)
    bonuses[at] = bonusFor(previousClass, currentClass)
    previousClass = currentClass
  }
  return { folded, bonuses }
}

function foldQuery(needle: string): Uint32Array {
  const characters = [...needle]
  const folded = new Uint32Array(characters.length)
  for (let at = 0; at < characters.length; at += 1) {
    folded[at] = simpleLower((characters[at] ?? '').codePointAt(0) ?? 0)
  }
  return folded
}

/**
 * The case-folded text the scorer compares against.
 *
 * A caller that ranks in bands decides with the same view of a row the scorer
 * will use, so the fold is shared rather than spelled a second time: a second
 * case mapping could disagree on characters outside ASCII.
 */
export function foldSimple(text: string): string {
  let folded = ''
  for (const character of text) {
    folded += String.fromCodePoint(simpleLower(character.codePointAt(0) ?? 0))
  }
  return folded
}

/** Find the earliest valid positions for each query code point, rejecting missing candidates cheaply. */
function findEarliestPositions(query: Uint32Array, folded: Uint32Array): Int32Array | undefined {
  const earliest = new Int32Array(query.length)
  let searched = 0
  for (let index = 0; index < query.length; index += 1) {
    const character = query[index] ?? 0
    const found = folded.indexOf(character, searched)
    if (found < 0) return undefined
    earliest[index] = found
    searched = found + 1
  }
  return earliest
}

/** Seed row zero scores and run lengths for the opening character of the fragment. */
function scoreOpeningRow(
  firstCharacter: number,
  text: PreparedText,
  trackBest: boolean,
): { readonly row: Int32Array; readonly runs: Int32Array; readonly best: number } {
  const textLength = text.folded.length
  const row = new Int32Array(textLength)
  const runs = new Int32Array(textLength)
  let best = 0
  let running = 0
  let inGap = false
  for (let at = 0; at < textLength; at += 1) {
    if (text.folded[at] === firstCharacter) {
      running = SCORE_MATCH + (text.bonuses[at] ?? 0) * BONUS_FIRST_CHAR_MULTIPLIER
      runs[at] = 1
      inGap = false
    } else {
      running = Math.max(running + (inGap ? SCORE_GAP_EXTENSION : SCORE_GAP_START), 0)
      inGap = true
    }
    row[at] = running
    if (trackBest && running > best) best = running
  }
  return { row, runs, best }
}

/** Score a matched character position by weighing consecutive run bonuses against gap penalties. */
function scoreMatchedCell(
  text: PreparedText,
  at: number,
  previousRow: Int32Array,
  previousRuns: Int32Array,
  skipped: number,
): { readonly matched: number; readonly consecutive: number } {
  let matched = (previousRow[at - 1] ?? 0) + SCORE_MATCH
  const bonus = text.bonuses[at] ?? 0
  let consecutive = (previousRuns[at - 1] ?? 0) + 1
  let credit = bonus
  if (consecutive > 1) {
    const chunkStart = text.bonuses[at - consecutive + 1] ?? 0
    // A fresh word start inside a run is a new chunk, not a longer one.
    if (bonus >= BONUS_BOUNDARY && bonus > chunkStart) {
      consecutive = 1
    } else {
      credit = Math.max(bonus, BONUS_CONSECUTIVE, chunkStart)
    }
  }
  // A losing match cannot pass consecutive credit into the next row:
  // that would reward a run the retained alignment did not choose.
  if (matched + credit < skipped) {
    return { matched: matched + bonus, consecutive: 0 }
  }
  matched += credit
  return { matched, consecutive }
}

/** Compute one dynamic-programming row and retain best score if evaluating the final query character. */
function advanceAlignmentRow(
  character: number,
  text: PreparedText,
  previousRow: Int32Array,
  previousRuns: Int32Array,
  from: number,
  latest: number,
): number {
  const textLength = text.folded.length
  const row = new Int32Array(textLength)
  const runs = new Int32Array(textLength)
  let left = 0
  let inGap = false
  let rowBest = 0
  for (let at = from; at <= latest; at += 1) {
    const skipped: number = left + (inGap ? SCORE_GAP_EXTENSION : SCORE_GAP_START)
    let matched = 0
    let consecutive = 0
    if (text.folded[at] === character) {
      const cell = scoreMatchedCell(text, at, previousRow, previousRuns, skipped)
      matched = cell.matched
      consecutive = cell.consecutive
    }
    runs[at] = consecutive
    inGap = matched < skipped
    const score = Math.max(matched, skipped, 0)
    row[at] = score
    left = score
    if (score > rowBest) rowBest = score
  }
  // Retain only the previous score and run rows: the next recurrence needs
  // those rows, not the full alignment table.
  previousRow.set(row)
  previousRuns.set(runs)
  return rowBest
}

/**
 * The best reading of `needle` inside `haystack`, or undefined when its
 * characters do not all appear in order.
 *
 * Both sides are read case-insensitively, and an empty fragment narrows
 * nothing.
 */
export function fuzzyScore(needle: string, haystack: string): number | undefined {
  const query = foldQuery(needle.trim())
  const queryLength = query.length
  if (queryLength === 0) return 0
  const text = prepare(haystack)
  const textLength = text.folded.length
  if (queryLength > textLength) return undefined

  // The earliest each character of the fragment can sit, so a row never reads
  // left of where its own character could first match. The scan is also the
  // cheap rejection: most candidates in a workspace do not contain the
  // fragment at all, and an alignment table for each would cost more than the
  // list of them is worth.
  const earliest = findEarliestPositions(query, text.folded)
  if (earliest === undefined) return undefined

  // The last place the fragment's final character appears: no alignment can
  // reach past it, so no row is scored there.
  const lastCharacter = query[queryLength - 1] ?? 0
  let latest = textLength - 1
  while (latest > 0 && text.folded[latest] !== lastCharacter) latest -= 1

  const opening = scoreOpeningRow(query[0] ?? 0, text, queryLength === 1)
  let best = opening.best
  for (let index = 1; index < queryLength; index += 1) {
    const rowBest = advanceAlignmentRow(
      query[index] ?? 0,
      text,
      opening.row,
      opening.runs,
      earliest[index] ?? 0,
      latest,
    )
    if (index === queryLength - 1) best = rowBest
  }
  return best
}
