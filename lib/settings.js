import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

/**
 * Knobs that belong to the core, not to a transport. They live in
 * `settings.json` next to the state so a settings page can change them without
 * editing the profile's cordis patch (which is deployment, not taste).
 */
const CORE_SETTING_DEFS = [
  // Master switch: off means the core is completely silent (adapters stopped,
  // messages ignored, timers paused) while every piece of data stays put.
  { key: 'enabled', label: '总开关', kind: 'bool', fallback: true, hidden: true, hint: '关掉后内核完全静默：适配器停用、不再收消息、定时器暂停，数据不动。' },
  { key: 'displayName', label: '名字', kind: 'text', fallback: '大肥鱼' },
  { key: 'replyDebounceMs', label: '回复前等多久（毫秒）', kind: 'number', fallback: 1200, min: 0, max: 10_000 },
  { key: 'groupWaitSeconds', label: '收到消息后统一处理前等待（秒）', kind: 'number', fallback: 5, min: 0, max: 120, hint: '所有私聊和群聊收到消息后固定等这么久再统一处理；群聊在过滤通过后等待，等待期间的新消息会重新经过第一层过滤和判断模型（没有过滤模型时合并处理），不重置计时。群聊检测到刷屏时会一直等到安静这么久，再唤醒主模型，后续新消息会重新计时。' },
  { key: 'wakeEveryMinutes', label: '每个会话多久醒一次（分钟）', kind: 'number', fallback: 20, min: 1, max: 1440 },
  { key: 'wakeMinMinutes', label: '最快多久醒一次（分钟）', kind: 'number', fallback: 1, min: 1, max: 120 },
  { key: 'trashRetentionDays', label: '回收站保留天数（到期自动删除）', kind: 'number', fallback: 7, min: 1, max: 365, hint: '从内核设置页删除的用户、记忆、原文和日程会先放进回收站，超过这么多天后自动永久删除。' },
  { key: 'transcriptLimit', label: '最近保留多少条原文', kind: 'number', fallback: 16, min: 2, max: 200 },
  { key: 'memoryChars', label: '长期记忆上限（字）', kind: 'number', fallback: 3000, min: 200, max: 20_000 },
  // Off by default: memory is what the model chose to write with ouk_note, not
  // what a threshold decided to compress.
  { key: 'memoryAuto', label: '自动压缩旧对话进长期记忆', kind: 'bool', fallback: false },
  { key: 'selfEvolve', label: '自我进化（回合后小模型反思）', kind: 'bool', fallback: true, hint: '后台用判断模型提炼记忆和教训；不经过聊天代理，也不执行工具。' },
  { key: 'evolveSkills', label: '技能自我进化（实验）', kind: 'bool', fallback: false, hint: '多步任务成功后生成技能草稿，确认后才会提升为正式技能。' },
  { key: 'evolveNudge', label: '空闲整理与记忆提醒', kind: 'bool', fallback: true, hint: '每天最多整理一次记忆/教训；连续多轮没用记忆工具时在提示里轻提醒。' },
  { key: 'evolveDailyCalls', label: '自我进化每日模型调用上限', kind: 'number', fallback: 100, min: 0, max: 2000 },
  { key: 'evolveCooldownMs', label: '同一人反思冷却（毫秒）', kind: 'number', fallback: 600000, min: 0, max: 86_400_000 },
  { key: 'evolveMinEntries', label: '多少条新消息后反思', kind: 'number', fallback: 4, min: 1, max: 100 },
  { key: 'memoryNudgeInterval', label: '多少轮没用记忆工具后提醒', kind: 'number', fallback: 8, min: 2, max: 100 },
  { key: 'userCharLimit', label: '用户画像上限（字符）', kind: 'number', fallback: 1375, min: 100, max: 20_000 },
  { key: 'memoryCharLimit', label: '结构化记忆上限（字符）', kind: 'number', fallback: 2200, min: 100, max: 50_000 },
  // Friends never get the owner's full access unless this is raised explicitly;
  // Android has no sandbox, so workspace-write there is danger-full-access or
  // nothing.
  { key: 'ownerPermissions', label: '主人会话权限', kind: 'text', fallback: 'danger-full-access', hint: '主人私聊使用的 DSH 权限预设；列表跟随 DSH 当前提供的预设，包含实验性的自动审查（EXP）。' },
  { key: 'friendPermissions', label: '好友会话权限', kind: 'text', fallback: 'danger-full-access' },
  { key: 'agentMaxTokens', label: '子智能体输出上限（token）', kind: 'number', fallback: 8000, min: 0, max: 200_000 },
  { key: 'agentTimeoutSeconds', label: '子智能体超时（秒）', kind: 'number', fallback: 600, min: 30, max: 7200 },
  { key: 'sessionTurns', label: '同一会话最多多少轮后换新', kind: 'number', fallback: 20, min: 2, max: 200 },
  { key: 'continueRetries', label: '被截断时续答几次', kind: 'number', fallback: 2, min: 0, max: 5 },
  { key: 'continueText', label: '续答指令', kind: 'text', fallback: '接着上面没说完的继续说完，不要重复已经说过的。' },
  { key: 'quietStart', label: '免打扰开始（HH:MM，空=关）', kind: 'text', fallback: '' },
  { key: 'quietEnd', label: '免打扰结束（HH:MM，空=关）', kind: 'text', fallback: '' },
  { key: 'retryEveryMinutes', label: '适配器重试间隔（分钟）', kind: 'number', fallback: 30, min: 1, max: 1440 },
  { key: 'retryMax', label: '适配器最多重试几次', kind: 'number', fallback: 8, min: 0, max: 100 },
  // Model choices are edited through the model pickers, not as raw text: the
  // generic settings list hides them (`hidden`) and the client renders them
  // with a catalog-backed select instead.
  { key: 'chatProvider', label: '默认对话模型 · provider', kind: 'text', fallback: '', hidden: true },
  { key: 'chatModel', label: '默认对话模型 · model', kind: 'text', fallback: '', hidden: true },
  { key: 'chatEffort', label: '默认思考等级', kind: 'text', fallback: 'low', hidden: true },
  { key: 'agentPreset', label: 'Agent 预设（空=DSH 默认）', kind: 'text', fallback: '', hidden: true },
  { key: 'utilityPreset', label: '判断模型 · Agent 预设（空=不用预设）', kind: 'text', fallback: 'minimal', hidden: true },
  { key: 'prefilterPreset', label: '第一层过滤模型 · Agent 预设（空=不用预设）', kind: 'text', fallback: 'chat', hidden: true },
  { key: 'avatarHash', label: '上次同步的头像 SHA256', kind: 'text', fallback: '', hidden: true },
  { key: 'utilityProvider', label: '判断模型 · provider', kind: 'text', fallback: '', hidden: true },
  { key: 'utilityModel', label: '判断模型 · model', kind: 'text', fallback: '', hidden: true },
  { key: 'utilityEffort', label: '判断模型 · 思考等级', kind: 'text', fallback: 'low', hidden: true },
  { key: 'prefilterProvider', label: '第一层过滤模型 · provider', kind: 'text', fallback: '', hidden: true },
  { key: 'prefilterModel', label: '第一层过滤模型 · model', kind: 'text', fallback: '', hidden: true },
  { key: 'prefilterEffort', label: '第一层过滤模型 · 思考等级', kind: 'text', fallback: 'low', hidden: true },
]

export const CORE_SETTING_CATEGORIES = [
  { id: 'basic', label: '基础' },
  { id: 'memory', label: '记忆参数' },
  { id: 'evolve', label: '自我进化参数' },
  { id: 'agent', label: '子智能体' },
  { id: 'retry', label: '适配器重试' },
]

const SETTING_KEYS_BY_CATEGORY = {
  basic: ['enabled', 'displayName', 'replyDebounceMs', 'groupWaitSeconds', 'wakeEveryMinutes', 'wakeMinMinutes', 'trashRetentionDays', 'quietStart', 'quietEnd'],
  memory: ['transcriptLimit', 'memoryChars', 'memoryAuto', 'memoryNudgeInterval', 'userCharLimit', 'memoryCharLimit'],
  evolve: ['selfEvolve', 'evolveSkills', 'evolveNudge', 'evolveDailyCalls', 'evolveCooldownMs', 'evolveMinEntries'],
  agent: ['ownerPermissions', 'friendPermissions', 'agentMaxTokens', 'agentTimeoutSeconds', 'sessionTurns', 'continueRetries', 'continueText'],
  retry: ['retryEveryMinutes', 'retryMax'],
  model: ['chatProvider', 'chatModel', 'chatEffort', 'agentPreset', 'avatarHash', 'utilityProvider', 'utilityModel', 'utilityEffort', 'utilityPreset', 'prefilterProvider', 'prefilterModel', 'prefilterEffort', 'prefilterPreset'],
}

const CATEGORY_BY_KEY = new Map(
  Object.entries(SETTING_KEYS_BY_CATEGORY).flatMap(([category, keys]) => keys.map((key) => [key, category])),
)

export const CORE_SETTINGS = CORE_SETTING_DEFS.map((item) => ({
  ...item,
  category: CATEGORY_BY_KEY.get(item.key) || 'basic',
}))

const BY_KEY = new Map(CORE_SETTINGS.map((item) => [item.key, item]))

function coerce(spec, value) {
  if (spec.kind === 'bool') {
    if (typeof value === 'boolean') return value
    const text = String(value ?? '').trim().toLowerCase()
    return text === '1' || text === 'true' || text === 'yes' || text === 'on'
  }
  if (spec.kind === 'number') {
    const number = Number(value)
    if (!Number.isFinite(number)) return spec.fallback
    return Math.min(spec.max ?? number, Math.max(spec.min ?? number, Math.round(number)))
  }
  return String(value ?? spec.fallback)
}

/** File-backed settings with a schema, so the page never invents keys. */
export class SettingsFile {
  constructor(file, { logger } = {}) {
    this.file = file
    this.logger = logger
    this.values = {}
    this.load()
  }

  load() {
    try {
      this.values = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}
    } catch {
      this.values = {}
    }
    return this
  }

  get(key) {
    const spec = BY_KEY.get(key)
    if (!spec) return undefined
    return coerce(spec, this.values[key] ?? spec.fallback)
  }

  all() {
    const values = {}
    for (const spec of CORE_SETTINGS) values[spec.key] = this.get(spec.key)
    return values
  }

  async save(patch = {}) {
    for (const [key, value] of Object.entries(patch)) {
      const spec = BY_KEY.get(key)
      if (!spec) continue
      this.values[key] = coerce(spec, value)
    }
    await fsp.mkdir(path.dirname(this.file), { recursive: true })
    const temporary = `${this.file}.tmp`
    await fsp.writeFile(temporary, JSON.stringify(this.values, null, 2))
    await fsp.rename(temporary, this.file)
    return this.all()
  }
}
