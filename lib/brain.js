import path from 'node:path'

import { AgentBridge, serviceOf } from './agent-bridge.js'
import { composeSystemPrompt, freeTimePrompt, friendPrompt, handoffPrompt, nowParts, sessionBlock } from './persona.js'
import { buildPromptMemory } from './memory-ops.js'
import { knowledgeItems } from './knowledge.js'
import { buildGroupContext } from './group.js'
import { buildGroupRelatedContext, buildPrivateGroupContext } from './related.js'
import { markAiHandoffsDelivered, pendingAiHandoffs } from './ai-handoff.js'
import { personWorkspaceTitle, renameSessionTitle } from './sessions.js'

/** person + conversation in the shape the prompt builders expect. */
export function conversationView(conversation, person, options = {}) {
  const query = String(options.query || '')
  const evolver = options.evolver || null
  const globalKnowledge = Array.isArray(options.globalKnowledge) ? options.globalKnowledge : []
  const isGroup = Boolean(conversation.isGroup)
  const learned = isGroup
    ? buildPromptMemory({ person, query, excludeKinds: ['relationship'], globalKnowledge })
    : evolver?.memoryPrompt
      ? evolver.memoryPrompt(person, query)
      : buildPromptMemory({ person, query, globalKnowledge })
  return {
    chatId: conversation.chatId,
    name: conversation.name || person?.name || conversation.address || 'friend',
    addr: conversation.address || '',
    isGroup,
    senderName: options.sender?.name || '',
    addressed: options.addressed,
    batchCount: Number(options.batchCount) || 1,
    batchTrigger: options.batchTrigger || null,
    groupContext: options.groupContext || '',
    relatedContext: options.relatedContext || '',
    aiHandoffs: Array.isArray(options.aiHandoffs) ? options.aiHandoffs : [],
    history: conversation.history || [],
    memory: person?.memory || conversation.memory || '',
    longMemory: person?.longMemory || conversation.longMemory || '',
    tags: Array.isArray(person?.tags) ? person.tags : [],
    memories: { ...(conversation.memories || {}), ...(person?.memories || {}) },
    learned: learned?.text || '',
    nudge: '',
    mood: conversation.mood || '',
    moodAt: conversation.moodAt || 0,
    owner: Boolean(person?.isOwner || conversation.owner),
  }
}

/** The model may answer with several short messages; blank lines separate them. */
const MAX_FILES = 3

/** Line markers that never reach the other side: they are stripped (2.0 uses tools for these). */
const SKIP_LINES = [
  /^\s*[\[【]\s*(?:不回|跳过|不说|沉默|skip|silent)\s*[\]】]\s*[:：]?\s*$/i,
  /^\s*[（(]\s*(?:不回|跳过|不说|沉默|skip|silent)\s*[）)]\s*[:：]?\s*$/i,
]
const MOOD_LINES = [
  /^\s*[\[【]\s*(?:心情|mood)\s*[\]】]\s*[:：]?\s*(.+?)\s*$/i,
  /^\s*(?:心情|心里话|mood)\s*[:：]\s*(.+?)\s*$/i,
]
const MEMORY_LINES = [
  /^\s*[\[【]\s*(?:记忆|memory)\s*[\]】]\s*[:：]?\s*(.+?)\s*$/i,
  /^\s*(?:记忆|memory)\s*[:：]\s*(.+?)\s*$/i,
]
const FILE_LINE = /^\s*[\[【]\s*(?:附件|文件|图片|attachment|file|image)\s*[\]】]\s*(.+?)\s*(?:\|\s*(.*))?$/i

/** Strip provider tool-call scaffolding before anything reaches the chat. */
export function sanitizeOutgoing(raw) {
  let text = String(raw ?? '')
  text = text.replace(/<\/?(?:tool_call|tool_calls|arg_value|invoke|parameter|function_call)s?\b[^>]*>/gi, '')
  text = text.replace(/<\|?\|?(?:tool_call|arg_value)[^>]*>/gi, '')
  text = text.replace(/<result\b[^>]*>[\s\S]*?<\/result>/gi, '')
  // Source citations are for the model's own bookkeeping, never for the chat.
  text = text.replace(/[（(]\s*(?:详情|详见|来源|出处|参考(?:资料|网站)?)\s*[:：]?\s*(?:\[[^\]\n]*\]\(https?:\/\/[^\n]*\)|https?:\/\/\S+)\s*[）)]/gi, '')
  text = text.replace(/^[ \t]*(?:详情|详见|来源|出处|参考(?:资料|网站)?|sources?|references?)[^\n]*https?:\/\/[^\n]*$/gim, '')
  text = text.replace(/([。！？.!?])[ \t]*(?:详情|详见|来源|出处|参考(?:资料|网站)?)\s*[:：]?\s*(?:\[[^\]\n]*\]\(https?:\/\/[^\n]*\)|https?:\/\/\S+)/gi, '$1')
  text = text.replace(/(?:^|\n)[ \t]*(?:sources?|references?|参考(?:资料|网站)?|来源|出处)\s*[:：]?\s*\n(?:[ \t]*(?:[-*]\s*)?(?:\[[^\n]*\]\(https?:\/\/[^\n]*\)|https?:\/\/\S+)[ \t]*(?:\n|$))+[ \t]*$/im, '')
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

/** What a mid-turn assistant message may say out loud: markers removed, and
 * nothing at all when the step only said [不回]. */
export function midText(raw) {
  const cleaned = splitReply(raw)
  if (cleaned.skip) return ''
  return String(cleaned.text || '').trim()
}

/**
 * Split one plain-text answer into what gets sent and what stays private.
 * Same protocol as 1.x master: marker lines are stripped, `[不回]` means send
 * nothing, and everything else is body text (blank lines separate bubbles).
 */
export function splitReply(raw) {
  const lines = sanitizeOutgoing(raw).replace(/\r\n?/g, '\n').split('\n')
  let mood = ''
  let memory = ''
  let skip = false
  const files = []
  const kept = []
  for (const line of lines) {
    if (SKIP_LINES.some((pattern) => pattern.test(line))) {
      skip = true
      continue
    }
    const moodMatch = MOOD_LINES.map((pattern) => pattern.exec(line)).find(Boolean)
    if (moodMatch) {
      if (!mood) mood = moodMatch[1].slice(0, 160)
      continue
    }
    const memoryMatch = MEMORY_LINES.map((pattern) => pattern.exec(line)).find(Boolean)
    if (memoryMatch) {
      if (!memory) memory = memoryMatch[1].slice(0, 240)
      continue
    }
    const fileMatch = FILE_LINE.exec(line)
    if (fileMatch) {
      const file = fileMatch[1].trim()
      if (file && files.length < MAX_FILES) {
        files.push({ path: file.slice(0, 300), caption: String(fileMatch[2] || '').trim().slice(0, 200) })
      }
      continue
    }
    const inline = /^(.*?)[\[【]\s*(心情|记忆|mood|memory)\s*[\]】]\s*[:：]?\s*(.+)$/i.exec(line)
    if (inline && inline[1].trim()) {
      if (inline[2] === '心情' || /^mood$/i.test(inline[2])) {
        if (!mood) mood = inline[3].trim().slice(0, 160)
      } else if (!memory) {
        memory = inline[3].trim().slice(0, 240)
      }
      kept.push(inline[1].trimEnd())
      continue
    }
    kept.push(line)
  }
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), mood, memory, files, skip }
}

/** Long lines are cut at punctuation so one bubble never becomes a wall. */
export function splitLongMessage(text, max = 90) {
  const value = String(text || '').trim()
  if (value.length <= max) return value ? [value] : []
  const chunks = []
  let rest = value
  while (rest.length > max) {
    let cut = -1
    for (const mark of ['。', '！', '？', '；', '\n', '，', ' ']) {
      const index = rest.lastIndexOf(mark, max)
      if (index > cut) cut = index
    }
    if (cut < max * 0.45) cut = max
    else cut += 1
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks.filter(Boolean)
}

/** Blank lines separate bubbles; at most `limit` bubbles, the tail joins the last. */
export function normalizeMessages(raw, limit = 4, { splitParagraphs = true, splitLong = true } = {}) {
  let list = []
  if (Array.isArray(raw)) list = raw
  else if (typeof raw === 'string' && raw.trim()) list = splitParagraphs ? raw.split(/\n{2,}/) : [raw]
  const cleaned = []
  for (let item of list) {
    if (item && typeof item === 'object') item = item.text ?? item.content ?? ''
    let text = String(item || '').trim()
    if (!text) continue
    text = text
      .replace(/^[-*•]\s*/, '')
      .replace(/^(?:大肥鱼|我|鱼鱼|回复)\s*[:：]\s*/u, '')
      .replace(/^["“](.*)["”]$/s, '$1')
      .replace(/\*\*(.*?)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\u200b/g, '')
      .trim()
    if (!text) continue
    if (!splitLong) { cleaned.push(text); continue }
    for (const part of splitLongMessage(text)) cleaned.push(part)
  }
  if (cleaned.length > limit) {
    const head = cleaned.slice(0, limit - 1)
    head.push(cleaned.slice(limit - 1).join(' '))
    return head
  }
  return cleaned
}

/** The brain's whole text answer -> the bubbles the transport should send. */
export function parseReplyText(raw, { splitParagraphs = true, splitLong = true } = {}) {
  const reply = splitReply(raw)
  // A skip marker wins over any text: the bot chose not to answer this one.
  const messages = reply.skip ? [] : normalizeMessages(reply.text, 4, { splitParagraphs, splitLong })
  return { messages, files: reply.files, mood: reply.mood, memory: reply.memory, skip: reply.skip || (!messages.length && !reply.files.length) }
}

/**
 * The brain turns "a message arrived" into "what to say".
 *
 * Two layers: this module owns prompts and per-person agents; the actual model
 * call is either an injected `ask` (tests) or an {@link AgentBridge} bound to
 * the person's own workspace, so a friend's conversation can never see the
 * owner's files.
 */
export function createBrain(core, { ctx = null, config = {}, logger, ask = null } = {}) {
  const bridges = new Map()
  const timeoutMs = () => Math.max(30_000, Number(core.setting('agentTimeoutSeconds') || 600) * 1000)
  const maxTokens = () => Number(core.setting('agentMaxTokens')) || undefined

  const style = async () => core.prompts?.style?.() || core.readPrompt('persona').catch(() => '')
  const limits = async () => core.prompts?.limits?.() || ''

  const systemFor = async (person, conversation = null) => {
    const persona = await style()
    const workspace = path.join(core.personDir(person?.id || conversation?.personId), 'workspace')
    const session = sessionBlock({ workspace, tools: core.toolsDir?.() || '', skillDirs: core.skillReadDirs?.() || [] })
    return composeSystemPrompt(
      persona,
      await limits(),
      [person?.isOwner ? '你正在和主人说话。' : '', session].filter(Boolean).join('\n\n'),
      core.displayName(),
      core.transportBrief(conversation?.adapterId || null, conversation?.platform || ''),
    )
  }

  function bridgeFor(conversation, person) {
    const key = conversation.key
    if (bridges.has(key)) return bridges.get(key)
    const agents = ctx ? serviceOf(ctx, 'agents') : null
    if (!agents) return null
    const selection = () => core.selectionFor(person)
    const bridge = new AgentBridge(ctx, {
      logger,
      selection,
      cwd: path.join(core.personDir(person?.id || conversation.personId), 'workspace'),
      // Readable ids, master-style: the adapter and chat are in the name, so a
      // session in the GUI can be traced back without guessing.
      sessionPrefix: `ouk-${String(conversation.adapterId).replace(/[^a-zA-Z0-9_-]/g, '-')}-${String(conversation.chatId).replace(/[^a-zA-Z0-9_-]/g, '-')}`,
      // The GUI groups sessions by workspace; the title is what the person
      // sees, so it says whose agent this is instead of "大肥鱼" three times.
      workspaceTitle: personWorkspaceTitle(core, person),
      // Come back to the session this conversation used last time.
      resumeId: conversation.agentSessionId || null,
      resumeTurns: Number(conversation.agentTurns) || 0,
      permissions: person?.isOwner ? 'danger-full-access' : friendPermissions(core),
      approvalPolicy: person?.isOwner ? 'ask' : null,
      preset: () => core.setting('agentPreset') || '',
      presetRegistry: () => core.agentPresetRegistry?.() || null,
      maxTokens: maxTokens(),
      sessionTurns: Number(core.setting('sessionTurns')) || 20,
      timeoutMs: timeoutMs(),
      // A stable fingerprint: the clock inside the prompt must not look like an
      // edit, or every turn would mint a new session.
      systemKey: () => `${person?.id || ''}:${conversation.key}`,
      onSession: (sessionId) => {
        core.setConversationSession(conversation.key, sessionId)
        renameSessionTitle(ctx, core, sessionId, {
          kind: conversation.isGroup ? 'group' : person?.isOwner ? 'owner' : 'friend',
          chat: conversationView(conversation, person),
        })
        scheduleTidy(core, ctx)
      },
      onTurns: (turns) => core.setConversationTurns?.(conversation.key, turns),
      systemPrompt: () => bridge.__system || '',
    })
    bridges.set(key, bridge)
    return bridge
  }

  /** Heuristic: the model stopped mid-sentence (a cut-off at the token cap). */
  function looksTruncated(text) {
    const body = String(text || '').trim()
    if (!body) return false
    if (/[，,、：:（(—]$/.test(body)) return true
    return body.length > 120 && !/[。！？!?…~」』"”.)]$/.test(body)
  }

  async function finish(text, askMore) {
    let out = String(text || '')
    const retries = Math.max(0, Number(core.setting('continueRetries')) || 0)
    for (let round = 0; round < retries && looksTruncated(out); round += 1) {
      let more = ''
      try {
        more = String((await askMore()) || '').trim()
      } catch {
        break
      }
      if (!more) break
      out = `${out.replace(/\s+$/, '')}${more}`
    }
    return out
  }

  const brain = async function brain(message, { conversation, person, sender = null, onChunk = null, batch = null, trigger = null, wakeKind = null, idleMinutes = 0 }) {
    const currentQuery = message?.message?.text || message?.text || ''
    const senderPerson = sender || (conversation.isGroup && message?.personId && message.personId !== person?.id ? core.person?.(message.personId) : null)
    const addressed = message?.addressed ?? message?.message?.addressed
    const batchItems = (Array.isArray(batch) ? batch : []).map((item) => ({
      text: String(item?.text || ''),
      name: String(item?.name || ''),
      personId: item?.personId || null,
      addressed: item?.addressed === true,
      mentions: Array.isArray(item?.mentions) ? item.mentions : [],
      quote: item?.quote || null,
      ts: item?.ts,
      seq: item?.seq,
    })).filter((item) => item.text || item.name)
    const items = batchItems.length
      ? batchItems
      : [{ text: currentQuery, name: senderPerson?.name || '', personId: senderPerson?.id || null, addressed, mentions: message?.message?.mentions || [], quote: message?.message?.quote || null }]
    const query = items.map((item) => item.text).filter(Boolean).join('\n').slice(-4000) || currentQuery
    const batchAddressed = batchItems.length
      ? (batchItems.some((item) => item.addressed === true)
        ? true
        : batchItems.some((item) => item.addressed === false) ? false : undefined)
      : addressed
    const mentionKeys = new Set()
    const mentions = []
    for (const mention of [...(message?.message?.mentions || []), ...items.flatMap((item) => item.mentions || [])]) {
      if (!mention || typeof mention !== 'object') continue
      const key = mention.personId || mention.address || mention.id || mention.name
      if (!key || mentionKeys.has(String(key))) continue
      mentionKeys.add(String(key))
      mentions.push(mention)
    }
    let groupContext = conversation.isGroup
      ? buildGroupContext({ core, group: person, sender: senderPerson, query, mentions, addressed: batchAddressed })
      : ''
    if (conversation.isGroup && trigger === 'reply') {
      groupContext += '\n[Reply context] This batch directly follows your previous message. Even without an @ or a quote, it is likely a reply or follow-up to you; treat it as part of your conversation rather than unrelated group chatter.'
    }
    if (conversation.isGroup && trigger === 'spam') {
      groupContext += '\n[Spam burst ended] A burst of repeated/spamming messages has just stopped; the latest messages in this batch include it. Decide whether to respond — you may call out or scold the spamming behavior if appropriate — or stay silent. Do not continue the spam pattern.'
    }
    const relatedContext = conversation.isGroup
      ? buildGroupRelatedContext({ core, group: person })
      : buildPrivateGroupContext({ core, person })
    const handoffs = pendingAiHandoffs(conversation)
    const view = conversationView(conversation, person, {
      query,
      evolver: core.selfEvolver || null,
      sender: senderPerson,
      groupContext,
      relatedContext,
      aiHandoffs: handoffs,
      addressed: batchAddressed,
      batchCount: items.length,
      batchTrigger: trigger,
      globalKnowledge: knowledgeItems(core.state),
    })
    try {
      view.nudge = core.selfEvolver?.nudgeLine?.(person) || ''
    } catch {}
    const prompt = wakeKind === 'free'
      ? freeTimePrompt({ chat: view, now: nowParts(), idleMinutes: Math.max(0, Number(idleMinutes) || 0) })
      : wakeKind === 'handoff'
        ? handoffPrompt({ chat: view, now: nowParts() })
        : friendPrompt({
        chat: view,
        items: items.map((item) => ({ text: item.text, name: item.name || senderPerson?.name || view.name, addressed: item.addressed, quote: item.quote || null })),
        now: nowParts(),
        transport: conversation.platform || core.adapterLabel(conversation.adapterId),
      })
    const system = await systemFor(person, conversation)
    let text = ''
    let askMore = null
    const asText = (answer) => (typeof answer === 'string' ? answer : String(answer?.text ?? ''))
    if (ask) {
      text = asText(await ask({ prompt, system, conversation, person }))
      askMore = async () => asText(await ask({ prompt: core.setting('continueText'), system, conversation, person }))
      conversation.lastTurnTools = []
    } else {
      const bridge = bridgeFor(conversation, person)
      if (!bridge) return []
      bridge.__system = system
      // Speak each assistant message as it lands: text written before a tool
      // call goes out immediately, and the final text is whatever follows.
      // Mid-turn text obeys the same markers as the final reply: a step that
      // says nothing but [不回] must not reach the chat, and a mood note is
      // never spoken aloud.
      bridge.onMidText = (chunk) => {
        try {
          const visible = midText(chunk)
          if (visible) onChunk?.(visible)
        } catch {}
      }
      const result = await bridge.ask(prompt, { timeoutMs: timeoutMs() })
      text = asText(result)
      conversation.lastTurnTools = Array.isArray(result?.tools)
        ? result.tools.map((tool) => String(tool?.name || '')).filter(Boolean)
        : []
      askMore = () => bridge.followup(core.setting('continueText'))
    }
    text = await finish(text, askMore)
    if (handoffs.length) {
      const changed = markAiHandoffsDelivered(conversation, handoffs.map((entry) => entry.id))
      if (changed) core.save?.().catch(() => {})
    }
    // Same as 1.x (master): blank lines separate bubbles, long text is split
    // at punctuation. Text written before a tool call was already sent as its
    // own message, so this only handles what came after the last tool call.
    const parsed = parseReplyText(text)
    if (parsed.files.length) Object.defineProperty(parsed.messages, 'files', { value: parsed.files, enumerable: false })
    return parsed.messages
  }
  brain.steer = (message, { conversation } = {}) => {
    const bridge = conversation?.key ? bridges.get(conversation.key) : null
    const text = String(message?.message?.text ?? message?.text ?? '').trim()
    if (!bridge || !text) return false
    return bridge.steer(text)
  }
  return brain
}

/**
 * What a friend's session may do. `read-only` by default; on hosts without a
 * working sandbox (Android, for one) `workspace-write` cannot be enforced, so
 * the honest alternatives are `read-only` or `danger-full-access`.
 */
let tidyTimer = null
/** Coalesce: several new sessions at once must not each run a cleanup. */
function scheduleTidy(core, ctx) {
  if (tidyTimer) return
  tidyTimer = setTimeout(async () => {
    tidyTimer = null
    try {
      const { tidyWorkspaces, liveSessions } = await import('./sessions.js')
      await tidyWorkspaces(ctx, core, { keepByPerson: liveSessions(core) })
    } catch {}
  }, 3000)
  tidyTimer.unref?.()
}

function friendPermissions(core) {
  const value = String(core.setting('friendPermissions') || 'danger-full-access')
  return ['read-only', 'workspace-write', 'danger-full-access'].includes(value) ? value : 'danger-full-access'
}
