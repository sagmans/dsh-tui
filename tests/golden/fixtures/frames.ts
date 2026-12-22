/**
 * Transcript, markdown, dispatched-call, and terminal-text golden frame builders.
 */

import { vi } from 'vitest'
import { cardOfCall, cardOfResult } from '@/cards/presenter.ts'
import { contentLines } from '@/cards.ts'
import { TranscriptModel } from '@/transcript.ts'
import { WorkDock } from '@/ui/dock.ts'
import type { StatusBar } from '@/ui/status.ts'
import { DEFAULT_VIEW_STATE, type TranscriptView } from '@/ui/view.ts'
import { WorkFold } from '@/work.ts'
import {
  buildGoldenTranscriptView,
  defaultStatusBar,
  FIXTURE_COMMAND,
  FIXTURE_FILE,
  FIXTURE_FILE_LINES,
  FIXTURE_OUTPUT,
  FIXTURE_PRUNED_RESULTS,
  FIXTURE_RUNNING_MS,
  FIXTURE_STARTED_AT,
  fixturePresenter,
  theme,
} from './frame-support.ts'

/** Apply prompt, plugin notice, and assistant reply events shared by transcript and dock snapshots. */
function applyConversationEvents(
  feed: (event: { type: string; data?: unknown }) => void,
  model: TranscriptModel,
): void {
  model.apply({
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: 'add a dock above the editor' }],
      source: { kind: 'user' },
    },
  })
  feed({
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: '<system-reminder>\nfollow the plan\nkeep it short' }],
      source: { kind: 'plugin', plugin: 'dsh-agent-instructions' },
    },
  })
  // The loop opened a step before it called the model, which is where the frame's
  // air between the prompt and what answered it comes from.
  feed({ type: 'step/start', data: { turn: 1, step: 1 } })
  // The thought arrives the way the provider records it — a block of the
  // message, not a live delta — which is the only path a resume can replay.
  model.apply({
    type: 'assistant/message',
    data: {
      message: {
        content: [
          { type: 'reasoning', text: 'the dock needs the fold\nand the fold needs the events' },
          {
            type: 'text',
            text: 'Done.\n\n- fold the work state\n- render it only when it says something\n\n```ts\nconst dock = new WorkDock(state, theme)\n```',
          },
        ],
      },
    },
  })
}

/** Apply tool calls, replacement pruning, compaction marker, and todo work state to the golden model. */
function applyToolAndWorkEvents(
  feed: (event: { type: string; data?: unknown }) => void,
  model: TranscriptModel,
): void {
  model.apply({
    type: 'tool/call',
    data: { name: 'bash', arguments: `{"command":"${FIXTURE_COMMAND}"}`, callId: 'c1' },
  })
  model.apply({
    type: 'tool/result',
    data: {
      message: {
        content: [{ type: 'tool-result', toolCallId: 'c1', text: FIXTURE_OUTPUT }],
        isError: false,
      },
    },
  })
  // A card whose rows the reader has not asked for: folded, only its header
  // survives, and the same fold keeps a shell run's output out of the flow.
  model.apply({
    type: 'tool/call',
    data: { name: 'read', arguments: `{"path":"${FIXTURE_FILE}"}`, callId: 'c2' },
  })
  model.apply({
    type: 'tool/result',
    data: {
      message: {
        content: [{ type: 'tool-result', toolCallId: 'c2', text: FIXTURE_FILE_LINES.join('\n') }],
        isError: false,
      },
    },
  })
  // Existing snapshots must retain the original headers and output after model-context pruning.
  for (const replacement of FIXTURE_PRUNED_RESULTS) model.apply(replacement)
  // Pin the history marker beside completed, active, and pending checklist states.
  model.apply({
    type: 'compaction/summary',
    data: { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 4200 },
  })
  feed({ type: 'plan/mode', data: { active: true } })
  feed({
    type: 'todo/write',
    data: {
      todos: [
        { content: 'write the dock', status: 'completed' },
        { content: 'verify the dock', status: 'in_progress' },
        { content: 'document the dock', status: 'pending' },
      ],
    },
  })
}

/**
 * Keep transcript and dock projections on the same scenario by sharing their durable events.
 * Include a user prompt and a plugin notice so injected instructions do not read as user speech.
 */
export function fixture(frameTheme = theme): {
  view: TranscriptView
  dock: WorkDock
  status: StatusBar
} {
  const model = new TranscriptModel(fixturePresenter())
  const work = new WorkFold()
  const feed = (event: { type: string; data?: unknown }): void => {
    model.apply(event)
    work.apply(event)
  }
  applyConversationEvents(feed, model)
  applyToolAndWorkEvents(feed, model)
  return {
    view: buildGoldenTranscriptView(model, frameTheme),
    dock: new WorkDock(
      () => work.state(),
      frameTheme,
      () => [],
      () => [],
      () => {},
    ),
    status: defaultStatusBar(frameTheme),
  }
}

/**
 * A reply whose diagram is the answer at a comfortable width and the source at
 * a cramped one: the drawing is 43 columns, which is exactly the boundary a
 * terminal can be on either side of.
 */
const FIXTURE_DIAGRAM = [
  '```mermaid',
  'flowchart TB',
  '  A["read the event log"] --> B["fold settled entries"]',
  '  B --> C{"cursor moved?"}',
  '  C -->|"yes"| D["rebuild the rows"]',
  '  C -->|"no"| E["reuse the cache"]',
  '```',
].join('\n')

export function mermaidFixture(frameTheme = theme): TranscriptView {
  const model = new TranscriptModel(fixturePresenter())
  model.apply({
    type: 'assistant/message',
    data: {
      message: {
        content: [
          {
            type: 'text',
            text: `The fold keeps a session small.\n\n${FIXTURE_DIAGRAM}\n\nSettled rows are cached.`,
          },
        ],
      },
    },
  })
  return buildGoldenTranscriptView(model, frameTheme, { mermaidMode: 'streaming' })
}

/** A prompt and a thought that carry markdown, with the thought opened. */
const MARKDOWN_PROMPT = 'summarize this:\n\n- first item\n- second item\n\n```ts\nconst x = 1\n```'
const MARKDOWN_THOUGHT = '**weigh** the options\n\n1. keep the parser\n2. drop the cache'

/**
 * The frame owns the prompt's markdown width and the thought's indent, so these
 * frames pin where a list and a fence land inside the box, and that an opened
 * thought's markdown stays in its own shade rather than the answer's.
 */
export function markdownMessages(frameTheme = theme): TranscriptView {
  const model = new TranscriptModel(fixturePresenter())
  model.apply({
    type: 'user/message',
    data: { content: [{ type: 'text', text: MARKDOWN_PROMPT }], source: { kind: 'user' } },
  })
  model.apply({ type: 'step/start', data: { turn: 1, step: 1 } })
  model.apply({
    type: 'assistant/message',
    data: {
      message: {
        content: [
          { type: 'reasoning', text: MARKDOWN_THOUGHT },
          { type: 'text', text: 'Kept the parser.' },
        ],
      },
    },
  })
  return buildGoldenTranscriptView(model, frameTheme, {
    state: { expandCards: false, expandReasoning: true, expandSubCalls: false },
  })
}

/**
 * A frame with one call still in flight.
 *
 * The clock is pinned rather than read: a snapshot of a running row carries the
 * elapsed time it was drawn with, so a real clock would make the frame differ on
 * every run and pin nothing.
 */
export function runningFrame(frameTheme = theme): TranscriptView {
  vi.setSystemTime(FIXTURE_STARTED_AT)
  const model = new TranscriptModel(fixturePresenter())
  model.apply({
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'run the suite' }], source: { kind: 'user' } },
  })
  model.apply({
    type: 'tool/call',
    data: { name: 'bash', arguments: `{"command":"${FIXTURE_COMMAND}"}`, callId: 'c1' },
  })
  vi.setSystemTime(FIXTURE_STARTED_AT + FIXTURE_RUNNING_MS)
  return buildGoldenTranscriptView(model, frameTheme)
}

/**
 * A frame with one program whose dispatched calls are in three different states.
 *
 * The surface draws what the log told it about each call and nothing more, so the
 * frame is the only place the three marks are seen together on one card.
 */
export function dispatchedFrame(frameTheme = theme): TranscriptView {
  vi.setSystemTime(FIXTURE_STARTED_AT)
  const model = new TranscriptModel(fixturePresenter())
  model.apply({
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'check the tree' }], source: { kind: 'user' } },
  })
  model.apply({
    type: 'tool/call',
    data: { name: 'run_code', arguments: '{"description":"check the tree"}', callId: 'root' },
  })
  const commands = ['git status', 'exit 3', 'pnpm test']
  commands.forEach((command, at) => {
    const subCallId = `root:ptc:${at + 1}`
    model.apply({
      type: 'tool/ptc-dispatch-start',
      data: {
        rootCallId: 'root',
        parentCallId: 'root',
        subCallId,
        name: 'bash',
        arguments: { command },
      },
    })
    if (command === 'pnpm test') return
    model.apply({
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: 'root',
        parentCallId: 'root',
        subCallId,
        name: 'bash',
        arguments: { command },
        isError: command !== 'git status',
        content: [],
      },
    })
  })
  vi.setSystemTime(FIXTURE_STARTED_AT + FIXTURE_RUNNING_MS)
  return buildGoldenTranscriptView(model, frameTheme, {
    state: { ...DEFAULT_VIEW_STATE, expandSubCalls: true },
  })
}

/**
 * A tool row a terminal would have acted on: a tab on its stop, a colour run,
 * and a carriage return that rewrites the row it sits on.
 *
 * These are the three things a reader must not be shown raw — a tab is a jump,
 * not eight spaces; a colour is not a word; and only the last state of a
 * progress bar was ever meant to be read.
 */
const TERMINAL_TEXT_OUTPUT = [
  'name\trole',
  '\u001b[31mred\u001b[0m plain',
  'progress 10%\rprogress 100%',
].join('\n')

export function terminalTextFrame(frameTheme = theme): TranscriptView {
  const model = new TranscriptModel({
    call: (name) => cardOfCall({ card: 'terminal', title: 'run report' }, name),
    result: (name, input) =>
      cardOfResult(
        { card: 'terminal', output: TERMINAL_TEXT_OUTPUT, exitCode: 0 },
        { name, failed: input.isError, contentLines: contentLines(input.content) },
      ),
  })
  model.apply({ type: 'tool/call', data: { name: 'run', arguments: '{}', callId: 'c1' } })
  model.apply({
    type: 'tool/result',
    data: {
      message: {
        content: [{ type: 'tool-result', toolCallId: 'c1', text: TERMINAL_TEXT_OUTPUT }],
        isError: false,
      },
    },
  })
  return buildGoldenTranscriptView(model, frameTheme, {
    state: { expandCards: true, expandReasoning: false, expandSubCalls: false },
  })
}
