import { DeltaChatAdapter } from './lib/adapter.js'

export const name = 'dsh-ouk-delta-chat'
export const inject = ['oukCore']

/**
 * Delta Chat as an Ouk adapter. The core stays the only thing that talks to
 * the model; this plugin only moves messages and files.
 */
export function apply(ctx, rawConfig = {}) {
  const core = ctx.oukCore
  const adapter = new DeltaChatAdapter({ core, config: rawConfig, logger: ctx.logger })
  ctx.effect(() => {
    core.attachAdapter(adapter).catch((error) => ctx.logger?.warn?.(`[ouk/delta] attach: ${error?.message || error}`))
    return () => core.detachAdapter(adapter.id).catch(() => {})
  }, 'ouk:delta-chat')
  return adapter
}
