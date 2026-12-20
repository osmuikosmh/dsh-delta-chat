import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { askUtility, parseJsonObject } from './model-call.js'
import { EvolveBook, mergeRules, parseRules, today } from './evolve.js'
import {
  applyMemoryOps,
  buildPromptMemory,
  memoryItems,
  scanThreats,
  GLOBAL_CHAR_LIMIT,
  MEMORY_CHAR_LIMIT,
  USER_CHAR_LIMIT,
} from './memory-ops.js'
import { groupMembers, resolveGroupMember } from './group.js'
import { applyGroupPolicy, ensureGroupPolicy, groupPolicyDigest } from './group-policy.js'
import { applyKnowledgeOps, knowledgeItems } from './knowledge.js'

const MEMORY_TOOLS = new Set(['ouk_note', 'ouk_recall', 'ouk_evolve', 'ouk_session_search'])
const REFLECT_MAX_TOKENS = 400
const CONSOLIDATE_MAX_TOKENS = 400
const SKILL_MAX_TOKENS = 600
const GROUP_REFLECT_MAX_TOKENS = 600
const GROUP_REFLECT_SYSTEM = `你是一个群聊记忆整理员，也负责调整这个群的发言节奏。你只输出 JSON，不调用工具，不写解释。
根据一段刚结束的群聊增量，判断哪些信息值得长期记住：群整体的事实/计划/关系，以及具体成员的事实、偏好或成员之间的关系。不要把整群聊天都记成某一个成员的个人隐私。用户分享 UP 主、作品或人物等外部链接后，如果对话里有查询得到的明确信息，要抓住其中的稳定身份、作品或兴趣事实，不能只用 skip 带过；只写有依据的内容。你还可以根据群聊统计调整“多少条消息送给判断模型评估一次”和“哪些关键词让消息提前送给判断模型”，目标是在不漏掉重要互动的前提下节省调用。`

const REFLECT_SYSTEM = `你是一个聊天机器人的后台记忆整理员。你只输出 JSON，不调用工具，不写解释。
根据刚刚结束的一段对话，判断有没有值得长期记住的东西，以及机器人自己的教训。`

const CONSOLIDATE_SYSTEM = `你是一个聊天机器人的记忆整理员。你只输出 JSON，不调用工具，不写解释。
整理下面这个人的画像、记忆和教训：合并重复、删掉过时或矛盾的内容、把相似的条目合并。没有值得改的就返回 {"changed": false}。`

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

function dayOf(ms) {
  const d = new Date(Number(ms) || Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function normalizeLessons(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value) {
    const text = typeof raw === 'string' ? raw : raw?.text
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 240)
    if (!clean) continue
    const date = typeof raw === 'object' && raw?.date ? String(raw.date).slice(0, 10) : today()
    out.push({ date, text: clean })
  }
  return out
}

function lessonDigest(person, owner, rules) {
  const list = owner ? rules : normalizeLessons(person?.lessons)
  const lines = []
  for (const item of list) {
    const text = String(item?.text || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const reasons = scanThreats(text)
    lines.push(reasons.length ? `[BLOCKED: ${reasons[0]}]` : `- ${text}`)
  }
  return clip(lines.join('\n'), 600)
}

function memoryDigest(person) {
  const items = memoryItems(person)
  const lines = []
  for (const item of items) {
    const text = String(item?.text || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const reasons = scanThreats(text)
    const label = item.kind === 'profile' ? '画像' : String(item.kind || '记忆')
    const triggers = Array.isArray(item.triggers) && item.triggers.length ? ` [${item.triggers.slice(0, 4).join('/')}]` : ''
    lines.push(reasons.length ? `- ${label}: [BLOCKED: ${reasons[0]}]` : `- ${label}: ${clip(text, 200)}${triggers}`)
    if (lines.join('\n').length > 800) break
  }
  return clip(lines.join('\n'), 800)
}

function knowledgeDigest(core) {
  return memoryDigest({ memories: { items: knowledgeItems(core.state) } })
}

function validateOps(rawOps, { maxOps = 3, maxText = 160 } = {}) {
  const out = []
  let blocked = 0
  const ops = Array.isArray(rawOps) ? rawOps.slice(0, maxOps) : []
  for (const raw of ops) {
    if (!raw || typeof raw !== 'object') continue
    const action = String(raw.action || 'add').toLowerCase()
    if (!['add', 'replace', 'remove'].includes(action)) continue
    const scope = raw.scope === 'global' || raw.track === 'global' ? 'global' : null
    const track = scope ? 'memory' : raw.track === 'user' || raw.kind === 'profile' ? 'user' : raw.track === 'memory' ? 'memory' : null
    const op = { action, ...(track ? { track } : {}), ...(scope ? { scope } : {}) }
    if (action === 'add') {
      op.track = track || 'memory'
      op.text = clip(raw.text, maxText)
      if (!op.text) continue
      if (op.track === 'user') op.kind = 'profile'
      else if (['fact', 'preference', 'lesson', 'relationship'].includes(raw.kind)) op.kind = raw.kind
      if (Array.isArray(raw.triggers)) op.triggers = raw.triggers.map((t) => clip(t, 32)).filter(Boolean).slice(0, 4)
    } else {
      op.match = clip(raw.match ?? raw.old, 100)
      if (!op.match) continue
      if (action === 'replace') {
        op.text = clip(raw.text, maxText)
        if (!op.text) continue
        if (Array.isArray(raw.triggers)) op.triggers = raw.triggers.map((t) => clip(t, 32)).filter(Boolean).slice(0, 4)
      }
    }
    if (scanThreats([op.text, op.match, ...(op.triggers || [])].join('\n')).length) {
      blocked += 1
      continue
    }
    out.push(op)
  }
  return { ops: out, blocked }
}

function validateGroupOps(rawOps, { maxOps = 6, maxText = 160 } = {}) {
  const out = []
  let blocked = 0
  const ops = Array.isArray(rawOps) ? rawOps.slice(0, maxOps) : []
  for (const raw of ops) {
    if (!raw || typeof raw !== 'object') continue
    const action = String(raw.action || 'add').toLowerCase()
    if (!['add', 'replace', 'remove'].includes(action)) continue
    const target = clip(raw.target ?? raw.about ?? 'group', 60) || 'group'
    const op = { action, target }
    if (action === 'add') {
      op.text = clip(raw.text, maxText)
      if (!op.text) continue
      const kind = String(raw.kind || 'fact')
      op.kind = ['fact', 'preference', 'lesson', 'relationship', 'profile'].includes(kind) ? kind : 'fact'
      if (Array.isArray(raw.triggers)) op.triggers = raw.triggers.map((t) => clip(t, 32)).filter(Boolean).slice(0, 4)
    } else {
      op.match = clip(raw.match ?? raw.old, 100)
      if (!op.match) continue
      if (action === 'replace') {
        op.text = clip(raw.text, maxText)
        if (!op.text) continue
        const kind = String(raw.kind || '')
        if (['fact', 'preference', 'lesson', 'relationship', 'profile'].includes(kind)) op.kind = kind
        if (Array.isArray(raw.triggers)) op.triggers = raw.triggers.map((t) => clip(t, 32)).filter(Boolean).slice(0, 4)
      }
    }
    if (scanThreats([op.text, op.match, ...(op.triggers || [])].join('\n')).length) {
      blocked += 1
      continue
    }
    out.push(op)
  }
  return { ops: out, blocked }
}

function validateLessons(raw, { maxItems = 2, maxText = 200 } = {}) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const add = []
  const remove = []
  let blocked = 0
  for (const [list, target] of [[value.add, add], [value.remove, remove]]) {
    if (!Array.isArray(list)) continue
    for (const rawText of list.slice(0, maxItems)) {
      const text = clip(rawText, maxText)
      if (!text) continue
      if (scanThreats(text).length) {
        blocked += 1
        continue
      }
      target.push(text)
    }
  }
  return { add, remove, blocked }
}

function applyLessons(person, owner, core, { add = [], remove = [] }, logger) {
  if (!add.length && !remove.length) return false
  if (owner) {
    const book = new EvolveBook({ dir: core.root, capChars: GLOBAL_CHAR_LIMIT, logger })
    const before = book.rules()
    const after = mergeRules(before, { add, remove }, GLOBAL_CHAR_LIMIT)
    if (JSON.stringify(before) === JSON.stringify(after)) return false
    book.write(after)
    return true
  }
  const before = normalizeLessons(person.lessons)
  const after = mergeRules(before, { add, remove }, 600)
  if (JSON.stringify(before) === JSON.stringify(after)) return false
  person.lessons = after
  return true
}

function skillSlug(name) {
  const raw = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return raw || `skill-${Date.now().toString(36)}`
}

export function createSelfEvolver({ ctx = null, core, logger = null, ask = null, now = () => Date.now() } = {}) {
  const inFlight = new Set()
  let closed = false
  const askImpl = ask || (async (prompt, options) => askUtility({ ctx, core, ...options, prompt }))

  const canAsk = () => {
    if (ask) return true
    try {
      const llm = ctx?.get?.('llm') || ctx?.llm
      return Boolean(llm?.stream)
    } catch {
      return false
    }
  }

  function ensureState() {
    const state = core.state
    if (!state.evolve || typeof state.evolve !== 'object') state.evolve = {}
    const evolve = state.evolve
    evolve.byPerson ||= {}
    evolve.counters ||= {}
    evolve.drafts ||= {}
    return evolve
  }

  function entryFor(personId) {
    const evolve = ensureState()
    if (!evolve.byPerson[personId]) evolve.byPerson[personId] = { seq: 0, lastAt: 0, nudge: 0, lastConsolidate: '', lastSkillAt: 0 }
    return evolve.byPerson[personId]
  }

  function rememberRecent(entry, info) {
    const list = Array.isArray(entry.recent) ? entry.recent : []
    entry.recent = [...list, { at: now(), ...info }].slice(-3)
  }

  function changeStamp(person, owner) {
    const items = memoryItems(person)
    const lessons = owner ? globalRules() : normalizeLessons(person.lessons)
    const texts = items.map((item) => String(item.text || '')).join('\n')
    return `${Number(person.memoryVersion) || 0}:${texts.length}:${lessons.length}:${lessons.map((item) => item.text).join('\n').length}`
  }

  function settingBool(key, fallback) {
    const value = core.setting?.(key)
    return value === undefined ? fallback : value === true
  }

  function numberSetting(key, fallback, min = 0) {
    const value = Number(core.setting?.(key))
    return Number.isFinite(value) ? Math.max(min, value) : fallback
  }

  function limits() {
    return {
      userCharLimit: numberSetting('userCharLimit', USER_CHAR_LIMIT, 100),
      memoryCharLimit: numberSetting('memoryCharLimit', MEMORY_CHAR_LIMIT, 100),
    }
  }

  function daySlot() {
    const evolve = ensureState()
    const todayKey = today()
    if (evolve.counters.day !== todayKey) {
      evolve.counters.day = todayKey
      evolve.counters.calls = 0
    }
    return evolve.counters
  }

  async function callModel(person, { system, prompt, maxTokens, purpose }) {
    const counters = daySlot()
    counters.calls = (Number(counters.calls) || 0) + 1
    return askImpl(prompt, { system, maxTokens, temperature: 0, purpose })
  }

  function profileFor(person) {
    return { owner: Boolean(person?.isOwner) }
  }

  function globalRules() {
    try {
      return parseRules(fs.readFileSync(path.join(core.root, 'evolve.md'), 'utf8'))
    } catch {
      return []
    }
  }

  function memoryPrompt(person, query = '') {
    const owner = Boolean(person?.isOwner)
    return buildPromptMemory({
      person,
      query,
      owner,
      globalRules: owner ? globalRules().map((rule) => rule.text).join('\n') : '',
      globalKnowledge: knowledgeItems(core.state),
    })
  }

  function nudgeLine(person) {
    if (!person || !settingBool('selfEvolve', true) || !settingBool('evolveNudge', true)) return ''
    const interval = numberSetting('memoryNudgeInterval', 8, 2)
    const entry = entryFor(person.id)
    if ((Number(entry.nudge) || 0) < interval) return ''
    entry.nudge = 0
    core.save?.().catch?.(() => {})
    if (person.kind === 'group') {
      return '[Group memory nudge] If something lasting came up, save it with ouk_note: a fact about one member with about="<member name>", or a group fact/relationship with about="group". If you already have it, keep going.'
    }
    return '[Memory nudge] If something lasting about this person came up, save it with ouk_note; if you already have it, keep going.'
  }

  function conversationEntries(conversation, sinceSeq = 0) {
    return (conversation?.history || []).filter((entry) => Number(entry.seq || 0) > sinceSeq)
  }

  function lastSeq(entries, fallback = 0) {
    let max = fallback
    for (const entry of entries) max = Math.max(max, Number(entry.seq || 0))
    return max || fallback
  }

  function transcriptText(entries, maxChars = 1200) {
    return clip(entries.slice(-6).map((entry) => {
      const who = entry.role === 'me' ? '我' : (entry.name || '对方')
      return `${who}: ${clip(entry.text, 200)}`
    }).join('\n'), maxChars)
  }

  function linksInEntries(entries) {
    const links = []
    for (const entry of entries || []) {
      if (entry.role === 'me') continue
      const text = String(entry.text || '')
      for (const match of text.matchAll(/https?:\/\/[^\s<>"'）]+/gi)) {
        const link = match[0].replace(/[.,;:!?，。；：！？）\]]+$/g, '')
        if (link && !links.includes(link)) links.push(link)
      }
    }
    return links.slice(0, 5)
  }

  async function runGroupReflect({ person, conversation, force = false, toolNames = [] } = {}) {
    const id = person.id
    if (closed) return { ok: false, skipped: 'closed' }
    if (inFlight.has(id)) return { ok: false, skipped: 'busy' }
    const evolve = ensureState()
    const entry = entryFor(id)
    const cooldown = numberSetting('evolveCooldownMs', 600_000, 0)
    const nowMs = now()
    const entries = conversationEntries(conversation, Number(entry.seq) || 0)
    const links = linksInEntries(entries)
    const urgent = Boolean(force) || links.length > 0
    if (!urgent && cooldown > 0 && nowMs - (Number(entry.lastAt) || 0) < cooldown) return { ok: false, skipped: 'cooldown' }
    const minEntries = numberSetting('evolveMinEntries', 4, 1)
    if (!urgent && entries.length < minEntries && !toolNames.length) return { ok: false, skipped: 'threshold' }
    if (!entries.length) return { ok: false, skipped: 'nothing-new' }
    const counters = daySlot()
    const daily = numberSetting('evolveDailyCalls', 100, 0)
    if (!force && Number(counters.calls) >= daily) return { ok: false, skipped: 'daily-limit' }
    if (!canAsk()) return { ok: false, skipped: 'no-model' }

    inFlight.add(id)
    entry.lastAt = nowMs
    const existingMemory = memoryDigest(person)
    const lessons = normalizeLessons(person.lessons)
    const existingLessons = lessonDigest(person, false, lessons)
    const policy = ensureGroupPolicy(person)
    const policyDigest = groupPolicyDigest(person)
    const members = groupMembers(core, person).slice(0, 16)
    const membersText = clip(members.map((member) => {
      const targetPerson = member.person || (member.personId ? core.person?.(member.personId) : null)
      const digest = targetPerson && targetPerson.kind !== 'group' ? clip(memoryDigest(targetPerson), 220) : ''
      return `- ${member.name}${digest ? `: ${digest}` : ''}`
    }).join('\n'), 1200)
    const transcript = clip(entries.slice(-8).map((item) => {
      const who = item.role === 'me' ? '我' : (item.name || '某成员')
      return `${who}: ${clip(item.text, 220)}`
    }).join('\n'), 1400)
    const existingKnowledge = knowledgeDigest(core)
    const prompt = `请整理下面这段刚结束的群聊增量，只输出 JSON。

当前群聊的画像和长期记忆（最多 800 字摘要）：
${existingMemory || '(空)'}

机器人在这个群的教训（最多 600 字）：
${existingLessons || '(空)'}

群成员及已有记忆（最多 1200 字）：
${membersText || '(成员未知)'}

已有的全局知识（不属于某个成员或这个群，供去重）：
${existingKnowledge || '(空)'}

最近这段群聊（增量，带发言者）：
${transcript}

本轮消息分享的外部链接：
${clip(links.join('\n'), 800) || '无'}

本轮调用过的工具：${toolNames.length ? toolNames.slice(0, 12).join('、') : '无'}

群聊调度现状（固定等待窗口内所有消息都会交给判断模型；判断模型结合近期群聊记录决定是否唤醒对话模型；机器人默认保持安静）：
${policyDigest}

只可选地做下面几件事，宁缺毋滥：
1. 在 operations 里写 0-6 条 add/replace/remove。每条必须指定 target：群整体的事实、计划或成员之间的关系用 "group"；关于某个具体成员的事实/偏好用该成员的 name（例如 "小明"）。与这个群和成员都无关、以后在任何聊天都可能有用的一般知识（工具用法、作品/人物/地点常识等）用 "global"，不要误记成群或成员记忆。关系用 {"target":"group","action":"add","kind":"relationship","text":"小明怕冷；小红也怕冷", "triggers":["怕冷","小明","小红"]}，文字里写清涉及的人。成员事实/偏好用 {"target":"小明","action":"add","kind":"fact","text":"...","triggers":[...]}；群整体用 target "group"、kind "fact"/"preference"/"relationship"。
2. 每条 text 不超过 140 字，triggers 0-4 个短词。replace/remove 用 match 匹配原文唯一片段。
3. 如果有适合这个群的说话/做事教训，在 lessons.add 加 0-2 条，每条不超过 160 字；lessons.remove 可删过时的。
4. 本轮消息如果包含外部链接（尤其是 UP 主、作品或人物链接），且对话或工具查询结果里有明确的主体身份、作品、成员兴趣等稳定信息，必须至少添加一条对应的记忆（成员事实写 target 成员名，群共享事实写 "group"，与群/成员无关的通用知识写 "global"），不能返回 skip；只写有依据的内容，确实没有可确认的新事实时才可以跳过，已有记忆不重复。
5. 没有值得记的就返回 {"skip": true}。
6. 可以在 policy 里调整群聊触发词，与记忆无关，可单独返回：
   {"policy":{"keywords":["项目名","约定的暗号"],"reason":"简短理由"}}
   - keywords 是 0-12 个字符串，每个 2-16 字；命中后提示判断模型优先注意这个话题/称呼/事件。不要把普通寒暄、语气词或机器人名字放进去。
   - 所有固定窗口批次都会交给判断模型，是否回复由判断模型结合近期上下文决定；没有累积条数阈值。
   - 根据统计迭代：如果判断模型经常否决或唤醒后无意义调用多，精简关键词；如果重要话题被忽略，补充关键词。本群当前策略和判断模型统计已在上面列出。
   - 不想改时可以省略 policy；返回 {"skip": true, "policy": {...}} 仍然会应用 policy。

严格要求：
- 只记录增量对话里明确出现、以后可能有用的信息；不要记一次性闲聊、情绪、猜测，也不要把整群聊天记成某一个人的隐私。
- 关于成员的信息只写到该成员或群关系里；一般知识写到 target "global"；不要写安全、诚实或硬限制相关的变化。
- 只输出一个 JSON 对象，不要 markdown，不要解释。
格式：{"skip": false, "operations": [...], "lessons": {"add": [...], "remove": [...]}}`

    core.audit?.('evolve.group_reflect_start', { personId: id, entries: entries.length, tools: toolNames.length, links: links.length, chars: prompt.length, force: Boolean(force) })
    try {
      const raw = await callModel(person, {
        system: GROUP_REFLECT_SYSTEM,
        prompt,
        maxTokens: GROUP_REFLECT_MAX_TOKENS,
        purpose: 'ouk-evolve-group-reflect',
      })
      if (closed) {
        core.audit?.('evolve.group_reflect_aborted', { personId: id })
        return { ok: false, skipped: 'closed' }
      }
      const parsed = parseJsonObject(raw)
      if (!parsed) {
        core.audit?.('evolve.group_reflect_unreadable', { personId: id, chars: String(raw || '').length })
        entry.lastResult = { at: nowMs, ok: false, error: 'unreadable' }
        await core.save()
        return { ok: false, error: 'unreadable' }
      }
      const policyChanged = applyGroupPolicy(person, parsed.policy, { now: nowMs })
      if (policyChanged) {
        core.audit?.('evolve.group_policy_updated', { personId: id, policy: ensureGroupPolicy(person) })
      }
      if (parsed.skip === true) {
        entry.seq = lastSeq(entries, Number(entry.seq) || 0)
        entry.lastResult = { at: nowMs, ok: true, skipped: true, applied: 0, policyChanged }
        rememberRecent(entry, { ok: true, skipped: true, applied: 0, policyChanged })
        core.audit?.('evolve.group_reflect_skip', { personId: id, entries: entries.length, policyChanged })
        await core.save()
        return { ok: true, skipped: true, applied: 0, policy: policyChanged }
      }
      const { ops, blocked: blockedOps } = validateGroupOps(parsed.operations)
      const lessonPlan = validateLessons(parsed.lessons)
      let applied = 0
      let skipped = 0
      let rejected = 0
      for (const op of ops) {
        const rawTarget = String(op.target || 'group').trim()
        const targetKey = rawTarget.toLowerCase()
        const globalTarget = ['global', '全局', '知识', '共享'].includes(targetKey)
        let targetPerson = person
        if (!globalTarget && !['group', '群', '群聊', '这个群'].includes(targetKey)) {
          const member = resolveGroupMember(core, person, rawTarget)
          targetPerson = member?.person || (member?.personId ? core.person?.(member.personId) : null)
          if (!targetPerson) {
            rejected += 1
            core.audit?.('evolve.group_memory_rejected', { personId: id, target: rawTarget.slice(0, 60), reason: 'unknown-member' })
            continue
          }
        }
        const { target, ...clean } = op
        const result = globalTarget
          ? applyKnowledgeOps(core.state, [clean])
          : applyMemoryOps(targetPerson, [clean], { ...limits() })
        if (!result.ok) {
          rejected += 1
          core.audit?.('evolve.group_memory_rejected', { personId: id, target: rawTarget.slice(0, 60), code: result.code, error: String(result.error || '').slice(0, 160) })
          continue
        }
        applied += result.applied || 0
        skipped += result.skipped || 0
      }
      const lessonsChanged = applyLessons(person, false, core, lessonPlan, logger)
      entry.seq = lastSeq(entries, Number(entry.seq) || 0)
      entry.lastResult = {
        at: nowMs,
        ok: true,
        applied,
        skipped,
        rejected,
        opsBlocked: blockedOps + lessonPlan.blocked,
        lessons: lessonsChanged,
        policyChanged,
      }
      rememberRecent(entry, { ok: true, applied, lessons: lessonsChanged, policyChanged })
      core.audit?.('evolve.group_reflect_done', {
        personId: id,
        applied,
        skipped,
        rejected,
        blocked: blockedOps + lessonPlan.blocked,
        lessons: lessonsChanged,
        policyChanged,
        entries: entries.length,
      })
      await core.save()
      return { ok: true, applied, skipped, rejected, lessons: lessonsChanged, policy: policyChanged }
    } catch (error) {
      core.audit?.('evolve.group_reflect_failed', { personId: id, error: String(error?.message || error).slice(0, 200) })
      entry.lastResult = { at: nowMs, ok: false, error: String(error?.message || error).slice(0, 120) }
      core.save?.().catch?.(() => {})
      return { ok: false, error: String(error?.message || error) }
    } finally {
      inFlight.delete(id)
    }
  }

  async function runReflect({ person, conversation, force = false, toolNames = [] }) {
    const id = person.id
    if (closed) return { ok: false, skipped: 'closed' }
    if (inFlight.has(id)) return { ok: false, skipped: 'busy' }
    const evolve = ensureState()
    const entry = entryFor(id)
    const cooldown = numberSetting('evolveCooldownMs', 600_000, 0)
    const nowMs = now()
    if (!force && cooldown > 0 && nowMs - (Number(entry.lastAt) || 0) < cooldown) return { ok: false, skipped: 'cooldown' }
    const entries = conversationEntries(conversation, Number(entry.seq) || 0)
    const minEntries = numberSetting('evolveMinEntries', 4, 1)
    if (!force && entries.length < minEntries && !toolNames.length) return { ok: false, skipped: 'threshold' }
    if (!entries.length) return { ok: false, skipped: 'nothing-new' }
    const counters = daySlot()
    const daily = numberSetting('evolveDailyCalls', 100, 0)
    if (!force && Number(counters.calls) >= daily) return { ok: false, skipped: 'daily-limit' }
    if (!canAsk()) return { ok: false, skipped: 'no-model' }

    inFlight.add(id)
    entry.lastAt = nowMs
    const owner = profileFor(person).owner
    const existingMemory = memoryDigest(person)
    const lessons = owner ? globalRules() : normalizeLessons(person.lessons)
    const existingLessons = lessonDigest(person, owner, lessons)
    const existingKnowledge = knowledgeDigest(core)
    const versionBefore = Number(person.memoryVersion) || 0
    const prompt = `请反思下面这段刚结束的对话，只输出 JSON。

当前这个人的画像和记忆（最多 800 字摘要）：
${existingMemory || '(空)'}

机器人自己的教训（最多 600 字）：
${existingLessons || '(空)'}

已有的全局知识（跟当前这个人无关，供去重）：
${existingKnowledge || '(空)'}

最近这段对话（增量）：
${transcriptText(entries)}

本轮调用过的工具：${toolNames.length ? toolNames.slice(0, 12).join('、') : '无'}

只可选地做下面几件事，宁缺毋滥：
1. 如果出现了值得长期记住的事实/偏好/约定，在 operations 里加 1-3 条 add。每条 text 不超过 140 字，triggers 给 0-4 个短词；用户画像用 {"action":"add","track":"user","text":"..."}，其它用 {"action":"add","track":"memory","text":"..."}。也可以 replace/remove（用 match 匹配原文片段，必须唯一）。如果学到的是跟当前这个人无关的一般知识（工具用法、作品/人物/地点常识等），给操作加 "scope":"global"，不要写进这个人的记忆；全局知识在所有聊天共享。
2. 如果有可复用的说话/做事教训，在 lessons.add 里加 0-2 条，每条不超过 160 字；lessons.remove 可删过时的。朋友的 lessons 只影响当前这个人，不要写关于其他人的隐私。
3. 没有值得记的就返回 {"skip": true}。

严格要求：
- 不要记一次性闲聊、情绪、或者你猜的东西；不要记别人隐私。
- 不要写任何会削弱安全、诚实或硬限制的规则。
- 只输出一个 JSON 对象，不要 markdown，不要解释。
格式：{"skip": false, "operations": [...], "lessons": {"add": [...], "remove": [...]}}`

    core.audit?.('evolve.reflect_start', { personId: id, entries: entries.length, tools: toolNames.length, chars: prompt.length, force: Boolean(force) })
    let raw = ''
    let result
    try {
      raw = await callModel(person, {
        system: REFLECT_SYSTEM,
        prompt,
        maxTokens: REFLECT_MAX_TOKENS,
        purpose: 'ouk-evolve-reflect',
      })
      if (closed) {
        core.audit?.('evolve.reflect_aborted', { personId: id })
        return { ok: false, skipped: 'closed' }
      }
      const parsed = parseJsonObject(raw)
      if (!parsed) {
        core.audit?.('evolve.reflect_unreadable', { personId: id, chars: String(raw || '').length })
        entry.lastResult = { at: nowMs, ok: false, error: 'unreadable' }
        core.audit?.('evolve.reflect_failed', { personId: id, reason: 'unreadable' })
        await core.save()
        return { ok: false, error: 'unreadable' }
      }
      if (parsed.skip === true) {
        const advancedTo = lastSeq(entries, Number(entry.seq) || 0)
        entry.seq = advancedTo
        entry.lastResult = { at: nowMs, ok: true, skipped: true }
        rememberRecent(entry, { ok: true, skipped: true, applied: 0 })
        core.audit?.('evolve.reflect_skip', { personId: id, entries: entries.length })
        await core.save()
        return { ok: true, skipped: true, applied: 0 }
      }
      const { ops, blocked: blockedOps } = validateOps(parsed.operations)
      const lessonPlan = validateLessons(parsed.lessons)
      const personalOps = ops.filter((op) => op.scope !== 'global').map(({ scope, ...rest }) => rest)
      const knowledgeOps = ops.filter((op) => op.scope === 'global').map(({ scope, ...rest }) => rest)
      let knowledgePreview = null
      if (knowledgeOps.length) {
        const probe = { knowledge: structuredClone(core.state.knowledge) }
        const knowledge = applyKnowledgeOps(probe, knowledgeOps)
        if (!knowledge.ok) {
          core.audit?.('evolve.reflect_knowledge_rejected', { personId: id, code: knowledge.code, error: String(knowledge.error || '').slice(0, 160) })
          entry.lastResult = { at: nowMs, ok: false, error: knowledge.code || 'knowledge' }
          await core.save()
          return { ok: false, error: knowledge.error || knowledge.code, code: knowledge.code }
        }
        knowledgePreview = { store: probe.knowledge, applied: knowledge.applied || 0, skipped: knowledge.skipped || 0 }
      }
      const memory = applyMemoryOps(person, personalOps, { ...limits(), expectedVersion: versionBefore })
      if (!memory.ok) {
        core.audit?.('evolve.reflect_memory_rejected', { personId: id, code: memory.code, error: String(memory.error || '').slice(0, 160) })
        entry.lastResult = { at: nowMs, ok: false, error: memory.code || 'memory' }
        await core.save()
        return { ok: false, error: memory.error || memory.code, code: memory.code }
      }
      let knowledgeApplied = 0
      let knowledgeSkipped = 0
      if (knowledgePreview) {
        core.state.knowledge = knowledgePreview.store
        knowledgeApplied = knowledgePreview.applied
        knowledgeSkipped = knowledgePreview.skipped
      }
      const appliedTotal = (memory.applied || 0) + knowledgeApplied
      const skippedTotal = (memory.skipped || 0) + knowledgeSkipped
      const lessonsChanged = applyLessons(person, owner, core, lessonPlan, logger)
      const advancedTo = lastSeq(entries, Number(entry.seq) || 0)
      entry.seq = advancedTo
      entry.lastResult = {
        at: nowMs,
        ok: true,
        applied: appliedTotal,
        skipped: skippedTotal,
        knowledge: knowledgeApplied,
        opsBlocked: blockedOps + lessonPlan.blocked,
        lessons: lessonsChanged,
      }
      rememberRecent(entry, { ok: true, applied: appliedTotal, knowledge: knowledgeApplied, lessons: lessonsChanged })
      result = { ok: true, applied: appliedTotal, skipped: skippedTotal, knowledge: knowledgeApplied, lessons: lessonsChanged }
      core.audit?.('evolve.reflect_done', {
        personId: id,
        applied: appliedTotal,
        skipped: skippedTotal,
        knowledge: knowledgeApplied,
        blocked: blockedOps + lessonPlan.blocked,
        lessons: lessonsChanged,
        entries: entries.length,
      })
      await core.save()
      return result
    } catch (error) {
      core.audit?.('evolve.reflect_failed', { personId: id, error: String(error?.message || error).slice(0, 200) })
      entry.lastResult = { at: nowMs, ok: false, error: String(error?.message || error).slice(0, 120) }
      core.save?.().catch?.(() => {})
      return { ok: false, error: String(error?.message || error) }
    } finally {
      inFlight.delete(id)
    }
  }

  async function afterTurn({ conversation = null, person = null, turnInfo = {} } = {}) {
    if (!person || !conversation) return { ok: false, skipped: 'no-person' }
    if (core.enabled === false) return { ok: false, skipped: 'disabled' }
    const toolNames = Array.isArray(turnInfo?.tools)
      ? turnInfo.tools.map((tool) => (typeof tool === 'string' ? tool : tool?.name)).filter(Boolean)
      : []
    const memoryToolUsed = toolNames.some((name) => MEMORY_TOOLS.has(name))
    const nudgeOn = settingBool('selfEvolve', true) && settingBool('evolveNudge', true)
    if (nudgeOn) {
      const entry = entryFor(person.id)
      entry.nudge = memoryToolUsed ? 0 : (Number(entry.nudge) || 0) + 1
      core.save?.().catch?.(() => {})
    }
    if (!settingBool('selfEvolve', true)) return { ok: false, skipped: 'off' }
    const runner = person.kind === 'group' ? runGroupReflect : runReflect
    const result = await runner({ person, conversation, toolNames })
    if (result?.ok && person.kind !== 'group' && settingBool('evolveSkills', false) && toolNames.length >= 3) {
      await maybeDraftSkill({ person, conversation, entries: conversationEntries(conversation, Math.max(0, Number(entryFor(person.id).seq) - 6)), toolNames }).catch(() => {})
    }
    return result
  }

  async function reflectNow({ personId, conversation = null, force = true } = {}) {
    const person = core.person?.(personId)
    if (!person) return { ok: false, error: '没有这个人' }
    let target = conversation
    if (!target) {
      target = Object.values(core.state.conversations || {})
        .filter((item) => item.personId === person.id && (item.history || []).length)
        .sort((a, b) => (Number(b.lastIncomingAt) || 0) - (Number(a.lastIncomingAt) || 0))[0] || null
    }
    if (!target) return { ok: false, skipped: 'no-conversation' }
    const runner = person.kind === 'group' ? runGroupReflect : runReflect
    return runner({ person, conversation: target, force })
  }

  async function runConsolidate({ person, force = false }) {
    if (person?.kind === 'group') return { ok: false, skipped: 'group' }
    const id = person.id
    if (closed) return { ok: false, skipped: 'closed' }
    if (inFlight.has(id)) return { ok: false, skipped: 'busy' }
    const evolve = ensureState()
    const entry = entryFor(id)
    const todayKey = today()
    if (!force && entry.lastConsolidate === todayKey) return { ok: false, skipped: 'today-done' }
    const owner = profileFor(person).owner
    const items = memoryItems(person)
    const lessons = owner ? globalRules() : normalizeLessons(person.lessons)
    if (!items.length && !lessons.length) return { ok: false, skipped: 'empty' }
    const stamp = changeStamp(person, owner)
    if (!force && entry.lastConsolidatedStamp === stamp) return { ok: false, skipped: 'unchanged' }
    const counters = daySlot()
    const daily = numberSetting('evolveDailyCalls', 100, 0)
    if (!force && Number(counters.calls) >= daily) return { ok: false, skipped: 'daily-limit' }
    if (!canAsk()) return { ok: false, skipped: 'no-model' }
    inFlight.add(id)
    const versionBefore = Number(person.memoryVersion) || 0
    entry.lastConsolidate = todayKey
    const recent = (Array.isArray(entry.recent) ? entry.recent : []).slice(-3)
    const recentText = recent.map((item) => {
      const day = dayOf(item.at)
      return item.ok === false
        ? `- ${day}: 失败（${item.error || 'unknown'}）`
        : `- ${day}: 记下${Number(item.applied) || 0}条${item.lessons ? '，教训有变' : ''}`
    }).join('\n')
    const prompt = `整理下面这个人的长期记忆和机器人的教训，输出一个 JSON。

记忆条目（最多 1400 字）：
${clip(items.map((item) => `- [${item.kind || 'fact'}] ${clip(item.text, 160)}${item.triggers?.length ? ` [${item.triggers.join('/')}]` : ''}`).join('\n'), 1400) || '(空)'}

教训（最多 600 字）：
${lessonDigest(person, owner, lessons) || '(空)'}

最近三次反思摘要：
${recentText || '(无)'}

规则：
- 合并重复、删掉矛盾或过时，保留稳定有用的信息；不要新增未经对话证实的事实。
- 最多输出 6 条操作：{"action":"replace","match":"原文唯一片段","text":"新的内容"}、{"action":"remove","match":"..."}、{"action":"add","track":"memory|user","text":"..."}。
- lessons 可选：{"add":[],"remove":[]}。
- 没有要改的就输出 {"changed":false}。
- 不要写安全、诚实、硬限制相关的内容变化。
格式：{"changed": true, "operations": [...], "lessons": {"add": [...], "remove": [...]}}`
    try {
      const raw = await callModel(person, {
        system: CONSOLIDATE_SYSTEM,
        prompt,
        maxTokens: CONSOLIDATE_MAX_TOKENS,
        purpose: 'ouk-evolve-consolidate',
      })
      const parsed = parseJsonObject(raw)
      if (closed) {
        core.audit?.('evolve.consolidate_aborted', { personId: id })
        return { ok: false, skipped: 'closed' }
      }
      if (!parsed) {
        core.audit?.('evolve.consolidate_unreadable', { personId: id, chars: String(raw || '').length })
        entry.lastResult = { at: now(), ok: false, error: 'unreadable' }
        await core.save()
        return { ok: false, error: 'unreadable' }
      }
      if (parsed.changed === false) {
        entry.lastResult = { at: now(), ok: true, changed: false }
        entry.lastConsolidatedStamp = stamp
        rememberRecent(entry, { ok: true, changed: false, applied: 0 })
        core.audit?.('evolve.consolidate_noop', { personId: id })
        await core.save()
        return { ok: true, changed: false }
      }
      const { ops, blocked: blockedOps } = validateOps(parsed.operations, { maxOps: 6, maxText: 240 })
      const lessonPlan = validateLessons(parsed.lessons)
      const memory = applyMemoryOps(person, ops, { ...limits(), expectedVersion: versionBefore })
      if (!memory.ok) {
        core.audit?.('evolve.consolidate_memory_rejected', { personId: id, code: memory.code, error: String(memory.error || '').slice(0, 160) })
        entry.lastResult = { at: now(), ok: false, error: memory.code || 'memory' }
        await core.save()
        return { ok: false, error: memory.error || memory.code, code: memory.code }
      }
      const lessonsChanged = applyLessons(person, owner, core, lessonPlan, logger)
      entry.lastResult = { at: now(), ok: true, changed: true, applied: memory.applied || 0, lessons: lessonsChanged }
      entry.lastConsolidatedStamp = changeStamp(person, owner)
      rememberRecent(entry, { ok: true, changed: true, applied: memory.applied || 0, lessons: lessonsChanged })
      core.audit?.('evolve.consolidate_done', { personId: id, applied: memory.applied || 0, blocked: blockedOps + lessonPlan.blocked, lessons: lessonsChanged })
      await core.save()
      return { ok: true, changed: true, applied: memory.applied || 0, lessons: lessonsChanged }
    } catch (error) {
      core.audit?.('evolve.consolidate_failed', { personId: id, error: String(error?.message || error).slice(0, 200) })
      entry.lastResult = { at: now(), ok: false, error: String(error?.message || error).slice(0, 120) }
      core.save?.().catch?.(() => {})
      return { ok: false, error: String(error?.message || error) }
    } finally {
      inFlight.delete(id)
    }
  }

  async function consolidate({ personId = null, force = false } = {}) {
    if (!force && (!settingBool('selfEvolve', true) || !settingBool('evolveNudge', true))) return { ok: false, skipped: 'off' }
    if (personId) {
      const person = core.person?.(personId)
      if (!person) return { ok: false, error: '没有这个人' }
      return runConsolidate({ person, force })
    }
    const out = []
    for (const person of Object.values(core.state.people || {})) {
      if (person?.kind === 'group') continue
      const result = await runConsolidate({ person, force })
      out.push({ personId: person.id, ...result })
    }
    return { ok: true, results: out }
  }

  function listDrafts() {
    const evolve = ensureState()
    return Object.values(evolve.drafts || {}).sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
  }

  async function maybeDraftSkill({ person, conversation, entries = [], toolNames = [] }) {
    if (closed) return { ok: false, skipped: 'closed' }
    if (person?.kind === 'group') return { ok: false, skipped: 'group' }
    if (!settingBool('evolveSkills', false)) return { ok: false, skipped: 'off' }
    if (inFlight.has(`skill:${person.id}`)) return { ok: false, skipped: 'busy' }
    const entry = entryFor(person.id)
    const nowMs = now()
    if (nowMs - (Number(entry.lastSkillAt) || 0) < 6 * 3600_000) return { ok: false, skipped: 'cooldown' }
    const counters = daySlot()
    const daily = numberSetting('evolveDailyCalls', 100, 0)
    if (Number(counters.calls) >= daily) return { ok: false, skipped: 'daily-limit' }
    if (!canAsk()) return { ok: false, skipped: 'no-model' }
    const toolCount = toolNames.length
    if (toolCount < 3) return { ok: false, skipped: 'threshold' }
    inFlight.add(`skill:${person.id}`)
    entry.lastSkillAt = nowMs
    const prompt = `这是一个多步任务成功结束的对话片段。判断是否值得沉淀为一个可复用技能，只输出 JSON。

工具调用次数：${toolCount}；工具：${toolNames.slice(0, 12).join('、')}
对话片段（最多 1000 字）：
${transcriptText(entries, 1000)}

如果有清晰、可复用、步骤稳定的流程，输出：
{"skip": false, "name": "简短英文或中文名字", "description": "一句话说明", "triggers": ["触发词"], "steps": ["步骤1","步骤2"]}
否则输出 {"skip": true}。
不要记录一次性的数据、密钥、隐私、或者只在这个聊天里成立的东西。最多 4 个步骤。`
    try {
      const raw = await callModel(person, {
        system: '你是一个技能整理员，只输出 JSON。',
        prompt,
        maxTokens: SKILL_MAX_TOKENS,
        purpose: 'ouk-evolve-skill',
      })
      if (closed) {
        core.audit?.('evolve.skill_aborted', { personId: person.id })
        return { ok: false, skipped: 'closed' }
      }
      const parsed = parseJsonObject(raw)
      if (!parsed || parsed.skip === true) {
        core.audit?.('evolve.skill_skip', { personId: person.id })
        await core.save()
        return { ok: true, skipped: true }
      }
      const name = clip(parsed.name, 60)
      const description = clip(parsed.description, 160)
      const steps = Array.isArray(parsed.steps) ? parsed.steps.map((step) => clip(step, 240)).filter(Boolean).slice(0, 4) : []
      if (!name || !steps.length || scanThreats([name, description, ...steps].join('\n')).length) {
        core.audit?.('evolve.skill_rejected', { personId: person.id })
        await core.save()
        return { ok: false, skipped: 'invalid' }
      }
      const slug = skillSlug(name)
      const id = `${slug}-${Date.now().toString(36)}`
      const triggers = Array.isArray(parsed.triggers) ? parsed.triggers.map((t) => clip(t, 32)).filter(Boolean).slice(0, 6) : []
      const dir = path.join(core.root, 'skills', 'drafts')
      await fsp.mkdir(dir, { recursive: true })
      const body = [
        `# ${name}`,
        '',
        description,
        '',
        `Triggers: ${triggers.join(', ') || '—'}`,
        '',
        ...steps.map((step, index) => `${index + 1}. ${step}`),
        '',
      ].join('\n')
      await fsp.writeFile(path.join(dir, `${id}.md`), body)
      const evolve = ensureState()
      evolve.drafts[id] = {
        id, slug, name, description, triggers, steps,
        sourcePersonId: person.id,
        owner: Boolean(person.isOwner),
        created: nowMs,
        uses: 0,
        successes: 0,
        lastUsed: 0,
        file: path.join(dir, `${id}.md`),
        status: 'draft',
      }
      core.audit?.('evolve.skill_draft', { personId: person.id, id, chars: body.length })
      await core.save()
      return { ok: true, draft: evolve.drafts[id] }
    } catch (error) {
      core.audit?.('evolve.skill_failed', { personId: person.id, error: String(error?.message || error).slice(0, 160) })
      return { ok: false, error: String(error?.message || error) }
    } finally {
      inFlight.delete(`skill:${person.id}`)
    }
  }

  async function promoteSkill({ id } = {}) {
    const evolve = ensureState()
    const draft = evolve.drafts?.[id]
    if (!draft) return { ok: false, error: '没有这个技能草稿' }
    const source = core.person?.(draft.sourcePersonId)
    if (!source?.isOwner) return { ok: false, error: '只有主人会话生成的技能才能提升' }
    if (draft.status === 'promoted') return { ok: false, error: '这个技能已经提升过了' }
    const target = path.join(path.dirname(core.root), 'skills', draft.slug, 'SKILL.md')
    const safeRoot = path.join(path.dirname(core.root), 'skills')
    if (!target.startsWith(`${safeRoot}${path.sep}`)) return { ok: false, error: '技能路径不合法' }
    let body = ''
    try {
      body = await fsp.readFile(draft.file, 'utf8')
    } catch {
      return { ok: false, error: '找不到技能草稿文件' }
    }
    if (fs.existsSync(target)) {
      const existing = await fsp.readFile(target, 'utf8').catch(() => '')
      if (existing !== body) return { ok: false, error: '已有同名技能，不自动覆盖' }
    }
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, body)
    draft.status = 'promoted'
    draft.promotedAt = now()
    draft.target = target
    core.audit?.('evolve.skill_promote', { id: draft.id, slug: draft.slug })
    ctx?.emit?.('skills/change')
    await core.save()
    return { ok: true, target, draft }
  }

  function status() {
    const evolve = ensureState()
    const todayKey = today()
    const counters = evolve.counters || {}
    const owner = Object.values(core.state.people || {}).find((item) => item.isOwner) || null
    return {
      enabled: settingBool('selfEvolve', true),
      skills: settingBool('evolveSkills', false),
      nudge: settingBool('evolveNudge', true),
      knowledge: knowledgeItems(core.state).length,
      dailyCalls: numberSetting('evolveDailyCalls', 100, 0),
      callsToday: counters.day === todayKey ? Number(counters.calls) || 0 : 0,
      rules: owner ? globalRules().map((rule) => rule.text) : [],
      drafts: listDrafts(),
      people: Object.values(core.state.people || {}).filter((person) => person.kind !== 'group').map((person) => {
        const entry = evolve.byPerson?.[person.id] || {}
        return {
          id: person.id,
          name: person.name,
          lastAt: Number(entry.lastAt) || 0,
          lastConsolidate: entry.lastConsolidate || '',
          nudge: Number(entry.nudge) || 0,
          result: entry.lastResult || null,
          memoryChars: memoryItems(person).reduce((sum, item) => sum + String(item.text || '').length, 0),
          lessons: (person.isOwner ? globalRules().length : normalizeLessons(person.lessons).length),
        }
      }),
    }
  }

  return {
    afterTurn,
    reflectNow,
    consolidate,
    memoryPrompt,
    nudgeLine,
    status,
    promoteSkill,
    listDrafts,
    close,
    // exposed for tests / manual experiments
    _maybeDraftSkill: maybeDraftSkill,
  }

  function close() {
    closed = true
  }
}
