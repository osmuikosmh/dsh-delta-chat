import { OukCore } from './lib/core.js'
import { Engine } from './lib/engine.js'
import { Outbound } from './lib/outbound.js'
import { registerCoreApi } from './lib/api.js'
import { createBrain } from './lib/brain.js'

export const name = 'dsh-ouk-core'
export const inject = ['tools']

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'text'],
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
  },
}

const render = (_args, value) => [{ type: 'text', text: String(value?.text || (value?.ok ? '完成' : '失败')) }]

/**
 * Ouk core: owns people, memory, prompts and conversations. Chat transports
 * are separate plugins that call `ctx.get('oukCore')`.
 */
export function apply(ctx, rawConfig = {}) {
  const core = new OukCore(ctx, rawConfig)
  ctx.provide('oukCore', core)
  const engine = new Engine(core, {
    brain: createBrain(core, { ctx, config: rawConfig, logger: ctx.logger }),
    logger: ctx.logger,
    gapMs: Number(rawConfig.replyGapMs) || 1200,
  })
  ctx.effect(() => {
    core.start()
      .then(() => engine.start())
      .catch((error) => ctx.logger?.warn?.(`[ouk] start: ${error?.message || error}`))
    return () => {
      engine.stop()
      return core.stop().catch(() => {})
    }
  })

  // Settings page backing (`packages/core/lib/client.js`).
  const mountApi = (webServer) => {
    registerCoreApi({ ctx, core, webServer, logger: ctx.logger }).catch((error) => {
      ctx.logger?.warn?.(`[ouk] api: ${error?.message || error}`)
    })
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (webCtx) => mountApi(webCtx.webServer || webCtx.get('webServer')))
    } catch (error) {
      ctx.logger?.warn?.(`[ouk] api inject: ${error?.message || error}`)
    }
  } else {
    mountApi(typeof ctx.get === 'function' ? ctx.get('webServer') : null)
  }

  ctx.tools.register({
    name: 'ouk_status',
    description: 'Ouk core status: running or not, data directory, attached adapters, people and the owner binding.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute() {
      return { ok: true, text: core.statusText() }
    },
  })

  ctx.tools.register({
    name: 'ouk_migrate',
    description:
      'Copy the old single-transport data (~/.dsh/delta-chat) into the Ouk core home. Dry run by default: it only reports what would be copied. Set dryRun=false to copy; an existing target is skipped unless force=true.',
    parameters: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Only report the plan (default true)' },
        force: { type: 'boolean', description: 'Overwrite an existing target state' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute({ dryRun = true, force = false } = {}) {
      const report = await core.migrate({ dryRun: Boolean(dryRun), force: Boolean(force) })
      return { ok: true, text: JSON.stringify(report, null, 2) }
    },
  })

  return core
}
