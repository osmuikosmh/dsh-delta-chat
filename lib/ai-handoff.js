import { randomUUID } from 'node:crypto'

import { groupMembers } from './group.js'
import { groupsForPerson, handoffTargets } from './related.js'

export const MAX_HANDOFF_CHARS = 800
export const MAX_PENDING_HANDOFFS = 8
export const MAX_HANDOFF_DEPTH = 3
const MAX_KEPT_HANDOFFS = 40

export function aiHandoffs(conversation) {
  return Array.isArray(conversation?.aiHandoffs) ? conversation.aiHandoffs : []
}

export function pendingAiHandoffs(conversation) {
  return aiHandoffs(conversation).filter((entry) => entry && !entry.deliveredAt)
}

export function hasPendingAiHandoff(conversation, id) {
  return pendingAiHandoffs(conversation).some((entry) => entry.id === id)
}

function clean(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').trim()
}

function trimHandoffs(conversation) {
  const all = aiHandoffs(conversation)
  if (all.length <= MAX_KEPT_HANDOFFS) return
  const pending = all.filter((entry) => entry && !entry.deliveredAt).slice(-MAX_PENDING_HANDOFFS)
  const delivered = all.filter((entry) => entry && entry.deliveredAt).slice(-(MAX_KEPT_HANDOFFS - pending.length))
  conversation.aiHandoffs = [...delivered, ...pending]
}

export function markAiHandoffsDelivered(conversation, ids = []) {
  const wanted = new Set(ids.map(String))
  let changed = 0
  for (const entry of aiHandoffs(conversation)) {
    if (!entry || entry.deliveredAt || !wanted.has(String(entry.id))) continue
    entry.deliveredAt = Date.now()
    changed += 1
  }
  trimHandoffs(conversation)
  return changed
}

export function conversationLabel(core, conversation) {
  if (!conversation) return 'another chat'
  const person = conversation.personId ? core?.person?.(conversation.personId) : null
  const name = person?.name || conversation.name || conversation.chatId || 'another chat'
  return conversation.isGroup ? `the group "${name}"` : `the private chat with "${name}"`
}

function targetAliases(target) {
  const person = target.person || null
  return [
    target.handle,
    target.label,
    person?.name,
    person?.id,
    ...(Array.isArray(person?.identities) ? person.identities.map((item) => item?.address) : []),
    target.conversation?.name,
    target.conversation?.chatId,
  ].filter((value) => value !== null && value !== undefined && String(value).trim()).map((value) => String(value).trim().toLowerCase())
}

export function resolveAiHandoffTarget(core, source, to) {
  const targets = handoffTargets(core, source)
  const wanted = String(to || '').trim().toLowerCase()
  if (!wanted) {
    return { error: targets.length ? '要交接给谁？请给出相关的群名、成员名或 id。' : '当前会话没有可以交接的相关 AI。' }
  }
  const exact = targets.filter((target) => targetAliases(target).includes(wanted))
  if (exact.length === 1) return { target: exact[0] }
  if (exact.length > 1) return { error: `有多个会话都匹配「${to}」，请用更完整的名字或 id。` }
  const partial = targets.filter((target) => targetAliases(target).some((value) => value.includes(wanted)))
  if (partial.length === 1) return { target: partial[0] }
  if (partial.length > 1) return { error: `有多个会话都匹配「${to}」，请用更完整的名字或 id。` }
  const list = targets.map((target) => `${target.label}（to="${target.handle}"）`).join('、')
  return { error: `没找到相关 AI「${to}」。当前可交接：${list || '无'}。` }
}

function replyConversation(core, source, key) {
  const target = core.state.conversations?.[key]
  if (!target || target.key === source.key) return null
  if (source.isGroup) {
    const group = core.person?.(source.personId)
    const memberIds = new Set(groupMembers(core, group).map((member) => member.personId).filter(Boolean))
    return !target.isGroup && memberIds.has(target.personId) ? target : null
  }
  const groups = groupsForPerson(core, core.person?.(source.personId))
  return target.isGroup && groups.some((group) => group.id === target.personId) ? target : null
}

export function createAiHandoff({ core, source, to = '', replyTo = '', message = '' } = {}) {
  if (!source?.key) return { error: '当前不在一个会话里。' }
  const text = clean(message)
  if (!text) return { error: '要交接什么？请写一小段内容。' }
  if (text.length > MAX_HANDOFF_CHARS) return { error: `一次交接最多 ${MAX_HANDOFF_CHARS} 字，请写短一点。` }

  let targetConversation = null
  let original = null
  let depth = 0
  if (replyTo) {
    original = aiHandoffs(source).find((entry) => entry?.id === String(replyTo)) || null
    if (!original) return { error: `找不到要回复的交接：${replyTo}` }
    targetConversation = replyConversation(core, source, original.fromConversationKey)
    if (!targetConversation) return { error: '这条交接来自一个现在不再相关的会话，无法回复。' }
    depth = (Number(original.depth) || 0) + 1
    if (depth > MAX_HANDOFF_DEPTH) return { error: '交接来回太多次了，先用普通消息和用户确认吧。' }
  } else {
    const resolved = resolveAiHandoffTarget(core, source, to)
    if (resolved.error) return { error: resolved.error }
    targetConversation = resolved.target.conversation
  }
  if (!targetConversation || targetConversation.key === source.key) return { error: '不能把交接发回当前会话。' }
  if (pendingAiHandoffs(targetConversation).length >= MAX_PENDING_HANDOFFS) {
    return { error: '对方还有几条交接没看，先等等或请用户转告。' }
  }

  const entry = {
    id: `h-${randomUUID()}`,
    fromConversationKey: source.key,
    fromLabel: conversationLabel(core, source),
    message: text,
    replyTo: original?.id || null,
    depth,
    createdAt: Date.now(),
    deliveredAt: null,
  }
  targetConversation.aiHandoffs = [...aiHandoffs(targetConversation), entry]
  trimHandoffs(targetConversation)
  return { entry, target: targetConversation, reply: Boolean(original) }
}

export function formatAiHandoffs(entries = []) {
  return entries.map((entry) => {
    const reply = entry.replyTo ? ` (reply to ${entry.replyTo})` : ''
    return `- [${entry.id}] from ${entry.fromLabel || 'another conversation AI'}${reply}: ${entry.message}`
  }).join('\n')
}
