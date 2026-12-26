import { registerTui } from '../../lib/tui.js'

export const name = 'dsh-ouk-tui'
export const inject = ['oukCore', 'tuiScenes', 'commands']

export function apply(ctx) {
  registerTui(ctx, ctx.oukCore)
}
