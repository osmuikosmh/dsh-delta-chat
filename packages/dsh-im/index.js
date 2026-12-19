import { DshImAdapter } from './lib/adapter.js'

export const name = 'dsh-ouk-dsh-im'
export const inject = ['oukCore']

/**
 * DSH IM as an Ouk adapter. DSH owns the bots and platform connections; Ouk
 * handles the people, conversations and model turns behind them.
 */
export function apply(ctx, rawConfig = {}) {
  const core = ctx.oukCore
  let adapter = null
  const transport = () => {
    adapter ||= new DshImAdapter({ core, ctx, config: rawConfig, logger: ctx.logger })
    return adapter
  }
  ctx.effect(() => {
    const off = core.registerAdapter('dsh-im', async () => transport())
    return () => { off?.() }
  }, 'ouk:dsh-im')
  return transport()
}
