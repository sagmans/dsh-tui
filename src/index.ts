import type { Context } from '@deepseek-ai/cordis'
import { describeMissingRequired, probeComposition } from './compat/probe.ts'
import { resolveConfig } from './config.ts'
import { TUI_KEYMAP_SERVICE } from './keymaps.ts'
import { runModelList } from './model-list.ts'
import { PROFILE_MILESTONE, PROFILE_PHASE, TUI_PROFILING_SERVICE } from './profiling.ts'
import { LIST_MODELS_SERVICE } from './startup.ts'
import {
  createCoreSurfaceOwners,
  createDomainSurfaceOwners,
  createViewsAndSession,
  mountSurfaceCommandsAndListeners,
  type SurfaceRefs,
} from './surface/mount.ts'

export { Config } from './config.ts'

export const name = 'tui'

/**
 * Services the surface cannot run without.
 */
export const inject = ['agents', 'tools', 'agentPresets', TUI_KEYMAP_SERVICE]

/**
 * Refuse to run without a real terminal.
 */
export function assertInteractiveTerminal(): void {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new Error(
      'dsh-tui: both stdin and stdout must be TTYs; run this profile from a terminal or SSH session',
    )
  }
}

/**
 * Mount the terminal surface over the composed agent plane.
 */
export function apply(ctx: Context, config: unknown): void {
  const profiling = ctx.get(TUI_PROFILING_SERVICE)
  const finishSurface = profiling?.begin(PROFILE_PHASE.surface)
  const appExit = ctx.get('appExit')
  if (appExit === undefined) {
    throw new Error(
      'dsh-tui: the dsh launcher must provide appExit; start this surface with dsh --profile tui',
    )
  }

  if (ctx.get(LIST_MODELS_SERVICE) === true) {
    const appReady = ctx.get('appReady')
    if (appReady === undefined) {
      throw new Error(
        'dsh-tui: the dsh launcher must provide appReady; start this surface with dsh --profile tui',
      )
    }
    appReady.onReady(() => void runModelList(ctx, appExit))
    return
  }

  const resolved = resolveConfig(config)
  assertInteractiveTerminal()
  const probe = probeComposition((service) => ctx.get(service) !== undefined)
  if (probe.missingRequired.length > 0) throw new Error(describeMissingRequired(probe))

  const refs: SurfaceRefs = {}
  createCoreSurfaceOwners(ctx, config, resolved, refs)
  createDomainSurfaceOwners(ctx, resolved, appExit, refs)
  createViewsAndSession(ctx, resolved, refs)
  const commands = mountSurfaceCommandsAndListeners(ctx, resolved, probe, refs)

  finishSurface?.()
  profiling?.mark(PROFILE_MILESTONE.surfaceMounted)

  void commands.start().catch((error: unknown) => {
    refs.terminalLifecycle?.requestExit(1, error instanceof Error ? error.message : String(error))
  })
}
