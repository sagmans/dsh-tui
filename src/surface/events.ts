import type { Context } from '@deepseek-ai/cordis'

/** Subscribe to a Cordis event by name without hard-coding harness package event-map augmentations. */
export function listenForSurfaceEvent(
  ctx: Context,
  name: string,
  handler: (...args: readonly unknown[]) => void,
): () => void {
  return (
    ctx.on as unknown as (
      event: string,
      listener: (...args: readonly unknown[]) => void,
    ) => () => void
  )(name, handler)
}
