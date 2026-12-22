/**
 * Ordered PTY exercise phases and receipt assertions shared by software and native cursor runs.
 */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { CARD_DETAIL_MAX } from '../lib/cards.js'
import { NATIVE_CURSOR_MODE, SOFTWARE_CURSOR_MODE } from '../lib/terminal/cursor.js'

const KEY_INTERVAL_MS = 10
const DRAIN_MS = 100
const ASCII_COUNT = 100
const ASCII_KEY = 'a'
const UNICODE_TEXT = '中😀a\u0308'
const PASTE_TEXT = 'paste中😀'
const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
const PICKER_BYTES = '\x10'
const BORROW_BYTES = '\x02'
const HANDOFF_BYTES = '\x05'
const LEFT_BYTES = '\x1b[D'
const REPLACE_DRAFT_BYTES = '\x04'
const SUSPENDED = 'terminal-behavior-suspended'
const RESUMED = 'terminal-behavior-resumed'
const RECEIPT = 'terminal-behavior-receipt:'
const KITTY_PRESS = '\x1b[97;1u'
const KITTY_REPEAT = '\x1b[97;1:2u'
const KITTY_RELEASE = '\x1b[97;1:3u'
const KITTY_COMMAND = '\x1b[97;5u'
const ACCEPTED_KITTY_EVENTS = 2
const ERASE_DISPLAY = /\x1b\[(?:2|3)J/g
const ENTER_SCREEN = '\x1b[?1049h'
const EXIT_SCREEN = '\x1b[?1049l'
const FOCUS_IN = '\x1b[I'
const FOCUS_OUT = '\x1b[O'
const CURSOR_SHOW = '\x1b[?25h'
const CURSOR_HIDE = '\x1b[?25l'
const BLINK_ENABLED = '\x1b[?12h'
const CURSOR_MODES_RESTORED = '\x1b[?1004r\x1b[?12r'
const TINY_HEIGHTS = [1, 2, 3]
const DIAGNOSTIC_TAIL_CHARACTERS = 2000
const EXIT_SUCCESS = 0
const REQUIRED_CURSOR_PHASES = 3
const REQUIRED_STREAM_UPDATES = 2

const CURSOR_ERRORS = {
  blink: 'terminal-behavior: software cursor did not blink during continuous streaming',
  hardware: 'software mode exposed the hardware cursor',
  returnedHardware: 'software mode exposed hardware cursor after focus return',
  blurred: 'blurred editor retained a software cursor',
  pickerHardware: 'picker retained the hardware cursor',
  pickerEditing: 'picker retained an editing cursor',
  handoff: 'terminal handoff did not suspend',
  stopped: 'stopped owner wrote while terminal was borrowed',
}

/** Update the active software cursor blink probe when synchronized output is idle. */
export function advanceCursorProbe(screen, cursorProbe) {
  if (!cursorProbe || screen.synchronized) return
  const visible = screen.inverseAt(screen.x, screen.y)
  const text = screen.text()
  const phases = cursorProbe.phases
  if (phases.length === 0 && !visible) return
  if (phases.at(-1)?.visible !== visible) phases.push({ visible, updates: 0 })
  if (text !== cursorProbe.text) phases.at(-1).updates++
  cursorProbe.text = text
  if (
    phases.length >= REQUIRED_CURSOR_PHASES &&
    phases.every((phase) => phase.updates >= REQUIRED_STREAM_UPDATES)
  ) {
    cursorProbe.resolve()
  }
}

/** Exercise typing, focus transitions, borrowed cursor, picker input, handoff, and tiny resizes. */
export async function exerciseModeWorkload(ctx) {
  const { cursorMode, child, screen, cols, rows, resizeWidths, readyText } = ctx
  for (const width of resizeWidths) {
    assert.equal(ctx.isExited(), false, ctx.output().slice(-DIAGNOSTIC_TAIL_CHARACTERS))
    if (width === cols) ctx.markRestoreOffset()
    screen.resize(width, rows)
    child.resize(width, rows)
    await delay(DRAIN_MS)
  }
  await Promise.race([ctx.restoredPromise, ctx.deadlinePromise])
  assert.equal(ctx.isExited(), false, ctx.output().slice(-DIAGNOSTIC_TAIL_CHARACTERS))
  const typingOffset = ctx.output().length
  for (let index = 0; index < ASCII_COUNT; index++) {
    child.write(ASCII_KEY)
    await delay(KEY_INTERVAL_MS)
  }
  child.write(UNICODE_TEXT)
  await delay(DRAIN_MS)
  child.write(PASTE_START + PASTE_TEXT + PASTE_END)
  await delay(DRAIN_MS)
  await verifyFocusAndBorrow(ctx, cursorMode, child, screen)
  await verifyPickerAndHandoff(ctx, child, screen, typingOffset, readyText)
  for (const height of TINY_HEIGHTS) {
    screen.resize(cols, height)
    child.resize(cols, height)
    await delay(DRAIN_MS)
  }
  return { tinyHeights: TINY_HEIGHTS }
}

async function verifyFocusAndBorrow(ctx, cursorMode, child, screen) {
  if (cursorMode === NATIVE_CURSOR_MODE)
    assert.ok(ctx.output().includes(BLINK_ENABLED), 'native cursor blinking was not requested')
  else assert.equal(screen.hardwareCursorVisible(), false, CURSOR_ERRORS.hardware)
  child.write(FOCUS_OUT)
  await delay(DRAIN_MS)
  assert.ok(
    ctx.output().lastIndexOf(CURSOR_HIDE) > ctx.output().lastIndexOf(CURSOR_SHOW),
    'background redraw showed the cursor',
  )
  assert.equal(screen.inverseAt(screen.x, screen.y), false, CURSOR_ERRORS.blurred)
  child.write(FOCUS_IN)
  await delay(DRAIN_MS)
  if (cursorMode === NATIVE_CURSOR_MODE)
    assert.ok(
      ctx.output().lastIndexOf(CURSOR_SHOW) > ctx.output().lastIndexOf(CURSOR_HIDE),
      'focus return did not restore the cursor',
    )
  else assert.equal(screen.hardwareCursorVisible(), false, CURSOR_ERRORS.returnedHardware)
  if (cursorMode === SOFTWARE_CURSOR_MODE) await ctx.expectBlink(CURSOR_ERRORS.blink)
  child.write(BORROW_BYTES)
  await ctx.waitForFrame(() =>
    cursorMode === SOFTWARE_CURSOR_MODE
      ? screen.inverseAt(screen.x, screen.y)
      : screen.hardwareCursorVisible(),
  )
  if (cursorMode === SOFTWARE_CURSOR_MODE) {
    await ctx.expectBlink(CURSOR_ERRORS.blink)
    await ctx.waitForFrame(() => !screen.inverseAt(screen.x, screen.y))
    child.write(LEFT_BYTES)
    await ctx.waitForFrame(() => screen.inverseAt(screen.x, screen.y))
    await ctx.waitForFrame(() => !screen.inverseAt(screen.x, screen.y))
    child.write(REPLACE_DRAFT_BYTES)
    await ctx.waitForFrame(() => screen.inverseAt(screen.x, screen.y))
  }
  child.write(BORROW_BYTES)
  await delay(DRAIN_MS)
}

async function verifyPickerAndHandoff(ctx, child, screen, typingOffset, readyText) {
  child.write(PICKER_BYTES)
  await delay(DRAIN_MS)
  for (const data of [
    KITTY_PRESS,
    KITTY_REPEAT,
    KITTY_RELEASE,
    KITTY_COMMAND,
    UNICODE_TEXT,
    PASTE_START + PASTE_TEXT + PASTE_END,
  ]) {
    child.write(data)
    await delay(DRAIN_MS)
  }
  assert.equal(
    ctx.output().slice(typingOffset).match(ERASE_DISPLAY)?.length ?? 0,
    0,
    'typing must not clear the whole screen',
  )
  assert.equal(screen.hardwareCursorVisible(), false, CURSOR_ERRORS.pickerHardware)
  assert.equal(screen.inverseAt(screen.x, screen.y), false, CURSOR_ERRORS.pickerEditing)
  child.write(PICKER_BYTES)
  await delay(DRAIN_MS)
  child.write(FOCUS_OUT)
  await ctx.waitForFrame(
    () => !screen.hardwareCursorVisible() && !screen.inverseAt(screen.x, screen.y),
  )
  const handoffOffset = ctx.output().length
  child.write(HANDOFF_BYTES)
  await ctx.waitForFrame(() => ctx.output().includes(RESUMED, handoffOffset))
  const suspendedOffset = ctx.output().indexOf(SUSPENDED, handoffOffset)
  const resumedOffset = ctx.output().indexOf(RESUMED, handoffOffset)
  await ctx.waitForFrame(() => ctx.output().includes(readyText, resumedOffset))
  assert.notEqual(suspendedOffset, -1, CURSOR_ERRORS.handoff)
  assert.equal(
    ctx
      .output()
      .slice(suspendedOffset + SUSPENDED.length, resumedOffset)
      .trim(),
    '',
    CURSOR_ERRORS.stopped,
  )
  if (ctx.cursorMode === SOFTWARE_CURSOR_MODE) await ctx.expectBlink(CURSOR_ERRORS.blink)
}

/** Verify clean exit receipt fields, escape restoration, and print structured proof. */
export function verifyModeReceipt(output, status, readyOffset, resizeWidths, meta) {
  assert.equal(status.exitCode, EXIT_SUCCESS, output.slice(-DIAGNOSTIC_TAIL_CHARACTERS))
  const receiptOffset = output.lastIndexOf(RECEIPT)
  assert.notEqual(receiptOffset, -1, 'terminal receipt missing')
  const receipt = JSON.parse(output.slice(receiptOffset + RECEIPT.length).split(/\r?\n/)[0])
  assert.equal(
    receipt.draft,
    ASCII_KEY.repeat(ASCII_COUNT) + UNICODE_TEXT + PASTE_TEXT,
    'draft lost native input',
  )
  assert.equal(
    receipt.filter,
    ASCII_KEY.repeat(ACCEPTED_KITTY_EVENTS) + UNICODE_TEXT + PASTE_TEXT,
    'Kitty release/command leaked into the filter',
  )
  assert.equal(receipt.enteredRawMode, true, 'native TTY never entered raw mode')
  assert.equal(receipt.rawMode, false, 'terminal stayed in raw mode')
  assert.deepEqual(receipt.failures, [], 'native frame failed')
  assert.equal(receipt.foldedNotice, true, 'large injected message did not reach the transcript')
  assert.equal(
    receipt.toolFoldLines,
    receipt.foldLineCount,
    'large tool result lost its full line count',
  )
  assert.equal(
    receipt.toolFoldRows,
    CARD_DETAIL_MAX,
    'large tool result exceeded its retained row budget',
  )
  for (const width of resizeWidths)
    assert.ok(
      receipt.renderedWidths.includes(width),
      `native frame width ${width} was not rendered`,
    )
  assert.ok(output.slice(0, readyOffset).includes(ENTER_SCREEN), 'alternate screen was not entered')
  assert.ok(
    output.slice(0, receiptOffset).includes(EXIT_SCREEN),
    'alternate screen was not restored',
  )
  assert.ok(
    output.slice(0, receiptOffset).includes(CURSOR_MODES_RESTORED),
    'cursor modes were not restored',
  )
  assert.ok(receipt.outputSamples > 0, 'no native output latency samples')
  console.log(
    JSON.stringify(
      {
        cursorMode: meta.cursorMode,
        cursorChecks: meta.cursorChecks,
        platform: process.platform,
        node: process.version,
        cols: meta.cols,
        rows: meta.rows,
        tinyHeights: meta.tinyHeights,
        resizeWidths,
        ...receipt,
      },
      null,
      2,
    ),
  )
}
