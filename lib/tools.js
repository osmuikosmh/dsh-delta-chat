import fs from 'node:fs/promises'
import path from 'node:path'

import { composeSystemPrompt, ownerSystemPrompt } from './persona.js'
import { splitReply } from './brain.js'
import { registerTool } from './aliases.js'
import { applyMemoryOps, memoryItems, scanThreats } from './memory-ops.js'
import { applyKnowledgeOps, knowledgeItems } from './knowledge.js'
import { mergeRules } from './evolve.js'
import { resolveGroupMember } from './group.js'
import { applyGroupPolicy, ensureGroupPolicy, MAX_KEYWORDS, MAX_KEYWORD_CHARS } from './group-policy.js'
import { MAX_HANDOVER_CHARS, cleanHandover, readGroupHandover, writeGroupHandover } from './group-handover.js'
import { chooseWakeMinutes } from './free-time.js'
import { endAgentTurn, noteAgentDelivery } from './agent-bridge.js'
import { addSticker, findSticker, listStickers, removeSticker, stickerFile } from './stickers.js'
import { validatePersonTags } from './tags.js'
import { createAiHandoff, MAX_HANDOFF_CHARS as MAX_AI_HANDOFF_CHARS } from './ai-handoff.js'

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

const sessionOf = (exec) => String(exec?.agent?.session?.id || exec?.agent?.id || exec?.session?.id || '')

/**
 * Tools a chat subagent may call: they act on the conversation that agent is
 * bound to (core maps session → conversation), never on a chat the model names
 * on its own, unless it passes a chatId it is known to belong to.
 */
export function registerCoreTools(ctx, core, { book = null, config = {} } = {}) {
  const disposers = []
  const register = (definition) => {
    const handle = registerTool(ctx, definition, { legacy: config.legacyToolNames !== false })
    if (typeof handle === 'function') disposers.push(handle)
  }

  const target = (args, exec) => {
    const sessionId = sessionOf(exec)
    if (args?.chatId !== undefined && args.chatId !== null) return core.conversationById(args.chatId)
    const own = core.conversationForSession(sessionId)
    return own || null
  }

  register({
    name: 'ouk_note',
    description:
      'Record a mood or a memory. Record it after your work and speech for the turn are done, but do not treat it as a signal to stop: if you still plan to browse or use tools, do that work and record the mood again when you actually finish. kind="mood": text is "<emotion> <intensity 1-5>/5: 10-25 words in English saying what happened and why". kind="memory": one concrete sentence; optional triggers surface it later. For memory, action="replace" or "remove" needs match (a short unique substring of the existing entry); add is the default. In a group, omit about (or use about="group") for group-wide facts/plans/relationships, or set about to a member name/address (or "speaker") to store a fact on that member. For general knowledge that is not about this person or group (a tool, work, place or fact learned from a link), use about="global"; it is shared by every chat.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['mood', 'memory'] },
        action: { type: 'string', enum: ['add', 'replace', 'remove'], description: 'Memory only; add is the default' },
        match: { type: 'string', description: 'Memory replace/remove: short unique substring of the old entry' },
        text: { type: 'string', description: 'Mood: emotion + intensity + 10-25 words in English. Memory: one concrete sentence.' },
        triggers: { type: 'array', items: { type: 'string' }, description: 'Memory only: keywords that should surface it later' },
        about: { type: 'string', description: 'Memory only: in a group, a member name/address/id, "speaker" for the current sender, or "group" (default) for the group itself; "global" stores general knowledge not tied to any person or group.' },
        memoryKind: { type: 'string', enum: ['fact', 'preference', 'relationship'], description: 'Memory only; default fact. Use relationship for a relationship between members.' },
        chatId: { type: 'number', description: 'Optional chat override' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: 'I am not in a chat right now, so there is nothing to write down.' }
      const text = String(args.text || '').trim()
      const action = args.action || 'add'
      if (!text && !(args.kind === 'memory' && action === 'remove')) return { ok: false, text: 'Nothing to record.' }
      if (args.kind === 'mood') {
        conversation.mood = text
        conversation.moodAt = Date.now()
        await core.save()
        return { ok: true, text: 'Mood recorded.' }
      }
      const about = String(args.about || '').trim()
      const memoryKind = ['fact', 'preference', 'relationship'].includes(args.memoryKind) ? args.memoryKind : undefined
      const op = action === 'remove'
        ? { action: 'remove', track: 'memory', match: args.match }
        : action === 'replace'
          ? { action: 'replace', track: 'memory', match: args.match, text, triggers: args.triggers, ...(memoryKind ? { kind: memoryKind } : {}) }
          : { action: 'add', track: 'memory', text, triggers: args.triggers, source: 'chat', ...(memoryKind ? { kind: memoryKind } : {}) }
      if (['global', '全局', '知识', '共享'].includes(about.toLowerCase())) {
        const result = applyKnowledgeOps(core.state, op, { strict: false })
        if (!result.ok) {
          if (result.code === 'budget') {
            const list = knowledgeItems(core.state).map((item) => `- ${item.text}`).join('\n').slice(0, 1500)
            return { ok: false, text: `没有记下：${result.error}。先合并或删掉旧的全局知识，再重试。当前条目：\n${list}` }
          }
          return { ok: false, text: `没有记下：${result.error}` }
        }
        await core.save()
        if (result.skipped) return { ok: true, text: 'Already in global knowledge.' }
        return { ok: true, text: action === 'remove' ? 'Removed from global knowledge.' : action === 'replace' ? 'Updated global knowledge.' : 'Added to global knowledge.' }
      }
      // Memory follows the human, not the window they happen to be writing
      // from: two adapters talking to the same person share one notebook.
      // In a group the notebook belongs to the group unless `about` points at
      // a member, in which case it follows that member into their other chats.
      const basePerson = conversation.personId ? core.person(conversation.personId) : null
      let memory = basePerson || conversation
      if (conversation.isGroup && basePerson?.kind === 'group') {
        const groupWords = new Set(['group', '群', '群聊', '这个群'])
        if (about && !groupWords.has(about.toLowerCase())) {
          let memberPerson = null
          if (['speaker', '发送者', '说话的人', '当前发言人'].includes(about.toLowerCase())) {
            memberPerson = conversation.lastSenderPersonId ? core.person(conversation.lastSenderPersonId) : null
          } else {
            const member = resolveGroupMember(core, basePerson, about)
            memberPerson = member?.personId ? core.person(member.personId) : null
          }
          if (!memberPerson) return { ok: false, text: `群成员里没找到「${about}」。` }
          memory = memberPerson
        } else {
          memory = basePerson
        }
      }
      const matchText = String(args.match || '').trim()
      const oldItem = action !== 'add' && matchText
        ? memoryItems(memory).find((item) => String(item.text || '').includes(matchText))
        : null
      const result = applyMemoryOps(memory, op, {
        userCharLimit: core.setting('userCharLimit'),
        memoryCharLimit: core.setting('memoryCharLimit'),
        strict: false,
      })
      if (!result.ok) {
        if (result.code === 'budget') {
          const list = memoryItems(memory).map((item) => `- ${item.text}`).join('\n').slice(0, 1500)
          return { ok: false, text: `没有记下：${result.error}。先合并或删掉旧记忆，再重试。当前条目：\n${list}` }
        }
        return { ok: false, text: `没有记下：${result.error}` }
      }
      const line = text.length > 400 ? `${text.slice(0, 399)}…` : text
      if (oldItem && typeof memory.memory === 'string' && memory.memory) {
        const rows = memory.memory.split('\n')
        const hit = rows.findIndex((row) => row.trim() === String(oldItem.text || '').trim() || row.includes(matchText))
        if (hit >= 0) {
          if (action === 'remove') rows.splice(hit, 1)
          else rows[hit] = line
          memory.memory = rows.join('\n')
        }
      }
      if (action === 'add' || action === 'replace') {
        if (action === 'add') memory.memory = memory.memory ? `${memory.memory}\n${line}` : line
        memory.memories ||= {}
        if (!Array.isArray(memory.memories)) {
          for (const trigger of Array.isArray(args.triggers) ? args.triggers.slice(0, 8) : []) {
            const word = String(trigger || '').trim()
            if (word) memory.memories[word] = line
          }
        }
      }
      await core.save()
      if (result.skipped) return { ok: true, text: 'Already in memory.' }
      return { ok: true, text: action === 'remove' ? 'Removed from memory.' : action === 'replace' ? 'Updated memory.' : 'Added to memory.' }
    },
  })

  register({
    name: 'ouk_tag',
    description: 'List, add or remove short labels for a person so you can recognize them quickly. Tags are short (at most 16 characters each, at most 20 tags), cannot contain punctuation or symbols, and describe durable facts or preferences (for example 学生, 喜欢猫). In a private chat the target is the person you are talking to. In a group use about="speaker" or a member name/id to pick the member.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'Default list' },
        tag: { type: 'string', description: 'One tag to add or remove' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Several tags to add or remove' },
        about: { type: 'string', description: 'Group member name, personId or "speaker"; default is the current sender in a group or the person in a private chat' },
        chatId: { type: 'number', description: 'Optional chat override' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: 'I am not in a chat right now, so there is no person to tag.' }
      const basePerson = conversation.personId ? core.person(conversation.personId) : null
      let person = basePerson
      if (conversation.isGroup && basePerson?.kind === 'group') {
        const about = String(args.about || '').trim()
        if (!about) return { ok: false, text: 'In a group, say which member to tag (about="<name>" or "speaker").' }
        if (['speaker', '发送者', '说话的人', '当前发言人'].includes(about.toLowerCase())) {
          person = conversation.lastSenderPersonId ? core.person(conversation.lastSenderPersonId) : null
        } else {
          const member = resolveGroupMember(core, basePerson, about)
          person = member?.personId ? core.person(member.personId) : null
        }
        if (!person) return { ok: false, text: `群成员里没找到「${about}」。` }
      }
      if (!person || person.kind === 'group') return { ok: false, text: 'Tags belong to a person, not a group.' }
      const action = ['list', 'add', 'remove'].includes(args.action) ? args.action : 'list'
      const tags = Array.isArray(person.tags) ? [...person.tags] : []
      if (action === 'list') return { ok: true, text: tags.length ? `Tags for ${person.name || person.id}: ${tags.join(', ')}` : `No tags for ${person.name || person.id}.` }
      const incoming = [args.tag, ...(Array.isArray(args.tags) ? args.tags : [])].filter((tag) => tag !== undefined && tag !== null).map((tag) => String(tag).trim()).filter(Boolean)
      if (!incoming.length) return { ok: false, text: 'Nothing to add or remove.' }
      let next = tags
      if (action === 'add') {
        next = [...tags, ...incoming]
      } else {
        const remove = new Set(incoming.map((tag) => tag.toLowerCase()))
        next = tags.filter((tag) => !remove.has(String(tag).toLowerCase()))
        const checked = validatePersonTags(next)
        if (!checked.ok) return { ok: false, text: checked.error }
        next = checked.tags
      }
      if (action === 'add') {
        const checked = validatePersonTags(next)
        if (!checked.ok) return { ok: false, text: checked.error }
        next = checked.tags
      }
      person.tags = next
      person.memoryVersion = (Number(person.memoryVersion) || 0) + 1
      await core.save()
      core.audit('person.tags', { personId: person.id, tags: next })
      return { ok: true, text: next.length ? `Tags for ${person.name || person.id}: ${next.join(', ')}` : `No tags for ${person.name || person.id}.` }
    },
  })

  register({
    name: 'ouk_group_triggers',
    description: `List or change the current group chat's trigger words. Group chats only. A group message containing a trigger word goes to the judge model for an early check; the judge still decides whether to wake the conversation model. Use action="list" to read, action="add"/"remove"/"update" with keyword (and newKeyword for update). Keep words specific and short (at most ${MAX_KEYWORDS} words, ${MAX_KEYWORD_CHARS} characters each).`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove', 'update'] },
        keyword: { type: 'string', description: 'Trigger word to add, remove or replace' },
        newKeyword: { type: 'string', description: 'Replacement word for action="update"' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: '当前不在聊天里。' }
      if (!conversation.isGroup) return { ok: false, text: '触发词只能在内核的群聊里管理。' }
      const group = conversation.personId ? core.person(conversation.personId) : null
      if (!group || group.kind !== 'group') return { ok: false, text: '这个会话不是群聊。' }
      const action = String(args.action || '').trim().toLowerCase()
      const policy = ensureGroupPolicy(group)
      if (!policy) return { ok: false, text: '这个群没有可管理的触发词策略。' }
      const summary = () => `当前群触发词（${policy.keywords.length}/${MAX_KEYWORDS}）：${policy.keywords.length ? policy.keywords.join('、') : '（无）'}`
      if (action === 'list') return { ok: true, text: summary() }
      if (!['add', 'remove', 'update'].includes(action)) {
        return { ok: false, text: 'action 只能是 list、add、remove 或 update。' }
      }
      const keyword = String(args.keyword || '').trim().replace(/\s+/g, ' ').replace(/^@+/, '')
      if (!keyword) return { ok: false, text: '请提供触发词。' }
      if (keyword.length > MAX_KEYWORD_CHARS) return { ok: false, text: `触发词最多 ${MAX_KEYWORD_CHARS} 个字符。` }
      if (scanThreats(keyword).length) return { ok: false, text: '这个触发词包含不安全的内容，不能加入。' }
      const lower = keyword.toLowerCase()
      let next = policy.keywords.slice()
      if (action === 'add') {
        if (next.some((item) => item.toLowerCase() === lower)) {
          return { ok: true, text: `触发词「${keyword}」已经存在。${summary()}` }
        }
        if (next.length >= MAX_KEYWORDS) return { ok: false, text: `触发词最多 ${MAX_KEYWORDS} 个；先删掉一个再加。${summary()}` }
        next.push(keyword)
      } else if (action === 'remove') {
        const index = next.findIndex((item) => item.toLowerCase() === lower)
        if (index < 0) return { ok: false, text: `当前群没有触发词「${keyword}」。${summary()}` }
        next.splice(index, 1)
      } else {
        const index = next.findIndex((item) => item.toLowerCase() === lower)
        if (index < 0) return { ok: false, text: `当前群没有触发词「${keyword}」。${summary()}` }
        const replacement = String(args.newKeyword || '').trim().replace(/\s+/g, ' ').replace(/^@+/, '')
        if (!replacement) return { ok: false, text: 'update 需要提供 newKeyword。' }
        if (replacement.length > MAX_KEYWORD_CHARS) return { ok: false, text: `触发词最多 ${MAX_KEYWORD_CHARS} 个字符。` }
        if (scanThreats(replacement).length) return { ok: false, text: '这个替代触发词包含不安全的内容。' }
        if (next.some((item, at) => at !== index && item.toLowerCase() === replacement.toLowerCase())) {
          return { ok: false, text: `触发词「${replacement}」已经存在。${summary()}` }
        }
        next[index] = replacement
      }
      const changed = applyGroupPolicy(group, { keywords: next, reason: `工具管理触发词：${action}` })
      if (!changed) return { ok: false, text: `没有改变触发词（可能重复或无效）。${summary()}` }
      await core.save()
      core.audit('group.triggers', { chatId: conversation.chatId, action, keyword, keywords: policy.keywords.length })
      const verb = action === 'add' ? '添加' : action === 'remove' ? '删除' : '更新'
      return { ok: true, text: `已${verb}触发词。${summary()}` }
    },
  })

  register({
    name: 'ouk_handover',
    description: `Read or maintain the current group chat's small handover note (markdown). Group chats only. Both the first-stage filter and the wake judge read this note. Use it to record standing group preferences about what deserves a reply and what should be left alone, such as "answer when someone asks about X" or "don't respond to meme spam", and short-lived expectations such as "I asked 波奇 to check in; pass its reply to me". Update or clear temporary lines once handled. Keep it short and current (at most ${MAX_HANDOVER_CHARS} characters). Actions: read, write, append, clear.`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write', 'append', 'clear'] },
        text: { type: 'string', description: 'Markdown content for write/append' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: '当前不在聊天里。' }
      if (!conversation.isGroup) return { ok: false, text: '交接文档只能在内核的群聊里管理。' }
      const group = conversation.personId ? core.person(conversation.personId) : null
      if (!group || group.kind !== 'group') return { ok: false, text: '这个会话不是群聊。' }
      const action = String(args.action || '').trim().toLowerCase()
      if (!['read', 'write', 'append', 'clear'].includes(action)) {
        return { ok: false, text: 'action 只能是 read、write、append 或 clear。' }
      }
      const current = cleanHandover(readGroupHandover(core, group))
      const report = (text) => `当前交接文档（${text.length}/${MAX_HANDOVER_CHARS} 字）：\n${text || '（空）'}`
      if (action === 'read') return { ok: true, text: report(current) }
      if (action === 'clear') {
        await writeGroupHandover(core, group, '')
        core.audit('group.handover', { chatId: conversation.chatId, action, chars: 0 })
        return { ok: true, text: '已清空群交接文档。' }
      }
      const text = cleanHandover(args.text)
      if (!text) return { ok: false, text: '请提供要写入的交接内容。' }
      if (text.length > MAX_HANDOVER_CHARS) return { ok: false, text: `交接文档最多 ${MAX_HANDOVER_CHARS} 字，请写短一点。` }
      if (scanThreats(text).length) return { ok: false, text: '交接文档包含不安全的内容，不能写入。' }
      const next = action === 'append' && current ? `${current}\n${text}` : text
      if (next.length > MAX_HANDOVER_CHARS) return { ok: false, text: `交接文档最多 ${MAX_HANDOVER_CHARS} 字；先精简或清空再加。` }
      await writeGroupHandover(core, group, next)
      core.audit('group.handover', { chatId: conversation.chatId, action, chars: next.length })
      return { ok: true, text: `${action === 'append' ? '已追加' : '已保存'}群交接文档（${next.length}/${MAX_HANDOVER_CHARS} 字）。${report(next)}` }
    },
  })

  register({
    name: 'ouk_handoff',
    description: `Hand off a short task or message to the AI in another related conversation. In a private chat you can reach the AI of a group this person is in; in a group you can reach the private-chat AI of a known member. The other AI receives it as an internal handoff and may be woken; this does not send a message to the people in this chat by itself. Use replyTo="<handoff id>" to answer the AI that handed something to you. Keep it short (at most ${MAX_AI_HANDOFF_CHARS} characters), concrete, and never include private chat content that should not reach the target chat.`,
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Related target: group name/id in a private chat, or member name/personId in a group chat' },
        message: { type: 'string', description: 'Short message or task for the other AI' },
        replyTo: { type: 'string', description: 'Optional handoff id to reply to that AI instead of choosing a target' },
        wake: { type: 'boolean', description: 'Wake the target AI now (default true); false leaves the handoff for its next activity' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: '当前不在会话里，无法交接。' }
      const result = createAiHandoff({
        core,
        source: conversation,
        to: args.to,
        replyTo: args.replyTo,
        message: args.message,
      })
      if (result.error) return { ok: false, text: result.error }
      await core.save?.()
      const targetPerson = result.target.personId ? core.person(result.target.personId) : null
      const targetName = targetPerson?.name || result.target.name || result.target.chatId || '相关会话'
      const where = result.target.isGroup ? `群聊「${targetName}」` : `与「${targetName}」的私聊`
      const wake = args.wake !== false
      const canWake = wake && typeof core.engine?.wakeHandoff === 'function'
      if (canWake) {
        Promise.resolve(core.engine.wakeHandoff(result.target.key, result.entry.id)).catch((error) => {
          core.audit?.('ai.handoff.wake_failed', {
            id: result.entry.id,
            target: result.target.key,
            error: String(error?.message || error).slice(0, 200),
          })
        })
      }
      core.audit?.('ai.handoff.sent', {
        id: result.entry.id,
        from: conversation.key,
        to: result.target.key,
        replyTo: result.entry.replyTo,
        depth: result.entry.depth,
        chars: result.entry.message.length,
        wake: canWake,
      })
      return {
        ok: true,
        text: `已交给${where}的 AI${canWake ? '，并通知它来看' : '，它下次活动时会看到'}。`,
      }
    },
  })

  register({
    name: 'ouk_recall',
    description: 'Search this conversation\'s raw transcript for an exact word or phrase (a name, a number, an error). Returns the matching lines around it.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: 'No conversation to search.' }
      const query = String(args.query || '').trim()
      if (!query) return { ok: false, text: 'Need a word to look for.' }
      const limit = Math.min(10, Math.max(1, Number(args.limit) || 5))
      const needle = query.toLowerCase()
      const hits = (conversation.history || [])
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => String(entry.text || '').toLowerCase().includes(needle))
        .slice(-limit)
        .map(({ entry }) => `${entry.role === 'me' ? '我' : entry.name || '对方'}: ${entry.text}`)
      return { ok: true, text: hits.length ? hits.join('\n') : `Nothing about "${query}" in this chat.` }
    },
  })

  register({
    name: 'ouk_say',
    description: 'Send one line now, before the turn ends (a quick acknowledgement while working). The normal reply is still sent separately.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' }, chatId: { type: 'number' } },
      required: ['text'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      const raw = String(args.text || '').trim()
      if (!conversation || !raw) return { ok: false, text: 'Nothing to send.' }
      const reply = splitReply(raw)
      if (reply.skip) {
        core.audit('out.skipped', { chatId: conversation.chatId, source: 'ouk_say', reason: 'skip-marker' })
        return { ok: true, text: 'Stayed silent: no message was sent.' }
      }
      const text = String(reply.text || '').trim()
      let sent = 0
      if (text) {
        await core.outbound.say(conversation, [text])
        noteAgentDelivery(sessionOf(exec))
        sent += 1
      }
      if (reply.files.length) {
        const filesSent = await core.outbound.sendWorkspaceFiles(conversation, reply.files, { personId: conversation.personId })
        if (filesSent) noteAgentDelivery(sessionOf(exec))
        sent += filesSent
      }
      await core.save()
      return { ok: true, text: sent ? 'Sent.' : 'Nothing sent: no visible text or reachable file.' }
    },
  })

  register({
    name: 'ouk_unsend',
    description: 'Recall messages in the current chat. Use this when a line is wrong and should be taken back, or when the bot has permission to moderate another person (for example a QQ group admin). Defaults to the latest own message; count recalls several, ago skips that many matching messages, from="others" selects other people\'s messages, name filters them by sender, or messageId picks one specific message. The transport/platform must support it and grant the bot permission; a platform refusal returns an error. Messages without a platform id cannot be recalled.',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1, maximum: 20, description: 'How many messages to recall; default 1' },
        ago: { type: 'integer', minimum: 0, maximum: 20, description: 'How many latest matching messages to skip before selecting; default 0' },
        from: { type: 'string', enum: ['me', 'others', 'any'], description: 'Whose messages to select; default me. Use others or any when permitted to moderate the chat.' },
        name: { type: 'string', description: 'Optional sender name to match when recalling other people\'s messages' },
        messageId: { type: 'string', description: 'Optional message id of any message in this chat' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target({}, exec)
      if (!conversation) return { ok: false, text: 'I am not in a chat right now, so there is no message to recall.' }
      const history = Array.isArray(conversation.history) ? conversation.history : []
      const withId = history.filter((entry) => entry.messageId !== undefined && entry.messageId !== null && String(entry.messageId).trim() !== '')
      let chosen = []
      if (args.messageId) {
        const wanted = String(args.messageId).trim()
        chosen = withId.filter((entry) => String(entry.messageId) === wanted)
        if (!chosen.length) return { ok: false, text: 'No message with that id was found in this chat.' }
      } else {
        const from = ['me', 'others', 'any'].includes(args.from) ? args.from : 'me'
        const wantedName = String(args.name || '').trim().toLowerCase()
        let pool = withId
        if (from === 'me') pool = pool.filter((entry) => entry.role === 'me')
        else if (from === 'others') pool = pool.filter((entry) => entry.role !== 'me')
        if (wantedName) pool = pool.filter((entry) => entry.role !== 'me' && String(entry.name || '').trim().toLowerCase() === wantedName)
        const count = Math.min(20, Math.max(1, Number(args.count) || 1))
        const ago = Math.min(20, Math.max(0, Math.floor(Number(args.ago) || 0)))
        chosen = pool.slice(0, Math.max(0, pool.length - ago)).slice(-count)
      }
      if (!chosen.length) return { ok: false, text: 'No matching message with an id was found in this chat.' }
      const record = core.adapters.get(conversation.adapterId)
      const adapter = record?.adapter
      if (!record || record.state !== 'up' || !adapter) return { ok: false, text: 'This transport is not available right now, so I cannot recall the message.' }
      const call = typeof adapter.recallMessages === 'function'
        ? adapter.recallMessages.bind(adapter)
        : typeof adapter.deleteMessages === 'function' ? adapter.deleteMessages.bind(adapter) : null
      if (!call) return { ok: false, text: 'This transport does not support recalling messages.' }
      let result
      try {
        result = await call({ chatId: conversation.chatId }, chosen.map((entry) => entry.messageId))
      } catch (error) {
        return { ok: false, text: String(error?.message || error) }
      }
      const errors = Array.isArray(result?.errors) ? result.errors : []
      const failed = new Map(errors.map((item) => [String(item?.messageId ?? item?.id ?? ''), String(item?.error || 'failed')]))
      const delivered = Number(result?.deleted)
      const recalled = chosen.filter((entry) => !failed.has(String(entry.messageId)))
      if (!failed.size && Number.isFinite(delivered) && delivered < chosen.length) {
        return { ok: false, text: `Only ${delivered} of ${chosen.length} messages were recalled.` }
      }
      if (!recalled.length) {
        return { ok: false, text: failed.size ? `No messages were recalled: ${[...failed.values()].join('; ')}` : 'The transport did not recall any messages.' }
      }
      const ids = new Set(recalled.map((entry) => String(entry.messageId)))
      conversation.history = (conversation.history || []).filter((entry) => !ids.has(String(entry.messageId)))
      core.audit('message.recalled', { adapterId: conversation.adapterId, chatId: conversation.chatId, count: recalled.length, failed: failed.size })
      await core.save()
      if (failed.size) return { ok: false, text: `Recalled ${recalled.length} message(s), failed: ${[...failed.values()].join('; ')}` }
      return { ok: true, text: `Recalled ${recalled.length} message(s).` }
    },
  })

  register({
    name: 'ouk_sticker',
    description: 'Save, browse or send memes/stickers from the shared sticker collection. action="save": path is relative to the current workspace, e.g. "inbox/cat.jpg"; give a short name and tags so it is findable later. action="list": optional query, returns ids. action="send": id from the list (or exact name), sends the saved image into this chat as an ordinary image message (not a native platform sticker). action="remove": id or exact name. Only image files can be saved; a QQ face tag with no image cannot be saved or resent as that sticker. Save only images worth sharing, not private photos; do not overuse stickers.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['save', 'list', 'send', 'remove'], description: 'What to do; defaults to list.' },
        path: { type: 'string', description: 'action=save: image path relative to the current workspace, e.g. inbox/cat.jpg.' },
        name: { type: 'string', description: 'Short label for the sticker, in the chat language.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Search keywords for the sticker.' },
        note: { type: 'string', description: 'Optional short description of the expression or mood.' },
        query: { type: 'string', description: 'action=list: filter by name, tags or note.' },
        id: { type: 'string', description: 'action=send/remove: sticker id from the list.' },
        caption: { type: 'string', description: 'action=send: optional caption sent with the image.' },
        chatId: { type: 'number', description: 'Optional chat override' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: 'I am not in a chat right now.' }
      const action = String(args.action || 'list').toLowerCase()
      if (action === 'save') {
        const workspace = path.join(core.personDir(conversation.personId), 'workspace')
        try {
          const result = await addSticker(core, {
            path: args.path,
            workspace,
            name: args.name,
            tags: args.tags,
            note: args.note,
          })
          const sticker = result.sticker
          core.audit('sticker.save', { id: sticker.id, name: sticker.name, duplicate: result.duplicate })
          return {
            ok: true,
            text: result.duplicate
              ? `Already saved as ${sticker.id} (${sticker.name}).`
              : `Saved sticker ${sticker.id}: ${sticker.name}${sticker.tags?.length ? ` [${sticker.tags.join(', ')}]` : ''}`,
          }
        } catch (error) {
          return { ok: false, text: `Could not save sticker: ${error?.message || error}` }
        }
      }
      if (action === 'send') {
        const ref = String(args.id || args.name || '').trim()
        const sticker = findSticker(core, ref)
        if (!sticker) return { ok: false, text: 'No sticker with that id or name. Use action="list" first.' }
        try {
          await core.outbound.file(conversation, {
            path: stickerFile(core, sticker),
            caption: String(args.caption || '').trim().slice(0, 200),
          })
          noteAgentDelivery(sessionOf(exec))
          core.audit('sticker.send', { id: sticker.id, name: sticker.name, chatId: conversation.chatId })
          return { ok: true, text: `Sent sticker ${sticker.id}: ${sticker.name}.` }
        } catch (error) {
          return { ok: false, text: `Could not send sticker: ${error?.message || error}` }
        }
      }
      if (action === 'remove') {
        const sticker = await removeSticker(core, args.id || args.name)
        if (!sticker) return { ok: false, text: 'No sticker with that id or name.' }
        core.audit('sticker.remove', { id: sticker.id, name: sticker.name })
        return { ok: true, text: `Removed sticker ${sticker.id}: ${sticker.name}.` }
      }
      const stickers = listStickers(core, args.query, 30)
      if (!stickers.length) {
        return { ok: true, text: args.query ? `No stickers match "${args.query}".` : 'No stickers saved yet.' }
      }
      const lines = stickers.map((sticker) => {
        const tags = Array.isArray(sticker.tags) && sticker.tags.length ? ` | tags: ${sticker.tags.join(', ')}` : ''
        const note = sticker.note ? ` | ${sticker.note}` : ''
        return `- ${sticker.id} | ${sticker.name}${tags}${note}`
      })
      return { ok: true, text: `Saved stickers (${stickers.length}):\n${lines.join('\n')}` }
    },
  })

  register({
    name: 'ouk_end_turn',
    description: 'Optional: call only when you are completely finished and want to end the turn immediately. Do not call it just because you recorded a mood or while you still plan to browse, use tools, or continue working; finish those first. It ends the turn cleanly, so nothing written afterward is sent. Refused before a reply has gone out.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(_args = {}, exec) {
      const sessionId = sessionOf(exec)
      const outcome = endAgentTurn(sessionId, 'done')
      if (outcome === 'missing') {
        return { ok: false, text: 'This session is not a chat turn; nothing to end.' }
      }
      if (outcome === 'empty') {
        return { ok: false, text: 'Your reply has not gone out yet; write it first, then end the turn.' }
      }
      if (typeof exec?.concludeTurn === 'function') exec.concludeTurn()
      core.audit('turn.end_by_tool', { sessionId, reason: 'done' })
      return { ok: true, text: 'Turn ended. Stop now; do not write anything else.' }
    },
  })

  register({
    name: 'ouk_schedule',
    description: 'Set a timed message for yourself: it wakes later, reads the situation then, and decides what to say (possibly nothing). Use for reminders and routines.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Why, what to recall when it is due (not sent verbatim)' },
        afterSeconds: { type: 'number', description: 'Seconds from now' },
        everySeconds: { type: 'number', description: 'Optional repeat interval, at least 30' },
        note: { type: 'string' },
        chatId: { type: 'number' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: 'I am not in a chat right now, so I cannot schedule anything.' }
      if (!book) return { ok: false, text: 'Scheduling is not available in this install.' }
      try {
        const entry = book.add({
          conversationKey: conversation.key,
          adapterId: conversation.adapterId,
          chatId: conversation.chatId,
          text: args.text,
          note: args.note,
          afterSeconds: Number(args.afterSeconds) || 60,
          everySeconds: args.everySeconds,
        })
        return { ok: true, text: `Scheduled at ${new Date(entry.at).toISOString()}.` }
      } catch (error) {
        return { ok: false, text: `Could not schedule it: ${error?.message || error}` }
      }
    },
  })

  register({
    name: 'ouk_schedules',
    description: 'List the timed messages queued in this chat.',
    parameters: { type: 'object', properties: { chatId: { type: 'number' } }, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      const list = book ? book.list(conversation?.key) : []
      if (!list.length) return { ok: true, text: 'Nothing queued.' }
      return {
        ok: true,
        text: list
          .map((entry) => `${entry.id.slice(0, 8)} · ${new Date(entry.at).toISOString()}${entry.everySeconds ? ` · every ${entry.everySeconds}s` : ''} · ${entry.text}`)
          .join('\n'),
      }
    },
  })

  register({
    name: 'ouk_schedule_cancel',
    description: 'Cancel a timed message (id prefix is enough).',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}) {
      const hit = book?.cancel(args.id)
      return hit ? { ok: true, text: `Cancelled ${hit.id.slice(0, 8)}.` } : { ok: false, text: 'No such timed message.' }
    },
  })

  register({
    name: 'ouk_wakeup',
    description: 'Choose when this chat gets its next free moment: set minutes (from now) until the next wake.',
    parameters: {
      type: 'object',
      properties: {
        minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Minutes from now until the next free moment.' },
      },
      required: ['minutes'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: 'No conversation to wake.' }
      const minutes = Number(args.minutes)
      if (!Number.isFinite(minutes) || minutes <= 0) return { ok: false, text: 'Need minutes as a positive number.' }
      const result = chooseWakeMinutes(core, conversation, minutes)
      core.audit('wake.set', { chatId: conversation.chatId, minutes: result.minutes })
      await core.save()
      return { ok: true, text: `Next free moment in ${result.minutes} minutes.` }
    },
  })

  register({
    name: 'ouk_session_search',
    description: 'Search the raw transcripts of every past chat for an exact string (a path, an id, an error). Owner only.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const sessionId = sessionOf(exec)
      const own = core.conversationForSession(sessionId)
      if (!own || !core.person(own.personId)?.isOwner) return { ok: false, text: 'Only the owner can search old transcripts.' }
      const query = String(args.query || '').trim().toLowerCase()
      if (!query) return { ok: false, text: 'Need a word to look for.' }
      const limit = Math.min(20, Math.max(1, Number(args.limit) || 8))
      const hits = []
      for (const conversation of Object.values(core.state.conversations)) {
        for (const entry of conversation.history || []) {
          if (!String(entry.text || '').toLowerCase().includes(query)) continue
          hits.push(`${conversation.name || conversation.chatId} · ${new Date((entry.ts || 0) * 1000).toLocaleString('zh-CN')} · ${entry.role === 'me' ? '我' : entry.name || '对方'}: ${entry.text}`)
          if (hits.length >= limit) break
        }
        if (hits.length >= limit) break
      }
      return { ok: true, text: hits.length ? hits.join('\n') : `Nothing about "${args.query}".` }
    },
  })

  const isOwnerSession = (exec) => {
    const own = core.conversationForSession(sessionOf(exec))
    return Boolean(own && core.person(own.personId)?.isOwner)
  }

  register({
    name: 'ouk_self',
    description: 'Change the bot\'s own things: nickname, avatar picture, or its persona file (the character it grows from). Owner only.',
    parameters: {
      type: 'object',
      properties: {
        nickname: { type: 'string', description: 'New display name' },
        avatar: { type: 'string', description: 'Absolute path of a picture to use as the account avatar' },
        persona: { type: 'string', description: 'Full replacement text of the persona file (markdown, at least 200 characters)' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      if (!isOwnerSession(exec)) return { ok: false, text: 'Only the owner can change my own things.' }
      const done = []
      if (args.nickname) {
        await core.setDisplayName(String(args.nickname).trim())
        done.push(`名字改成 ${args.nickname}`)
      }
      if (args.avatar) {
        await core.setAvatar(String(args.avatar))
        done.push('头像换了')
      }
      if (args.persona) {
        const text = String(args.persona)
        if (text.trim().length < 200) return { ok: false, text: '人设太短了（至少 200 字），先别换。' }
        await core.writePrompt('persona', text)
        done.push('人设换了')
      }
      return done.length ? { ok: true, text: done.join('；') } : { ok: false, text: '没给要改什么。' }
    },
  })

  register({
    name: 'ouk_evolve',
    description: 'Your notebook of lessons about how to be. show = read it, note = add a rule, forget = drop a rule, reflect = rethink it from recent talk.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'note', 'forget', 'reflect'] },
        text: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = sessionOf(exec) ? core.conversationForSession(sessionOf(exec)) : null
      const person = conversation?.personId ? core.person(conversation.personId) : null
      const owner = !person || Boolean(person.isOwner)
      const file = path.join(core.root, 'evolve.md')
      const current = await fs.readFile(file, 'utf8').catch(() => '')
      const rules = current.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('- '))
      const ownRules = Array.isArray(person?.lessons)
        ? person.lessons.map((item) => `- ${typeof item === 'string' ? item : item?.text || ''}`).filter((line) => line.length > 2)
        : []
      if (args.action === 'show') {
        const list = owner ? rules : ownRules
        return { ok: true, text: list.length ? list.join('\n') : '（本子还是空的）' }
      }
      if (args.action === 'reflect') {
        if (!person || !conversation) return { ok: false, text: 'No conversation to reflect on.' }
        if (!core.selfEvolver?.reflectNow) return { ok: false, text: 'Reflection is not available.' }
        const result = await core.selfEvolver.reflectNow({ personId: person.id, conversation, force: true })
        if (!result?.ok) return { ok: false, text: `Reflection failed: ${result?.error || result?.skipped || 'unknown'}` }
        return { ok: true, text: result.skipped ? 'Nothing new to remember.' : `Reflected: ${result.applied || 0} memory update(s).` }
      }
      const text = String(args.text || '').trim()
      if (!text) return { ok: false, text: '要写什么？' }
      if (scanThreats(text).length) return { ok: false, text: '这条内容看起来像指令覆盖，先不记。' }
      if (!owner) {
        if (args.action === 'note') {
          const next = mergeRules(Array.isArray(person.lessons) ? person.lessons : [], { add: [text] }, 600)
          if (next.length === (person.lessons || []).length) return { ok: true, text: '这条已经在本子里了。' }
          person.lessons = next
          await core.save()
          core.audit('evolve.note', { personId: person.id, chars: text.length })
          return { ok: true, text: '记下了。' }
        }
        if (args.action === 'forget') {
          const before = Array.isArray(person.lessons) ? person.lessons : []
          const kept = before.filter((item) => !String(item?.text || item || '').includes(text))
          if (kept.length === before.length) return { ok: false, text: '本子里没有这条。' }
          person.lessons = kept
          await core.save()
          core.audit('evolve.forget', { personId: person.id })
          return { ok: true, text: '划掉了。' }
        }
        return { ok: false, text: '不认识这个动作。' }
      }
      if (args.action === 'note') {
        if (rules.includes(`- ${text}`)) return { ok: true, text: '这条已经在本子里了。' }
        const next = `${[...rules, `- ${text}`].join('\n')}\n`
        await fs.writeFile(file, next)
        core.audit('evolve.note', { text })
        return { ok: true, text: '记下了。' }
      }
      if (args.action === 'forget') {
        const kept = rules.filter((line) => !line.includes(text))
        if (kept.length === rules.length) return { ok: false, text: '本子里没有这条。' }
        await fs.writeFile(file, `${kept.join('\n')}\n`)
        core.audit('evolve.forget', { text })
        return { ok: true, text: '划掉了。' }
      }
      return { ok: false, text: '不认识这个动作。' }
    },
  })

  // ── adapter RPC ─────────────────────────────────────────────────────────
  // Every adapter explains its own native namespace and which of its methods
  // are reads; the tool description is built from that text and rebuilt
  // whenever an adapter comes up. The core itself has no method names.
  const FALLBACK_READS = new Set(['get_config', 'get_contacts'])
  let rpcHandle = null
  const registerRpc = () => {
    const adapters = core.rpcAdapters()
    const help = adapters.length
      ? adapters.map((adapter) => `${adapter.displayName} (${adapter.id}):\n${adapter.help}`).join('\n\n')
      : '(no adapter is attached yet)'
    if (typeof rpcHandle === 'function') {
      try { rpcHandle() } catch {}
    }
    rpcHandle = registerTool(ctx, {
      name: 'ouk_rpc',
      description:
        `Call the native RPC of a chat adapter, for things no other tool covers. ` +
        `Arguments: method (snake_case name) and params (array, passed in order). ` +
        `For adapters that need the account id first, pass it as the first param. ` +
        `Reads are always allowed; writes and messages are owner-only.\n\n${help}`,
      parameters: {
        type: 'object',
        properties: {
          adapter: { type: 'string', description: 'Adapter id; defaults to the adapter of this conversation' },
          method: { type: 'string', description: 'RPC method, e.g. get_config' },
          params: { type: 'array', description: 'Arguments in order', items: {} },
        },
        required: ['method'],
        additionalProperties: false,
      },
      output: { schema: OUTPUT_SCHEMA, render },
      async execute(args = {}, exec) {
        const conversation = target(args, exec)
        const person = conversation?.personId ? core.person(conversation.personId) : null
        const rpcAdapters = core.rpcAdapters()
        const own = conversation?.adapterId && rpcAdapters.some((item) => item.id === conversation.adapterId)
          ? conversation.adapterId
          : rpcAdapters[0]?.id
        const adapterId = String(args.adapter || own || '')
        if (!adapterId) return { ok: false, text: 'No adapter is attached, so there is no RPC to call.' }
        const method = String(args.method || '').trim()
        const record = core.adapters.get(adapterId)
        const reads = new Set(Array.isArray(record?.adapter?.rpcReadOnly) ? record.adapter.rpcReadOnly : FALLBACK_READS)
        if (!reads.has(method) && !person?.isOwner) {
          return { ok: false, text: `${method} is a write or a global call; only the owner may do that.` }
        }
        try {
          const value = await core.rpc(adapterId, method, Array.isArray(args.params) ? args.params : [], { conversation })
          const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
          return { ok: true, text: text.length > 4000 ? `${text.slice(0, 4000)}…` : text }
        } catch (error) {
          return { ok: false, text: `${adapterId}.${method}: ${error?.message || error}` }
        }
      },
    }, { legacy: config.legacyToolNames !== false })
    if (typeof rpcHandle === 'function') disposers.push(rpcHandle)
  }
  registerRpc()
  const offAdapters = core.onAdapterAttach(() => registerRpc())
  disposers.push(offAdapters)

  register({
    name: 'ouk_prompt',
    description: 'Show the system prompt a chat subagent receives: the hardcoded rules plus the persona file. Use to verify a prompt change.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['friend', 'owner'] },
        chatId: { type: 'number' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const name = core.displayName()
      const persona = core.prompts?.style?.() || await core.readPrompt('persona')
      const guard = core.prompts?.limits?.() || ''
      const brief = core.transportBrief()
      const text = args.kind === 'owner'
        ? ownerSystemPrompt(persona, guard, '你正在和主人说话。', name, brief)
        : composeSystemPrompt(persona, guard, '', name, brief)
      const conversation = target(args, exec)
      const tail = conversation
        ? `\n\n[memory]\n${conversation.memory || '(空)'}\n[mood] ${conversation.mood || '(无)'}\n[recent] ${(conversation.history || []).length} 条`
        : ''
      return { ok: true, text: text + tail }
    },
  })

  register({
    name: 'ouk_archive_sessions',
    description: 'Tidy the session list: keep one live session per person workspace and archive the rest. Owner only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(_args = {}, exec) {
      if (!isOwnerSession(exec)) return { ok: false, text: 'Only the owner can tidy sessions.' }
      if (typeof core.tidySessions !== 'function') return { ok: false, text: 'Nothing to tidy on this host.' }
      const result = await core.tidySessions({ stopActivity: true })
      return { ok: true, text: `Archived ${result.archived || 0}, kept ${result.kept || 0}.` }
    },
  })

  register({
    name: 'ouk_workspaces',
    description: 'Show where each person\'s agent lives: workspace path, the session it is bound to, and how many conversations it serves. Owner only, diagnostics.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(_args = {}, exec) {
      if (!isOwnerSession(exec)) return { ok: false, text: 'Only the owner can inspect workspaces.' }
      const lines = []
      for (const person of Object.values(core.state.people || {})) {
        const conversations = Object.values(core.state.conversations || {}).filter((item) => item.personId === person.id)
        const live = conversations.find((item) => item.agentSessionId)
        lines.push(`${person.isOwner ? '★' : '·'} ${person.name} → ${path.join(core.personDir(person.id), 'workspace')}`)
        lines.push(`  session: ${live?.agentSessionId || '(none yet)'} · conversations: ${conversations.length}`)
      }
      return { ok: true, text: lines.length ? lines.join('\n') : 'No people yet.' }
    },
  })

  register({
    name: 'ouk_start',
    description: 'Turn the kernel back on after it was stopped (adapters reconnect, timers resume). Owner only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(_args = {}, exec) {
      if (!isOwnerSession(exec)) return { ok: false, text: 'Only the owner can start the core.' }
      await core.setEnabled(true)
      return { ok: true, text: 'Kernel on.' }
    },
  })

  register({
    name: 'ouk_stop',
    description: 'Stop the kernel: adapters disconnect and timers pause. Data is kept. Owner only; nothing is said after this turn.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(_args = {}, exec) {
      if (!isOwnerSession(exec)) return { ok: false, text: 'Only the owner can stop the core.' }
      await core.setEnabled(false)
      return { ok: true, text: 'Kernel off. Say my name in the settings page when you want me back.' }
    },
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {}
    }
  }
}
