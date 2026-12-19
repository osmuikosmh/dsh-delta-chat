import { scanThreats } from './memory-ops.js'

export const DEFAULT_THINK_EVERY = 6
export const MIN_THINK_EVERY = 1
export const MAX_THINK_EVERY = 30
export const MAX_KEYWORDS = 12
export const MAX_KEYWORD_CHARS = 16

function clampThinkEvery(value, fallback = DEFAULT_THINK_EVERY) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(MAX_THINK_EVERY, Math.max(MIN_THINK_EVERY, Math.round(number)))
}

function normalizeKeywords(raw) {
  const out = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const text = String(typeof item === 'string' ? item : item?.keyword ?? item?.text ?? '')
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/^@+/, '')
    if (!text || text.length > MAX_KEYWORD_CHARS) continue
    if (scanThreats(text).length) continue
    if (out.some((keyword) => keyword.toLowerCase() === text.toLowerCase())) continue
    out.push(text)
    if (out.length >= MAX_KEYWORDS) break
  }
  return out
}

function normalizeStats(raw) {
  const stats = raw && typeof raw === 'object' ? raw : {}
  return {
    messages: Number(stats.messages) || 0,
    thoughts: Number(stats.thoughts) || 0,
    batched: Number(stats.batched) || 0,
    buffered: Number(stats.buffered) || 0,
    addressed: Number(stats.addressed) || 0,
    keywordHits: Number(stats.keywordHits) || 0,
    judgeCalls: Number(stats.judgeCalls) || 0,
    judgeWakes: Number(stats.judgeWakes) || 0,
    judgeSkips: Number(stats.judgeSkips) || 0,
    replies: Number(stats.replies) || 0,
    lastBatch: Number(stats.lastBatch) || 0,
    lastTrigger: String(stats.lastTrigger || ''),
    lastThoughtAt: Number(stats.lastThoughtAt) || 0,
  }
}

/** The group's thinking schedule, created lazily and normalized in place. */
export function ensureGroupPolicy(group) {
  if (!group || group.kind !== 'group') return null
  const raw = group.groupPolicy && typeof group.groupPolicy === 'object' ? group.groupPolicy : {}
  group.groupPolicy = {
    thinkEvery: clampThinkEvery(raw.thinkEvery),
    keywords: normalizeKeywords(raw.keywords),
    reason: String(raw.reason || '').slice(0, 160),
    version: Number(raw.version) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    stats: normalizeStats(raw.stats),
  }
  return group.groupPolicy
}

/** Apply a model-proposed policy patch; invalid or unchanged proposals are ignored. */
export function applyGroupPolicy(group, raw, { now = Date.now(), reason = '' } = {}) {
  if (!group || group.kind !== 'group' || !raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const policy = ensureGroupPolicy(group)
  let changed = false
  if (raw.thinkEvery !== undefined && raw.thinkEvery !== null && raw.thinkEvery !== '') {
    const next = clampThinkEvery(raw.thinkEvery, policy.thinkEvery)
    if (next !== policy.thinkEvery) {
      policy.thinkEvery = next
      changed = true
    }
  }
  if (Array.isArray(raw.keywords)) {
    const next = normalizeKeywords(raw.keywords)
    if (JSON.stringify(next) !== JSON.stringify(policy.keywords)) {
      policy.keywords = next
      changed = true
    }
  }
  if (changed) {
    policy.reason = String(raw.reason || reason || '').replace(/\s+/g, ' ').trim().slice(0, 160)
    policy.version += 1
    policy.updatedAt = Number(now) || Date.now()
  }
  return changed
}

/** Record what the scheduler observed so the next reflection can tune itself. */
export function noteGroupPolicy(group, event = {}) {
  const policy = ensureGroupPolicy(group)
  if (!policy) return null
  const stats = policy.stats
  if (event.message) stats.messages += 1
  if (event.buffered) {
    const count = Number(event.buffered)
    stats.buffered += Number.isFinite(count) && count > 1 ? count : 1
  }
  if (event.addressed) stats.addressed += 1
  if (event.keywordHit) stats.keywordHits += 1
  if (event.judgeCall) stats.judgeCalls += 1
  if (event.judgeWake) stats.judgeWakes += 1
  if (event.judgeSkip) stats.judgeSkips += 1
  if (event.replied) stats.replies += 1
  if (event.thought) {
    stats.thoughts += 1
    stats.lastBatch = Number(event.batch) || 0
    stats.batched += stats.lastBatch
    stats.lastTrigger = String(event.trigger || '')
    stats.lastThoughtAt = Number(event.now) || Date.now()
  }
  return policy
}

/** The first keyword present in a message, or '' when none matches. */
export function matchedGroupKeyword(text, policyOrKeywords) {
  const haystack = String(text || '').toLowerCase()
  if (!haystack) return ''
  const keywords = Array.isArray(policyOrKeywords)
    ? policyOrKeywords
    : Array.isArray(policyOrKeywords?.keywords) ? policyOrKeywords.keywords : []
  for (const keyword of keywords) {
    const needle = String(keyword || '').toLowerCase()
    if (needle && haystack.includes(needle)) return String(keyword)
  }
  return ''
}

export function groupPolicyDigest(group) {
  const policy = ensureGroupPolicy(group)
  if (!policy) return ''
  const stats = policy.stats
  return `当前每 ${policy.thinkEvery} 条普通消息进入一次判断模型评估；固定等待窗口后优先送判断模型的关键词：${policy.keywords.length ? policy.keywords.join('、') : '(无)'}
累计收到 ${stats.messages} 条，思考 ${stats.thoughts} 次，缓冲 ${stats.buffered} 条，批量纳入 ${stats.batched} 条，被 @ ${stats.addressed} 次，关键词命中 ${stats.keywordHits} 次，判断模型评估 ${stats.judgeCalls} 次（放行 ${stats.judgeWakes} 次，否决 ${stats.judgeSkips} 次），回复 ${stats.replies} 次；最近一轮 ${stats.lastBatch} 条，触发原因：${stats.lastTrigger || '无'}${policy.reason ? `；上次调整理由：${policy.reason}` : ''}`
}
