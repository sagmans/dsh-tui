/**
 * Shared render stubs, status/dock/picker fixtures, and frozen-clock harnesses
 * backing the golden transcript and styled frame suites.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { TUI } from '@earendil-works/pi-tui'
import { afterEach, beforeEach, vi } from 'vitest'
import { createToolPresenter } from '@/agent/present.ts'
import type { GateCard } from '@/gates.ts'
import { defaultKeymap } from '@/input/actions.ts'
import { DEFAULT_SPACING } from '@/spacing.ts'
import { createTheme } from '@/theme.ts'
import { toolDisplayTable } from '@/tool-display.ts'
import { TranscriptModel } from '@/transcript.ts'
import { WorkDock } from '@/ui/dock.ts'
import { BoxedEditor } from '@/ui/editor.ts'
import { MarkdownRenderer } from '@/ui/markdown.ts'
import { createMermaidTransform } from '@/ui/mermaid.ts'
import { ModelPicker, SessionPicker } from '@/ui/picker.ts'
import { QueueBar } from '@/ui/queue.ts'
import { StashPicker } from '@/ui/stash-picker.ts'
import { StatusBar, type StatusFacts } from '@/ui/status.ts'
import { DEFAULT_VIEW_STATE, TranscriptView } from '@/ui/view.ts'
import { WorkFold } from '@/work.ts'

/**
 * Golden frames.
 *
 * The projection is pure, so a fixed transcript at a fixed width is a stable
 * artefact: these snapshots are the regression contract a TTY cannot give in
 * CI. Both a comfortable and a cramped width are pinned, because wrapping and
 * truncation are where a terminal surface usually breaks.
 */
export const WIDTHS = [80, 40]
/** Existing non-diagram frames pin source text rather than a diagram-mode change. */
export const GOLDEN_MERMAID_MODE = 'off' as const
/** Zero and carry boundaries must never imply time that has not elapsed. */
const ELAPSED_BOUNDARIES_MS = [0, 59_500, 119_500, 3_599_500, 3_600_000]
// Keep baseline layout independent of terminal colour capabilities; callers can supply a styled theme.
export const theme = createTheme('none')
/** Keep route, usage, and directory facts populated and fixed to pin footer wrapping at both widths. */
const STATUS_FACTS: StatusFacts = {
  chord: undefined,
  back: undefined,
  activity: 'idle',
  elapsedMs: undefined,
  provider: 'zai-coding-cn',
  model: 'glm-5.3',
  effort: 'max',
  agentPreset: 'standard',
  preset: 'workspace-write',
  contextTokens: 17_500,
  contextWindow: 1_000_000,
  cacheRate: 0.87,
  uncachedInputTokens: 2_300,
  outputTokens: 3_100,
  cwd: '/Users/quinn/work/cobalt-harbor/sample-workspace/trunk',
  home: '/Users/quinn',
}

/** Freeze elapsed boundary rows so normalized clock labels stay reviewable as actual frames. */
export function elapsedStatus(): StatusBar[] {
  return ELAPSED_BOUNDARIES_MS.map(
    (elapsedMs) =>
      new StatusBar(() => ({ ...STATUS_FACTS, activity: 'working', elapsedMs }), theme),
  )
}

/** The terminal the gate's bar renders against; a golden frame reads its rows only. */
const STUB_TUI = { requestRender: () => {}, terminal: { rows: 24, columns: 80 } } as unknown as TUI
/** The rows this frame pins: a shell command whose output waits behind its fold, and a file read. */
export const FIXTURE_COMMAND = 'pnpm test'
/** A fixed request time and a fixed wait, so a running row's duration is a constant. */
export const FIXTURE_STARTED_AT = 1_000_000
export const FIXTURE_RUNNING_MS = 12_000
export const FIXTURE_OUTPUT = 'Tests  154 passed (154)'
export const FIXTURE_FILE = 'src/ui/view.ts'
export const FIXTURE_FILE_LINES = [
  'const expanded = this.viewState.expandCards',
  'const preview = cardDetailRows(card, expanded)',
  '…',
]
/** Context-only replacements must not rename or duplicate cards whose results already settled. */
export const FIXTURE_PRUNED_RESULTS = ['c1', 'c2'].map((toolCallId, index) => ({
  type: 'tool/result',
  surfaceOp: { op: 'replace', startSeq: index, endSeq: index },
  data: { message: { toolCallId, content: [{ type: 'text', text: '[pruned]' }], isError: false } },
}))

/**
 * Each tool's declared render intent, as the real tools declare it.
 *
 * A frame built without a presenter would fold a plain generic card and pin a
 * surface nobody runs: how a card reads is the tool's own declaration.
 */
export function fixturePresenter(): ReturnType<typeof createToolPresenter> {
  const tools = {
    // The real thing: bash declares a terminal card, and the shipped fold draws
    // it as one row carrying the command, the exit status, and the count of rows
    // waiting behind it. Its title IS the command, so the frame pins the command
    // a reader would run rather than a decorated phrase around it.
    bash: {
      presentCall: (args: { command?: string }) => ({
        card: 'terminal',
        title: args.command ?? '',
      }),
      // The real shell reports the code it ended on, which is the one line of its
      // outcome a dispatched row keeps; a fixture that failed ended non-zero.
      presentResult: (_args: unknown, input: { isError?: boolean }) => ({
        card: 'terminal',
        title: FIXTURE_COMMAND,
        output: FIXTURE_OUTPUT,
        exitCode: input.isError === true ? 1 : 0,
      }),
    },
    read: {
      // A read declares its file as a location, which is what gives the card an
      // argument to colour; the result supplies the lines and the size stats.
      presentCall: () => ({
        card: 'generic',
        title: `Read ${FIXTURE_FILE}`,
        kind: 'read',
        locations: [{ path: FIXTURE_FILE, line: 1 }],
      }),
      presentResult: () => ({
        card: 'read',
        path: FIXTURE_FILE,
        offset: 1,
        lines: FIXTURE_FILE_LINES.map((text, index) => ({ number: index + 1, text })),
        totalLines: FIXTURE_FILE_LINES.length,
      }),
    },
  } as Record<string, unknown>
  return createToolPresenter(
    { tools: { get: (name: string) => tools[name] } } as unknown as Context,
    () => undefined,
  )
}

/** One frozen moment, so a frame with elapsed times is still a stable artefact. */
const NOW = 1_700_000_000_000
// The public policy parser owns defaults; golden callers must not expose its private constants.
export const FIXTURE_TOOL_DISPLAY = toolDisplayTable().default
const GOLDEN_TIMER_APIS: ['Date'] = ['Date']

// Golden ages and elapsed labels must stay fixed without creating test-only production clocks.
beforeEach(() => {
  vi.useFakeTimers({ toFake: GOLDEN_TIMER_APIS })
  vi.setSystemTime(NOW)
})

// Other suites retain native dates and timer behavior after each rendered-frame contract.
afterEach(() => vi.useRealTimers())

/** Construct a TranscriptView over consistent golden frame dependencies. */
export function buildGoldenTranscriptView(
  model: TranscriptModel,
  frameTheme = theme,
  options?: {
    readonly state?: typeof DEFAULT_VIEW_STATE
    readonly mermaidMode?: 'off' | 'streaming'
    readonly gate?: GateCard
  },
): TranscriptView {
  const mermaidMode = options?.mermaidMode ?? GOLDEN_MERMAID_MODE
  const viewState = options?.state ?? DEFAULT_VIEW_STATE
  return new TranscriptView(
    model,
    frameTheme,
    new MarkdownRenderer(
      frameTheme.markdown,
      createMermaidTransform({ theme: frameTheme, mode: () => mermaidMode }),
    ),
    {
      keys: defaultKeymap,
      toolDisplay: () => FIXTURE_TOOL_DISPLAY,
      spacing: () => DEFAULT_SPACING,
      state: () => viewState,
      gate: () => options?.gate,
      picker: () => undefined,
    },
  )
}

/**
 * The footer with drafts parked.
 *
 * Nothing is trimmed: the row carries the running numbers a real session shows,
 * so the frame proves the count survives beside facts it is ranked above.
 */
export function parkedStatus(count: number, frameTheme = theme): StatusBar {
  return new StatusBar(
    () => ({
      ...STATUS_FACTS,
      cwd: '/Users/quinn/work/app',
      stashed: count,
    }),
    frameTheme,
  )
}

/** Build a sample StatusBar using fixed golden status facts. */
export function defaultStatusBar(frameTheme = theme): StatusBar {
  return new StatusBar(() => STATUS_FACTS, frameTheme)
}

/**
 * Combine replayable plan and goal state with live jobs and delegations to pin a busy dock.
 * Include a completed delegation to pin its omission from work in flight.
 */
export function busyDock(frameTheme = theme): WorkDock {
  const work = new WorkFold()
  work.apply({ type: 'plan/mode', data: { active: true } })
  work.apply({
    type: 'todo/write',
    data: {
      todos: [
        { content: 'write the dock', status: 'completed' },
        { content: 'verify the dock', status: 'in_progress' },
      ],
    },
  })
  work.apply({
    type: 'goal/change',
    data: {
      operation: 'create',
      roundsStarted: 6,
      goal: {
        objective: 'complete the plan for this dsh-tui plugin',
        phase: 'active',
        maxGoalRounds: 256,
      },
    },
  })
  const jobs = [
    {
      id: 'bash-1',
      kind: 'bash',
      label: 'sleep 45 && echo bg-done',
      status: 'running' as const,
      startedAt: NOW - 12_000,
      finishedAt: undefined,
    },
  ]
  const runs = [
    {
      runId: 'r1',
      provider: 'spawn',
      id: 'c000cfa3-1111-2222',
      startedAt: NOW - 4_000,
      status: 'running' as const,
    },
    {
      runId: 'r2',
      provider: 'fork',
      id: 'f05abce2-3333-4444',
      startedAt: NOW - 30_000,
      status: 'completed' as const,
      finishedAt: NOW - 28_000,
    },
  ]
  return new WorkDock(
    () => work.state(),
    frameTheme,
    () => jobs,
    () => runs,
    () => {},
  )
}

/**
 * The queue a running turn leaves behind: prompts the agent has not taken yet.
 *
 * The second is longer than one row at the cramped width, so the frame, the
 * wrapping, and the count on the closing rule are all pinned here.
 */
const QUEUED_PROMPTS = [
  'also mention the queue in the summary',
  'and keep the README sentence short, with the same shape the bar above the editor draws',
]
export function queued(frameTheme = theme): QueueBar {
  return new QueueBar(() => QUEUED_PROMPTS, frameTheme)
}

/** Pin title fallback beside directory, age, and event counts; NOW keeps age labels stable. */
export function pickerCard(): SessionPicker {
  return new SessionPicker(
    [
      {
        id: 'tui-session-33e6ddc3-c871-4534-aae1-8c38f7cf69a2',
        cwd: '/Users/quinn/work/cobalt-harbor/sample-workspace/trunk',
        createdAt: NOW - 240_000,
        eventCount: 22,
      },
      {
        id: 'tui-session-f38b6841-9229-4c2f-8c82-0ced1eee68ea',
        cwd: '/Users/quinn/work/cobalt-harbor/sample-workspace/trunk',
        createdAt: NOW - 900_000,
        eventCount: 41,
      },
    ],
    () => new Map([['tui-session-33e6ddc3-c871-4534-aae1-8c38f7cf69a2', 'dock polish']]),
    defaultKeymap,
  )
}

/** Pin the current route and explicit effort in the heading beside current and alternative route choices. */
export function modelPickerCard(): ModelPicker {
  return new ModelPicker(
    () => [
      { provider: 'kimi-coding', model: 'k2', name: 'K2' },
      { provider: 'opencode-go', model: 'qwen3-coder', name: 'Qwen3 Coder' },
      { provider: 'zai-coding-cn', model: 'glm-5.3', name: 'GLM 5.3' },
    ],
    () => ({ provider: 'kimi-coding', model: 'k2', reasoningEffort: 'high' }),
    defaultKeymap,
  )
}

/** Pin command-line draft indexes beside text and frozen ages under the owning bank heading. */
export function stashPickerCard(): StashPicker {
  return new StashPicker(
    [
      {
        entry: {
          id: 'a1',
          text: 'refactor the fold cursor so a resume replays it',
          createdAt: NOW - 90_000,
        },
        index: 0,
      },
      {
        entry: {
          id: 'b2',
          text: 'why does the dock render twice on the first frame?',
          createdAt: NOW - 600_000,
        },
        index: 1,
      },
    ],
    'tui-session-87c1e0d2',
    defaultKeymap,
  )
}

/**
 * A pending question whose option is longer than a cramped terminal holds.
 *
 * A decision is only answerable when its rows are readable, so this frame pins
 * wrapping in place of truncation, the free-text row every question with
 * options carries, and the input bar that row opens.
 */
export function gateCard(typed = ''): TranscriptView {
  const typing = typed !== ''
  const bar = new BoxedEditor(STUB_TUI, theme.editor, defaultKeymap)
  // Match the borrowed question editor so its answer uses dialog framing, not conversation rails.
  bar.disableSubmit = true
  bar.setText(typed)
  const gate: GateCard = {
    kind: 'question',
    title: 'which deployment target?  (1/2)',
    detail: ['showing 1–2 of 9'],
    optionOffset: 0,
    options: [
      {
        label: 'staging-eu-west-1',
        description: 'canary the rollout behind an audit window',
        current: !typing,
        selected: false,
      },
      { label: 'production', description: undefined, current: false, selected: false },
    ],
    custom: {
      label: 'other',
      description: 'type your own answer',
      current: typing,
      selected: typing,
    },
    answerInput: typing ? bar : undefined,
    hint: typing
      ? 'type or paste an answer · enter confirm · ↑↓/ctrl+p/ctrl+n or esc back to options'
      : 'space select · digits pick · 0 answer freely · type to filter · enter confirm · esc skip',
  }
  return buildGoldenTranscriptView(new TranscriptModel(fixturePresenter()), theme, { gate })
}
