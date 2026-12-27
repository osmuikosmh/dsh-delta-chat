import { askUtility, parseJsonObject } from './model-call.js'

const MAX_ARGS_CHARS = 1400
const MAX_QUESTION_CHARS = 900
const MAX_OPTION_CHARS = 300

const CONFIRM_WORDS = new Set([
  '确定', '确认', '可以', '行', '好', '好的', '继续', '执行', '执行一次', '允许', '允许一次', '同意',
  '没问题', '是的', '对', 'ok', 'okay', 'yes', 'y', 'go', 'continue',
])
const REJECT_WORDS = new Set([
  '取消', '不要', '不行', '拒绝', '不同意', '不允许', '不执行', '算了', '停止', '停下', '别执行', '先别',
  'no', 'nope', 'cancel', 'reject', 'stop',
])

const OWNER_DECISION_SYSTEM = `你是 Ouk 的确认解释模型。主人正在回复 AI 的危险操作确认或权限申请。
只判断主人这句话是否明确同意执行申请中描述的操作，不要替主人做决定，也不要把题外话、反问或“我再想想”当作同意。
只输出一个 JSON 对象，不要 markdown：{"choice":"approve" 或 "reject" 或 "unclear", "reason":"不超过 60 字的理由"}`

const QUESTION_SYSTEM = `你是 Ouk 的提问回答助手。用户在聊天里回复了 AI 提出的问题，你要根据问题和选项理解用户的选择。
只输出一个 JSON 对象，不要 markdown：{"ready":true 或 false, "answers":[{"id":"问题 id","selected":["选项 label"],"custom":"用户自己写的回答（可选）"}],"reason":"不超过 60 字"}。
规则：
- selected 只能使用该问题给出的 label，不能编造选项；多选问题可以返回多个 label。
- 没有选项的问题，把用户原话放进 custom，selected 留空数组。
- 有选项但用户明确表达了选项之外的回答，可以同时或单独返回 custom；不要为了凑满字段编造选择。
- 用户回复无法判断对应哪些问题时，ready=false，不要放弃到随便猜一个选项。`

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('请求已取消')
  error.code = 'ABORT_ERR'
  return error
}

function promptError(message) {
  const error = new Error(message)
  error.code = 'PROMPT_NOT_SENT'
  return error
}

function operationSummary(args) {
  let text = ''
  try {
    text = JSON.stringify(args ?? {}, null, 2)
  } catch {
    text = String(args ?? '')
  }
  if (text.length <= MAX_ARGS_CHARS) return clip(text, MAX_ARGS_CHARS)
  return `${clip(text, MAX_ARGS_CHARS - 24)}…（内容已截断，共 ${text.length} 字符）`
}

function formatConfirmationPrompt({ tool, args, reason }) {
  return [
    '【AI 操作需要确认】',
    `工具：${tool}`,
    `内容：\n${operationSummary(args)}`,
    reason ? `判断模型意见：${clip(reason, 240)}` : '',
    '回复“确定”继续执行；回复“取消”放弃这次操作。',
  ].filter(Boolean).join('\n')
}

function formatPermissionPrompt(request) {
  const display = request?.displayReason
  const reason = String(display?.zh || display?.en || request?.reason || '').trim()
  return [
    '【AI 请求权限】',
    `工具：${request?.toolName || '未知工具'}`,
    reason ? `原因：${clip(reason, 600)}` : '原因：没有提供说明。',
    '这次只授权当前操作一次。回复“允许”（或“执行一次”）同意；回复“拒绝”不同意。',
  ].join('\n')
}

function formatQuestionPrompt(questions = []) {
  const lines = ['【AI 想问你】']
  questions.forEach((question, index) => {
    const header = String(question?.header || '').trim()
    lines.push(`${index + 1}. ${header ? `${header}：` : ''}${clip(question?.question, MAX_QUESTION_CHARS)}`)
    if (question?.detail) lines.push(`   ${clip(question.detail, MAX_QUESTION_CHARS)}`)
    const options = Array.isArray(question?.options) ? question.options : []
    options.forEach((option, optionIndex) => {
      const label = clip(option?.label, MAX_OPTION_CHARS)
      const description = option?.description ? ` — ${clip(option.description, MAX_OPTION_CHARS)}` : ''
      lines.push(`   ${optionIndex + 1}. ${label}${description}`)
    })
    if (options.length && question?.multiSelect) lines.push('   （这题可以多选）')
  })
  lines.push('直接回复你的选择即可，我会帮你转达。')
  return lines.join('\n')
}

function questionPayload(questions = []) {
  return questions.map((question) => ({
    id: String(question?.id ?? ''),
    question: String(question?.question ?? ''),
    ...(question?.header ? { header: String(question.header) } : {}),
    ...(question?.detail ? { detail: String(question.detail) } : {}),
    multiSelect: Boolean(question?.multiSelect),
    options: (Array.isArray(question?.options) ? question.options : []).map((option) => ({
      label: String(option?.label ?? ''),
      ...(option?.description ? { description: String(option.description) } : {}),
    })),
  }))
}

function directChoice(text) {
  const normalized = String(text || '').trim().toLowerCase().replace(/[。！!，,？?]+$/g, '')
  if (CONFIRM_WORDS.has(normalized)) return true
  if (REJECT_WORDS.has(normalized)) return false
  return null
}

function directQuestionAnswer(questions, text) {
  const single = questions.length === 1 ? questions[0] : null
  const options = Array.isArray(single?.options) ? single.options : []
  if (!single || !options.length) return null
  const value = String(text || '').trim()
  const exact = options.find((option) => String(option?.label || '').trim() === value)
  if (exact) return { answers: [{ id: String(single.id), selected: [String(exact.label)] }] }
  const numbered = /^#?([1-9]\d*)[.、)）]?$/.exec(value)
  if (numbered) {
    const option = options[Number(numbered[1]) - 1]
    if (option) return { answers: [{ id: String(single.id), selected: [String(option.label)] }] }
  }
  return null
}

function parseQuestionAnswers(questions, parsed) {
  if (!parsed || parsed.ready === false || !Array.isArray(parsed.answers)) return null
  const supplied = new Map()
  for (const answer of parsed.answers) {
    if (answer && typeof answer === 'object' && answer.id !== undefined) supplied.set(String(answer.id), answer)
  }
  const answers = []
  for (const question of questions) {
    const id = String(question?.id ?? '')
    const found = supplied.get(id)
    if (!found) return null
    const labels = new Set((Array.isArray(question?.options) ? question.options : []).map((option) => String(option?.label ?? '')))
    let selected = Array.isArray(found.selected)
      ? found.selected.map((label) => String(label)).filter((label) => labels.has(label))
      : []
    if (labels.size) {
      if (selected.length && !question?.multiSelect) selected = selected.slice(0, 1)
      if (!selected.length && !found.custom) return null
    } else {
      selected = []
    }
    const custom = typeof found.custom === 'string' && found.custom.trim() ? found.custom.trim().slice(0, 2000) : undefined
    if (!selected.length && !custom) return null
    answers.push({ id, selected, ...(custom ? { custom } : {}) })
  }
  return { answers }
}

async function interpretDecision({ ctx, core, kind, entry, text, signal }) {
  const direct = directChoice(text)
  if (direct !== null) return { status: 'answer', value: direct }
  const isPermission = kind === 'permission'
  const prompt = [
    isPermission ? '[权限申请]' : '[需要确认的操作]',
    entry.prompt,
    '[主人的回复]',
    String(text),
    '主人的回复是否明确同意执行？只输出 JSON。',
  ].join('\n')
  try {
    const raw = await askUtility({
      ctx,
      core,
      system: OWNER_DECISION_SYSTEM,
      prompt,
      maxTokens: 160,
      temperature: 0,
      purpose: 'ouk-owner-confirm',
      preset: '',
      ...(signal ? { signal } : {}),
    })
    const parsed = parseJsonObject(raw)
    const choice = String(parsed?.choice || '').toLowerCase()
    if (choice === 'approve' || choice === 'yes') return { status: 'answer', value: true }
    if (choice === 'reject' || choice === 'no') return { status: 'answer', value: false }
    return {
      status: 'clarify',
      prompt: isPermission
        ? '我没判断清楚你的意思。请明确回复“允许”或“拒绝”。'
        : '我没判断清楚你的意思。请明确回复“确定”或“取消”。',
    }
  } catch (error) {
    if (signal?.aborted) throw error
    core?.audit?.('interaction.decision_failed', { kind, error: String(error?.message || error).slice(0, 200) })
    return { status: 'reject', reason: '判断模型没有回应，无法确认主人的回答。' }
  }
}

async function interpretQuestionReply({ ctx, core, questions, text, signal }) {
  const direct = directQuestionAnswer(questions, text)
  if (direct) return { status: 'answer', value: direct }
  const prompt = [
    '[AI 提出的问题与选项]',
    JSON.stringify(questionPayload(questions), null, 2),
    '[用户的回复]',
    String(text),
    '请把用户回复对应到每个问题，只输出 JSON。',
  ].join('\n')
  try {
    const raw = await askUtility({
      ctx,
      core,
      system: QUESTION_SYSTEM,
      prompt,
      maxTokens: 500,
      temperature: 0,
      purpose: 'ouk-question-answer',
      preset: '',
      ...(signal ? { signal } : {}),
    })
    const parsed = parseJsonObject(raw)
    const answer = parseQuestionAnswers(questions, parsed)
    if (answer) return { status: 'answer', value: answer }
    return { status: 'clarify', prompt: '我没能确定你想选哪一项，请再明确回复一次你的选择。' }
  } catch (error) {
    if (signal?.aborted) throw error
    core?.audit?.('interaction.question_failed', { error: String(error?.message || error).slice(0, 200) })
    return { status: 'clarify', prompt: '判断模型暂时没有回应，请再回复一次你的选择。' }
  }
}

export function createInteractions({ ctx, core, logger = null }) {
  const queues = new Map()
  let disposed = false

  function chooseNext(key) {
    if (disposed) return
    const queue = queues.get(key)
    if (!queue || queue.active || !queue.waiting.length) return
    const entry = queue.waiting.shift()
    queue.active = entry
    if (entry.signal?.aborted) {
      settle(entry, false, abortError(entry.signal))
      return
    }
    core?.audit?.('interaction.prompt', {
      kind: entry.kind,
      adapterId: entry.conversation.adapterId,
      chatId: entry.conversation.chatId,
    })
    Promise.resolve(core.outbound.say(entry.conversation, [entry.prompt]))
      .then((sent) => {
        if (!Array.isArray(sent) || !sent.length) throw promptError('提示消息没有发出')
      })
      .catch((error) => {
        if (entry.settled) return
        core?.audit?.('interaction.prompt_failed', {
          kind: entry.kind,
          adapterId: entry.conversation.adapterId,
          chatId: entry.conversation.chatId,
          error: String(error?.message || error).slice(0, 200),
        })
        logger?.warn?.(`[ouk] interaction prompt: ${error?.message || error}`)
        settle(entry, false, error)
      })
  }

  function settle(entry, ok, value) {
    if (entry.settled) return
    entry.settled = true
    try { entry.signal?.removeEventListener?.('abort', entry.onAbort) } catch {}
    const key = entry.conversation.key
    const queue = queues.get(key)
    if (queue) {
      if (queue.active === entry) queue.active = null
      else {
        const index = queue.waiting.indexOf(entry)
        if (index >= 0) queue.waiting.splice(index, 1)
      }
    }
    if (ok) entry.resolve(value)
    else entry.reject(value)
    if (queue) {
      if (!queue.active && queue.waiting.length) chooseNext(key)
      else if (!queue.active && !queue.waiting.length) queues.delete(key)
    }
  }

  function enqueue({ kind, conversation, signal = null, prompt, senderAllowed, interpret }) {
    return new Promise((resolve, reject) => {
      if (!conversation?.key) {
        reject(new Error('没有可用的会话'))
        return
      }
      if (disposed) {
        reject(new Error('Ouk 已停止'))
        return
      }
      if (signal?.aborted) {
        reject(abortError(signal))
        return
      }
      const queue = queues.get(conversation.key) || { active: null, waiting: [] }
      queues.set(conversation.key, queue)
      const entry = {
        kind,
        conversation,
        signal,
        prompt,
        senderAllowed,
        interpret,
        resolve,
        reject,
        settled: false,
        onAbort: null,
      }
      entry.onAbort = () => settle(entry, false, abortError(signal))
      signal?.addEventListener?.('abort', entry.onAbort, { once: true })
      queue.waiting.push(entry)
      if (!queue.active) chooseNext(conversation.key)
    })
  }

  function has(conversationKey) {
    const queue = queues.get(conversationKey)
    return Boolean(queue && (queue.active || queue.waiting.length))
  }

  function pendingKind(conversationKey) {
    return queues.get(conversationKey)?.active?.kind || null
  }

  async function consume(conversation, { text, sender } = {}) {
    const entry = queues.get(conversation?.key)?.active
    if (!entry || entry.settled) return false
    if (entry.senderAllowed && !entry.senderAllowed(sender)) return false
    const reply = String(text ?? '').trim()
    if (!reply) return false
    try {
      const result = await entry.interpret({ text: reply, sender, entry })
      if (entry.settled) return true
      if (result?.status === 'answer') {
        settle(entry, true, result.value)
        return true
      }
      if (result?.status === 'reject') {
        settle(entry, false, new Error(result.reason || '已拒绝'))
        return true
      }
      const sent = await core.outbound.say(entry.conversation, [result?.prompt || '我没太明白，请再说一次。'])
      if (!Array.isArray(sent) || !sent.length) settle(entry, false, promptError('澄清消息没有发出'))
      return true
    } catch (error) {
      if (!entry.settled) {
        core?.audit?.('interaction.reply_failed', {
          kind: entry.kind,
          adapterId: entry.conversation.adapterId,
          chatId: entry.conversation.chatId,
          error: String(error?.message || error).slice(0, 200),
        })
        settle(entry, false, error)
      }
      return true
    }
  }

  function dispose(reason = 'Ouk 已停止') {
    if (disposed) return
    disposed = true
    const entries = []
    for (const queue of queues.values()) {
      if (queue.active) entries.push(queue.active)
      entries.push(...queue.waiting)
    }
    for (const entry of entries) settle(entry, false, new Error(reason))
    queues.clear()
  }

  return {
    has,
    pendingKind,
    consume,
    dispose,
    async askToolConfirmation({ conversation, tool, args, reason = '', signal = null }) {
      const entryInput = {
        kind: 'tool-confirm',
        conversation,
        signal,
        prompt: formatConfirmationPrompt({ tool, args, reason }),
        senderAllowed: (sender) => sender?.isOwner === true,
      }
      return enqueue({
        ...entryInput,
        interpret: async ({ text }) => {
          const choice = await interpretDecision({ ctx, core, kind: 'tool', entry: entryInput, text, signal })
          if (choice.status === 'answer') return { status: 'answer', value: choice.value === true }
          return choice
        },
      })
    },
    async askPermission({ conversation, request, signal = null }) {
      const entryInput = {
        kind: 'permission',
        conversation,
        signal,
        prompt: formatPermissionPrompt(request),
        senderAllowed: (sender) => sender?.isOwner === true,
      }
      return enqueue({
        ...entryInput,
        interpret: async ({ text }) => {
          const choice = await interpretDecision({ ctx, core, kind: 'permission', entry: entryInput, text, signal })
          if (choice.status === 'answer') {
            return { status: 'answer', value: choice.value === true ? 'allowed-once' : 'rejected' }
          }
          return choice
        },
      })
    },
    async askQuestion({ conversation, request, signal = null }) {
      const questions = Array.isArray(request?.questions) ? request.questions : []
      if (!questions.length) throw new Error('没有要回答的问题')
      const entryInput = {
        kind: 'question',
        conversation,
        signal,
        prompt: formatQuestionPrompt(questions),
        senderAllowed: (sender) => sender?.isBot !== true,
      }
      return enqueue({
        ...entryInput,
        interpret: async ({ text }) => interpretQuestionReply({ ctx, core, questions, text, signal }),
      })
    },
  }
}

function conversationForAgent(core, agent) {
  try {
    const sessionId = agent?.session?.id
    return sessionId ? core?.conversationForSession?.(sessionId) || null : null
  } catch {
    return null
  }
}

function auditDenied(core, kind, conversation, request) {
  core?.audit?.(kind, {
    adapterId: conversation?.adapterId,
    chatId: conversation?.chatId,
    tool: String(request?.toolName || ''),
  })
}

export function installInteractionBridges(ctx, core, { logger = null } = {}) {
  if (!ctx?.on) return () => {}
  const disposers = []

  disposers.push(ctx.on('approval/request', async (request, next) => {
    const conversation = conversationForAgent(core, request?.agent)
    if (!conversation) return next()
    const person = core.person?.(conversation.personId)
    if (!person?.isOwner) {
      auditDenied(core, 'approval.friend_denied', conversation, request)
      return 'rejected'
    }
    const interactions = core.interactions
    if (!interactions?.askPermission) return next()
    try {
      const outcome = await interactions.askPermission({ conversation, request, signal: request?.signal })
      core?.audit?.('approval.owner_decided', {
        adapterId: conversation.adapterId,
        chatId: conversation.chatId,
        tool: String(request?.toolName || ''),
        outcome,
      })
      return outcome
    } catch (error) {
      if (request?.signal?.aborted) return 'cancelled'
      core?.audit?.('approval.bridge_failed', {
        adapterId: conversation.adapterId,
        chatId: conversation.chatId,
        error: String(error?.message || error).slice(0, 200),
      })
      logger?.warn?.(`[ouk] approval bridge: ${error?.message || error}`)
      return error?.code === 'PROMPT_NOT_SENT' ? next() : 'unavailable'
    }
  }, { prepend: true }))

  disposers.push(ctx.on('user-questions/request', async (request, next) => {
    const conversation = conversationForAgent(core, request?.agent)
    if (!conversation) return next()
    const questions = Array.isArray(request?.questions) ? request.questions : []
    const approvalOnly = questions.length > 0 && questions.every((question) => question?.intent?.kind === 'approval' && question.intent.reject)
    if (approvalOnly && core.person?.(conversation.personId)?.isOwner !== true) {
      core?.audit?.('question.permission_denied', {
        adapterId: conversation.adapterId,
        chatId: conversation.chatId,
        count: questions.length,
      })
      return {
        answers: questions.map((question) => ({
          id: String(question.id),
          selected: [String(question.intent.reject)],
        })),
      }
    }
    const interactions = core.interactions
    if (!interactions?.askQuestion) return next()
    try {
      return await interactions.askQuestion({ conversation, request, signal: request?.signal })
    } catch (error) {
      if (request?.signal?.aborted) throw error
      core?.audit?.('question.bridge_failed', {
        adapterId: conversation.adapterId,
        chatId: conversation.chatId,
        error: String(error?.message || error).slice(0, 200),
      })
      logger?.warn?.(`[ouk] question bridge: ${error?.message || error}`)
      if (error?.code === 'PROMPT_NOT_SENT') return next()
      throw error
    }
  }, { prepend: true }))

  return () => {
    for (const dispose of disposers) {
      try { dispose?.() } catch {}
    }
  }
}
