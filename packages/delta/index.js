import { DeltaChatAdapter } from './lib/adapter.js'
import { registerDeltaApi } from './lib/api.js'

export const name = 'dsh-ouk-delta-chat'
export const inject = ['oukCore', 'tools']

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
  const mountApi = (webServer) => {
    registerDeltaApi({ ctx, core, adapter, webServer, logger: ctx.logger }).catch((error) => {
      ctx.logger?.warn?.(`[ouk] delta api: ${error?.message || error}`)
    })
  }
  if (typeof ctx.inject === 'function') {
    try { ctx.inject(['webServer'], (webCtx) => mountApi(webCtx.webServer || webCtx.get('webServer'))) } catch {}
  } else {
    mountApi(typeof ctx.get === 'function' ? ctx.get('webServer') : null)
  }

  ctx.tools.register({
    name: 'ouk_delta_status',
    description: 'Delta Chat transport status: account address, invite link, whether it is up, and how many messages it has polled.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['ok', 'text'], properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
    },
    async execute() {
      const lines = [
        `适配器：${adapter.running ? '运行中' : '已停止'}`,
        `账号：${adapter.addr || '未就绪'}`,
        `accountId：${adapter.accountId ?? '—'}`,
        `邀请链接：${adapter.invite || '（未生成）'}`,
        `数据：${adapter.dataDir}`,
      ]
      return { ok: true, text: lines.join('\n') }
    },
  })

  return adapter
}
