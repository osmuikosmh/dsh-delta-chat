import { appendOutgoing } from './history.js'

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
export function registerCoreTools(ctx, core) {
  const disposers = []
  const register = (definition) => {
    const handle = ctx.tools.register(definition)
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
      'Record a mood or a memory. Call it after you have said everything you want to say, as the last action of the turn. kind="mood": text is "<emotion> <intensity 1-5>/5: 10-25 words in English saying what happened and why". kind="memory": one concrete sentence in English; optional triggers surface it later.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['mood', 'memory'] },
        text: { type: 'string', description: 'Mood: emotion + intensity + 10-25 words in English. Memory: one concrete sentence.' },
        triggers: { type: 'array', items: { type: 'string' }, description: 'Memory only: keywords that should surface it later' },
        chatId: { type: 'number', description: 'Optional chat override' },
      },
      required: ['kind', 'text'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const conversation = target(args, exec)
      if (!conversation) return { ok: false, text: 'I am not in a chat right now, so there is nothing to write down.' }
      const text = String(args.text || '').trim()
      if (!text) return { ok: false, text: 'Nothing to record.' }
      if (args.kind === 'mood') {
        conversation.mood = text
        conversation.moodAt = Date.now()
        await core.save()
        return { ok: true, text: 'Mood recorded.' }
      }
      const line = text.length > 400 ? `${text.slice(0, 399)}…` : text
      conversation.memory = conversation.memory ? `${conversation.memory}\n${line}` : line
      conversation.memories ||= {}
      for (const trigger of Array.isArray(args.triggers) ? args.triggers.slice(0, 8) : []) {
        const word = String(trigger || '').trim()
        if (word) conversation.memories[word] = line
      }
      await core.save()
      return { ok: true, text: 'Added to memory.' }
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
      const text = String(args.text || '').trim()
      if (!conversation || !text) return { ok: false, text: 'Nothing to send.' }
      await core.outbound.say(conversation, [text])
      appendOutgoing(conversation, text)
      await core.save()
      return { ok: true, text: 'Sent.' }
    },
  })

  register({
    name: 'ouk_end_turn',
    description: 'End your own turn immediately. Only after the message you came to send has actually gone out.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute() {
      return { ok: true, text: 'Turn ended.' }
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
