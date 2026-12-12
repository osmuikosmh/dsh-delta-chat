import path from 'node:path'

import { AgentBridge, serviceOf } from './agent-bridge.js'
import { composeSystemPrompt, friendPrompt, nowParts } from './persona.js'

/** person + conversation in the shape the prompt builders expect. */
export function conversationView(conversation, person) {
  return {
    chatId: conversation.chatId,
    name: conversation.name || person?.name || conversation.address || 'friend',
    addr: conversation.address || '',
    isGroup: Boolean(conversation.isGroup),
    history: conversation.history || [],
    memory: person?.memory || conversation.memory || '',
    longMemory: person?.longMemory || conversation.longMemory || '',
    memories: { ...(conversation.memories || {}), ...(person?.memories || {}) },
    mood: conversation.mood || '',
    moodAt: conversation.moodAt || 0,
    owner: Boolean(person?.isOwner || conversation.owner),
  }
}

/** The model may answer with several short messages; blank lines separate them. */
export function splitReply(text, { max = 3 } = {}) {
  const body = String(text ?? '').trim()
  if (!body || body.includes('[不回]')) return []
  return body
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, Math.max(1, max))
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

  const style = async () => core.readPrompt('persona').catch(() => '')

  const systemFor = async (person) => {
    const persona = await style()
    return composeSystemPrompt(persona, '', person?.isOwner ? '你正在和主人说话。' : '', core.displayName())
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
      sessionPrefix: 'ouk',
      permissions: person?.isOwner ? 'danger-full-access' : 'read-only',
      maxTokens: maxTokens(),
      sessionTurns: Number(core.setting('sessionTurns')) || 20,
      timeoutMs: timeoutMs(),
      // A stable fingerprint: the clock inside the prompt must not look like an
      // edit, or every turn would mint a new session.
      systemKey: () => `${person?.id || ''}:${conversation.key}`,
      onSession: (sessionId) => core.setConversationSession(conversation.key, sessionId),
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

  return async function brain(message, { conversation, person }) {
    const view = conversationView(conversation, person)
    const prompt = friendPrompt({
      chat: view,
      items: [{ text: message.message.text, name: view.name }],
      now: nowParts(),
    })
    const system = await systemFor(person)
    let text = ''
    let askMore = null
    const asText = (answer) => (typeof answer === 'string' ? answer : String(answer?.text ?? ''))
    if (ask) {
      text = asText(await ask({ prompt, system, conversation, person }))
      askMore = async () => asText(await ask({ prompt: core.setting('continueText'), system, conversation, person }))
    } else {
      const bridge = bridgeFor(conversation, person)
      if (!bridge) return []
      bridge.__system = system
      // The bridge hands back `{ text, tools, ... }`; older brains got a bare string.
      text = asText(await bridge.ask(prompt, { timeoutMs: timeoutMs() }))
      askMore = () => bridge.followup(core.setting('continueText'))
    }
    text = await finish(text, askMore)
    // Blank lines are the model's paragraph breaks, not necessarily separate
    // chat bubbles: with splitReplies off the whole answer goes out as one
    // message with its newlines intact.
    if (core.setting('splitReplies') === false) {
      const body = String(text || '').trim()
      return body && !body.includes('[不回]') ? [body] : []
    }
    return splitReply(text)
  }
}
