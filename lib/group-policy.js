function normalizeStats(raw) {
  const stats = raw && typeof raw === 'object' ? raw : {}
  return {
    messages: Number(stats.messages) || 0,
    thoughts: Number(stats.thoughts) || 0,
    batched: Number(stats.batched) || 0,
    buffered: Number(stats.buffered) || 0,
    addressed: Number(stats.addressed) || 0,
    judgeCalls: Number(stats.judgeCalls) || 0,
    judgeWakes: Number(stats.judgeWakes) || 0,
    judgeSkips: Number(stats.judgeSkips) || 0,
    replies: Number(stats.replies) || 0,
    lastBatch: Number(stats.lastBatch) || 0,
    lastTrigger: String(stats.lastTrigger || ''),
    lastThoughtAt: Number(stats.lastThoughtAt) || 0,
  }
}

/** The group's thinking statistics, created lazily and normalized in place. */
export function ensureGroupPolicy(group) {
  if (!group || group.kind !== 'group') return null
  const raw = group.groupPolicy && typeof group.groupPolicy === 'object' ? group.groupPolicy : {}
  group.groupPolicy = { stats: normalizeStats(raw.stats) }
  return group.groupPolicy
}

/** Record what the scheduler observed so reflection can inspect it. */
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

export function groupPolicyDigest(group) {
  const policy = ensureGroupPolicy(group)
  if (!policy) return ''
  const stats = policy.stats
  return `固定等待窗口内的所有消息都会交给判断模型。累计收到 ${stats.messages} 条，思考 ${stats.thoughts} 次，缓冲 ${stats.buffered} 条，批量纳入 ${stats.batched} 条，被 @ ${stats.addressed} 次，判断模型评估 ${stats.judgeCalls} 次（放行 ${stats.judgeWakes} 次，否决 ${stats.judgeSkips} 次），回复 ${stats.replies} 次；最近一轮 ${stats.lastBatch} 条，触发原因：${stats.lastTrigger || '无'}`
}
