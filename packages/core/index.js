import { OukCore } from './lib/core.js'
import { Engine } from './lib/engine.js'
import { Outbound } from './lib/outbound.js'

export const name = 'dsh-ouk-core'
export const inject = []

/**
 * Ouk core: owns people, memory, prompts and conversations. Chat transports
 * are separate plugins that call `ctx.get('oukCore')`.
 */
export function apply(ctx, rawConfig = {}) {
  const core = new OukCore(ctx, rawConfig)
  ctx.provide('oukCore', core)
  ctx.effect(() => {
    core.start().catch((error) => ctx.logger?.warn?.(`[ouk] start: ${error?.message || error}`))
    return () => core.stop().catch(() => {})
  })
  return core
}
