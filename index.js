import { OukCore } from './lib/core.js'
import { Engine } from './lib/engine.js'
import { Outbound } from './lib/outbound.js'
import { registerCoreApi } from './lib/api.js'
import { createBrain } from './lib/brain.js'
import { createJudge, createOwnerJudge, installJudgeGate } from './lib/judge.js'
import { createInteractions, installInteractionBridges } from './lib/interactions.js'
import { tidyWorkspaces, liveSessions, renameSessionTitle, archiveUngrouped, ensureWorkspace, refreshWorkspaceTitle } from './lib/sessions.js'
import { AgentBridge, serviceOf } from './lib/agent-bridge.js'
import { MemoryKeeper } from './lib/memory.js'
import { fadeMood } from './lib/mood.js'
import { MEMORY_RULES } from './lib/persona.js'
import { registerCoreTools } from './lib/tools.js'
import { registerTool as registerAliased } from './lib/aliases.js'
import { ScheduleBook } from './lib/schedule.js'
import { FreeTimeClock } from './lib/free-time.js'
import { createSelfEvolver } from './lib/self-evolve.js'
import { createClearCache } from './lib/clear-cache.js'
import { judgeGroupCommand, judgeGroupWake } from './lib/group-judge.js'
import { judgeGroupScreen } from './lib/group-screen.js'

export const name = 'dsh-ouk-core'
export const inject = ['tools', 'agents', 'agentPresets']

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
  // Optional: capture the preset roster even when the host was started before
  // this dependency was declared, and before the settings page asks for it.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['agentPresets'], (presetCtx) => {
        const registry = presetCtx.agentPresets || presetCtx.get?.('agentPresets')
        if (registry) {
          core.agentPresetService = registry
          core.audit('core.agent_preset_ready', { service: true })
        }
      })
    } catch (error) {
      ctx.logger?.warn?.(`[ouk] agentPresets inject: ${error?.message || error}`)
    }
  }
  // Memory compression runs in its own tiny agent: the chat agent must never
  // spend its context rewriting its own memory.
  const agents = serviceOf(ctx, 'agents')
  const memoryAgent = agents
    ? new AgentBridge(ctx, { logger: ctx.logger, systemPrompt: MEMORY_RULES, sessionPrefix: 'ouk-memory', grouped: true, permissions: 'read-only', selection: () => core.utilityFor(core.defaultSelection()) })
    : null
  const memory = new MemoryKeeper({
    ask: memoryAgent ? (prompt) => memoryAgent.ask(prompt) : null,
    cap: core.setting('memoryChars'),
    keep: core.setting('transcriptLimit'),
    logger: ctx.logger,
  })
  const evolver = createSelfEvolver({ ctx, core, logger: ctx.logger })
  core.selfEvolver = evolver
  const engine = new Engine(core, {
    brain: createBrain(core, { ctx: agents ? ctx : null, config: rawConfig, logger: ctx.logger }),
    memory,
    evolver,
    judge: (options) => judgeGroupWake({ ctx, core, ...options }),
    screen: (options) => judgeGroupScreen({ ctx, core, ...options }),
    judgeCommand: (options) => judgeGroupCommand({ ctx, core, ...options }),
    mood: { fade: (mood, moodAt) => fadeMood(mood, moodAt).mood },
    logger: ctx.logger,
    gapMs: core.setting('replyDebounceMs'),
  })
  core.engine = engine
  core.interactions = createInteractions({ ctx, core, logger: ctx.logger })
  // Friends keep workspace access; the owner's calls get a safety review and a
  // chat confirmation when the judge is unsure. Both fail closed.
  core.judgeTool = createJudge({ ctx, core, logger: ctx.logger })
  core.judgeOwnerTool = createOwnerJudge({ ctx, core, logger: ctx.logger })
  core.sessionTitleHook = (sessionId, options) => renameSessionTitle(ctx, core, sessionId, options)
  core.workspaceHook = (sessionId, personId) => ensureWorkspace(ctx, core, { sessionId, personId })
  core.workspaceTitleHook = (personId) => refreshWorkspaceTitle(ctx, core, personId)
  installJudgeGate(ctx, core)
  installInteractionBridges(ctx, core, { logger: ctx.logger })
  const book = new ScheduleBook(core)
  core.schedules = book
  const freeTime = new FreeTimeClock(core, { logger: ctx.logger })
  const startLoops = () => {
    engine.start()
    book.start({ handler: (entry) => engine.wake(entry) })
    freeTime.start({
      handler: (conversation, idleMinutes) => engine.wake({ conversationKey: conversation.key, free: true, idleMinutes }),
      isBusy: (key) => engine.isBusy(key),
    })
  }
  const stopLoops = () => {
    freeTime.stop()
    book.stop()
    engine.stop()
  }
  // One live session per person: starting or stopping the core tidies whatever
  // past attempts are still lying around in their workspaces.
  const tidy = (options) => tidyWorkspaces(ctx, core, { keepByPerson: liveSessions(core), ...options })
    .catch((error) => ctx.logger?.warn?.(`[ouk] tidy: ${error?.message || error}`))
  // The settings page button and the automatic pass share one implementation.
  core.tidySessions = (options = {}) => tidyWorkspaces(ctx, core, { keepByPerson: liveSessions(core), ...options })
  core.archiveUngrouped = (options = {}) => archiveUngrouped(ctx, core, { keep: Object.values(liveSessions(core)), ...options })
  core.clearCache = createClearCache({ ctx, core, logger: ctx.logger })
  // The settings page can switch the core off and on at runtime.
  core.onChange((change) => {
    if (change.reason !== 'enabled') return
    if (change.enabled) { startLoops(); tidy({ stopActivity: true }) } else { stopLoops(); tidy({ stopActivity: true }) }
  })
  if (core.enabled) startLoops()
  // Waits for the state instead of hanging off `core.start()`'s promise: in the
  // host that continuation did not always run, and a timer is easy to reason
  // about. Runs once.
  let tidyWanted = true
  const tidyWhenLoaded = setInterval(() => {
    if (!tidyWanted || !core.loaded) return
    tidyWanted = false
    clearInterval(tidyWhenLoaded)
    tidy({ stopActivity: true })
    core.translator?.kick?.()
  }, 1500)
  tidyWhenLoaded.unref?.()
  const evolveTimer = setInterval(() => {
    if (!core.loaded || !core.enabled) return
    if (core.setting('selfEvolve') !== true || core.setting('evolveNudge') !== true) return
    evolver.consolidate({}).catch((error) => {
      ctx.logger?.warn?.(`[ouk] evolve idle: ${error?.message || error}`)
    })
  }, 15 * 60_000)
  evolveTimer.unref?.()
  ctx.effect(() => {
    core.start()
      .catch((error) => ctx.logger?.warn?.(`[ouk] start: ${error?.message || error}`))
    return () => {
      clearInterval(evolveTimer)
      core.interactions?.dispose?.('Ouk 已停止')
      evolver.close?.()
      stopLoops()
      tidy({ stopActivity: true })
      return core.stop().catch(() => {})
    }
  })

  // Settings page backing (`lib/client.js`).
  const mountApi = (webServer, scope = ctx) => {
    try {
      const dispose = registerCoreApi({ ctx, core, webServer, logger: ctx.logger })
      if (typeof dispose === 'function') {
        scope.effect(() => dispose)
        core.audit('api.ready', { path: '/dsh-ouk/api' })
      }
    } catch (error) {
      core.audit('api.register_failed', { error: String(error?.message || error) })
      ctx.logger?.warn?.(`[ouk] api: ${error?.message || error}`)
    }
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (webCtx) => mountApi(webCtx.webServer || webCtx.get('webServer'), webCtx))
    } catch (error) {
      ctx.logger?.warn?.(`[ouk] api inject: ${error?.message || error}`)
    }
  } else {
    mountApi(typeof ctx.get === 'function' ? ctx.get('webServer') : null)
  }

  ctx.effect(() => registerCoreTools(ctx, core, { book, config: rawConfig }))

  registerAliased(ctx, {
    name: 'ouk_status',
    description: 'Ouk core status: running or not, data directory, attached adapters, people and the owner binding.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute() {
      return { ok: true, text: core.statusText() }
    },
  })

  registerAliased(ctx, {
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
