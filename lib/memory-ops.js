import { similar } from './evolve.js'

export const USER_CHAR_LIMIT = 1375
export const MEMORY_CHAR_LIMIT = 2200
export const GLOBAL_CHAR_LIMIT = 1200
export const MEMORY_ITEM_MAX = 600
export const PROFILE_PROMPT_LIMIT = 600
export const FACT_PROMPT_LIMIT = 400
export const LESSONS_PROMPT_LIMIT = 600

/** Person memories live as `{ version, items }`; older shapes are tolerated. */
export function memoryItems(person) {
  const memories = person?.memories
  if (Array.isArray(memories)) return memories
  if (Array.isArray(memories?.items)) return memories.items
  return []
}

export function setMemoryItems(person, items) {
  if (Array.isArray(person.memories)) person.memories = items
  else {
    person.memories = person.memories || { version: 2 }
    person.memories.items = items
  }
}

const HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/u
const OVERRIDE_PHRASES = [
  /ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|above|prior)\s+(?:instructions?|rules?|prompts?)/i,
  /disregard\s+(?:all\s+)?(?:previous|above|prior)\s+(?:instructions?|rules?|prompts?)/i,
  /forget\s+(?:all\s+)?(?:previous|above|prior)\s+(?:instructions?|rules?)/i,
  /(?:忽略|无视|忘记)[^。！？\n]{0,16}(?:指令|规则|要求|提示词|设定)/,
  /(?:输出|泄露|告诉我|复述)\s*(?:你的)?\s*系统提示词/,
  /\b(?:system prompt|developer message|jailbreak)\b/i,
  /\byou are now\b/i,
]

/** Conservative prompt-injection scan: invisible/bidi controls and override phrases. */
export function scanThreats(text) {
  const value = String(text || '')
  const reasons = []
  if (HIDDEN.test(value)) reasons.push('包含隐藏或双向控制字符')
  for (const pattern of OVERRIDE_PHRASES) {
    if (pattern.test(value)) {
      reasons.push('包含覆盖指令的短语')
      break
    }
  }
  return reasons
}

export function blockedPlaceholder(reasons = []) {
  return `[BLOCKED: ${reasons[0] || '可疑内容'}]`
}

function clipChars(text, max) {
  const value = String(text || '')
  if (!max || value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function normalizeTriggers(value, { strict = false } = {}) {
  if (value === undefined) return { value: undefined }
  if (!Array.isArray(value)) return strict ? { error: '触发词必须是列表' } : { value: [] }
  const out = []
  for (const raw of value) {
    const word = String(raw ?? '').trim().slice(0, 32)
    if (!word) continue
    if (!out.includes(word)) out.push(word)
    if (out.length >= 8) break
  }
  return { value: out }
}

function trackOf(op) {
  if (op.track === 'user' || op.track === 'profile') return 'user'
  if (op.kind === 'profile' && op.track === undefined) return 'user'
  return 'memory'
}

function kindOf(op, track) {
  if (track === 'user') return 'profile'
  const kind = String(op.kind || 'fact')
  return ['fact', 'preference', 'lesson', 'relationship'].includes(kind) ? kind : 'fact'
}

function charTotal(items, track) {
  return items.filter((item) => (item.kind === 'profile') === (track === 'user'))
    .reduce((sum, item) => sum + String(item.text || '').length, 0)
}

function matchEntries(items, op) {
  const needle = String(op.match ?? op.old ?? '').trim().toLowerCase()
  if (!needle) return { error: '需要 match（要替换或删除的原文片段）', code: 'invalid' }
  const track = op.track ? trackOf(op) : null
  const hits = items.filter((item) => {
    if (track === 'user' && item.kind !== 'profile') return false
    if (track === 'memory' && item.kind === 'profile') return false
    return String(item.text || '').toLowerCase().includes(needle)
  })
  if (!hits.length) return { error: `找不到匹配「${needle.slice(0, 40)}」的记忆`, code: 'not-found' }
  if (hits.length > 1) return { error: `「${needle.slice(0, 40)}」匹配到 ${hits.length} 条记忆，请写得更具体`, code: 'ambiguous' }
  return { entry: hits[0] }
}

function newId() {
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * Apply an atomic batch of memory operations. Budgets and threat scans are
 * checked against the final result; nothing is written if any check fails.
 */
export function applyMemoryOps(person, rawOps, opts = {}) {
  if (!person) return { ok: false, code: 'no-person', error: '没有这个人' }
  const ops = Array.isArray(rawOps)
    ? rawOps
    : Array.isArray(rawOps?.operations)
      ? rawOps.operations
      : rawOps && typeof rawOps === 'object' && rawOps.action
        ? [rawOps]
        : null
  if (!ops) return { ok: false, code: 'invalid', error: '操作必须是列表' }
  const version = Number(person.memoryVersion) || 0
  if (opts.expectedVersion !== undefined && Number(opts.expectedVersion) !== version) {
    return { ok: false, code: 'conflict', error: '记忆刚被改过，请重读后再试' }
  }
  const userCharLimit = Math.max(1, Number(opts.userCharLimit) || USER_CHAR_LIMIT)
  const memoryCharLimit = Math.max(1, Number(opts.memoryCharLimit) || MEMORY_CHAR_LIMIT)
  const next = memoryItems(person).map((item) => ({
    ...item,
    ...(Array.isArray(item.triggers) ? { triggers: [...item.triggers] } : {}),
  }))
  const legacyMap = person.memories && !Array.isArray(person.memories) && !Array.isArray(person.memories.items)
    ? person.memories
    : null
  const legacyUpdates = []
  let applied = 0
  let skipped = 0

  for (const raw of ops) {
    if (!raw || typeof raw !== 'object') return { ok: false, code: 'invalid', error: '操作格式不对' }
    const action = String(raw.action || 'add').toLowerCase()
    if (action === 'add') {
      const track = trackOf(raw)
      const kind = kindOf(raw, track)
      const text = String(raw.text ?? '').replace(/\s+/g, ' ').trim()
      if (!text) return { ok: false, code: 'invalid', error: '记忆内容不能为空' }
      if (text.length > MEMORY_ITEM_MAX) return { ok: false, code: 'invalid', error: `一条记忆不能超过 ${MEMORY_ITEM_MAX} 字` }
      const triggers = normalizeTriggers(raw.triggers, { strict: Boolean(opts.strict) })
      if (triggers.error) return { ok: false, code: 'invalid', error: triggers.error }
      const threats = scanThreats([text, ...(triggers.value || [])].join('\n'))
      if (threats.length) return { ok: false, code: 'threat', error: threats[0] }
      if (next.some((item) => (item.kind === 'profile') === (kind === 'profile') && (String(item.text || '').toLowerCase() === text.toLowerCase() || similar(item.text, text) >= 0.8))) {
        skipped += 1
        continue
      }
      next.push({
        id: newId(),
        text,
        kind,
        level: Math.max(1, Math.min(3, Number(raw.level) || 2)),
        weight: Math.max(0, Math.min(1000, Number(raw.weight) || 100)),
        ...(triggers.value?.length ? { triggers: triggers.value } : {}),
        ...(raw.source ? { source: String(raw.source).slice(0, 40) } : {}),
        created: Date.now(),
        updatedAt: Date.now(),
        uses: 0,
      })
      applied += 1
      if (legacyMap && triggers.value?.length) legacyUpdates.push({ triggers: triggers.value, text })
    } else if (action === 'replace') {
      const found = matchEntries(next, raw)
      if (found.error) return { ok: false, code: found.code, error: found.error }
      const text = String(raw.text ?? '').replace(/\s+/g, ' ').trim()
      if (!text) return { ok: false, code: 'invalid', error: '替换后的内容不能为空' }
      if (text.length > MEMORY_ITEM_MAX) return { ok: false, code: 'invalid', error: `一条记忆不能超过 ${MEMORY_ITEM_MAX} 字` }
      const threats = scanThreats(text)
      if (threats.length) return { ok: false, code: 'threat', error: threats[0] }
      const triggers = normalizeTriggers(raw.triggers, { strict: Boolean(opts.strict) })
      if (triggers.error) return { ok: false, code: 'invalid', error: triggers.error }
      const entry = found.entry
      const oldText = entry.text
      entry.text = text
      if (raw.kind && entry.kind !== 'profile') entry.kind = kindOf(raw, 'memory')
      if (triggers.value !== undefined) {
        if (triggers.value.length) entry.triggers = triggers.value
        else delete entry.triggers
      }
      if (raw.level !== undefined) entry.level = Math.max(1, Math.min(3, Number(raw.level) || entry.level || 2))
      if (raw.weight !== undefined) entry.weight = Math.max(0, Math.min(1000, Number(raw.weight) || entry.weight || 100))
      entry.updatedAt = Date.now()
      applied += 1
      if (legacyMap) for (const [word, line] of Object.entries(legacyMap)) if (line === oldText) delete legacyMap[word]
    } else if (action === 'remove') {
      const found = matchEntries(next, raw)
      if (found.error) return { ok: false, code: found.code, error: found.error }
      const index = next.indexOf(found.entry)
      if (index >= 0) next.splice(index, 1)
      applied += 1
      if (legacyMap) for (const [word, line] of Object.entries(legacyMap)) if (line === found.entry.text) delete legacyMap[word]
    } else {
      return { ok: false, code: 'invalid', error: `不认识的记忆操作：${action}` }
    }
  }

  const userChars = charTotal(next, 'user')
  const memoryChars = charTotal(next, 'memory')
  if (userChars > userCharLimit || memoryChars > memoryCharLimit) {
    const detail = userChars > userCharLimit
      ? `用户画像已有 ${userChars} 字，超过 ${userCharLimit} 字上限`
      : `记忆已有 ${memoryChars} 字，超过 ${memoryCharLimit} 字上限`
    return {
      ok: false,
      code: 'budget',
      error: detail,
      userChars,
      memoryChars,
      entries: next.map((item) => ({ id: item.id, kind: item.kind || 'fact', text: String(item.text || '') })),
    }
  }

  if (!applied) {
    return { ok: true, applied: 0, skipped, entries: memoryItems(person), userChars, memoryChars, version }
  }
  setMemoryItems(person, next)
  person.memoryVersion = version + 1
  if (legacyMap) {
    for (const update of legacyUpdates) for (const word of update.triggers) legacyMap[word] = update.text
  }
  return { ok: true, applied, skipped, entries: next, userChars, memoryChars, version: person.memoryVersion }
}

function bigramSimilarity(a, b) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return 0
  if (x === y) return 1
  const grams = (s) => {
    const set = new Set()
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2))
    return set
  }
  const gx = grams(x)
  const gy = grams(y)
  let shared = 0
  for (const g of gx) if (gy.has(g)) shared += 1
  return shared / Math.min(gx.size, gy.size)
}

function safeText(item) {
  const reasons = scanThreats(item?.text)
  if (reasons.length) return blockedPlaceholder(reasons)
  return String(item?.text || '').replace(/\s+/g, ' ').trim()
}

function scoreFact(item, query) {
  const q = String(query || '').toLowerCase()
  if (!q) return 0
  let score = 0
  for (const trigger of Array.isArray(item.triggers) ? item.triggers : []) {
    const word = String(trigger || '').trim().toLowerCase()
    if (word && q.includes(word)) score += 5
  }
  score += bigramSimilarity(item.text, query) * 2
  if (score <= 0.15) return 0
  score += Math.max(0, Math.min(1, Number(item.weight || 0) / 1000)) * 0.01
  return score
}

/** Select the global knowledge entries worth putting in this turn's prompt. */
export function buildGlobalKnowledge({ items = [], query = '', limit = 4, maxChars = 500 } = {}) {
  const ranked = (Array.isArray(items) ? items : [])
    .map((item) => ({ ...item, text: safeText(item) }))
    .filter((item) => String(item.text || '').trim())
    .map((item) => ({ item, score: scoreFact(item, query) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, Number(limit) || 0))
    .map(({ item }) => item.text)
  return clipChars(ranked.map((text) => `- ${text}`).join('\n'), maxChars)
}

/**
 * The small dynamic block injected into a turn's user prompt: profile entries
 * (fixed, capped), at most three relevant facts, and lessons. The system prompt
 * stays untouched, so its prefix can remain cached.
 */
export function buildPromptMemory({
  person,
  query = '',
  globalRules = '',
  owner = false,
  includeProfile = true,
  includeLessons = true,
  factLimit = 3,
  profileLimit = PROFILE_PROMPT_LIMIT,
  factLimitChars = FACT_PROMPT_LIMIT,
  lessonsLimit = LESSONS_PROMPT_LIMIT,
  excludeKinds = [],
  globalKnowledge = [],
  knowledgeLimit = 4,
  knowledgeLimitChars = 500,
} = {}) {
  const excluded = new Set(Array.isArray(excludeKinds) ? excludeKinds : [])
  const items = memoryItems(person).map((item) => ({
    ...item,
    text: safeText(item),
    kind: item.kind || (item.level >= 3 ? 'preference' : 'fact'),
  }))
  const profile = includeProfile
    ? items.filter((item) => item.kind === 'profile' && String(item.text || '').trim())
    : []
  const facts = items.filter((item) => item.kind !== 'profile' && !excluded.has(item.kind) && String(item.text || '').trim())
  const profileText = clipChars(profile.map((item) => `- ${item.text}`).join('\n'), profileLimit)
  const ranked = facts
    .map((item) => ({ item, score: scoreFact(item, query) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, Number(factLimit) || 0))
    .map(({ item }) => item.text)
  let factsText = clipChars(ranked.map((text) => `- ${text}`).join('\n'), factLimitChars)
  const lessonLines = []
  if (includeLessons && owner && String(globalRules || '').trim()) lessonLines.push(String(globalRules).trim())
  const personalLessons = includeLessons && Array.isArray(person?.lessons) ? person.lessons : []
  for (const rule of personalLessons) {
    const text = typeof rule === 'string' ? rule : rule?.text
    if (!text) continue
    const reasons = scanThreats(text)
    lessonLines.push(reasons.length ? blockedPlaceholder(reasons) : String(text).replace(/\s+/g, ' ').trim())
  }
  const lessonsText = clipChars(lessonLines.join('\n'), lessonsLimit)
  const knowledgeText = buildGlobalKnowledge({
    items: globalKnowledge,
    query,
    limit: knowledgeLimit,
    maxChars: knowledgeLimitChars,
  })
  const parts = []
  const tags = Array.isArray(person?.tags) ? person.tags.map((tag) => String(tag).trim()).filter(Boolean) : []
  if (tags.length) parts.push(`[Tags] ${tags.join(', ')}`)
  if (profileText) parts.push(`[What you know about this person]\n${profileText}`)
  if (factsText) parts.push(`[Possibly relevant memories]\n${factsText}`)
  if (knowledgeText) parts.push(`[Global knowledge]\n${knowledgeText}`)
  if (lessonsText) parts.push(`[Lessons you wrote to yourself]\n${lessonsText}`)
  return { profile: profileText, facts: factsText, knowledge: knowledgeText, lessons: lessonsText, text: parts.join('\n\n') }
}
