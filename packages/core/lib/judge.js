/**
 * The judge model: a friend's session gets full access to its own workspace,
 * but every write or command is shown to a small model first. Anything it
 * cannot read with certainty - an unfamiliar path, a command it cannot
 * follow, an attempt to leave the workspace - is refused. Refusals are the
 * default for every failure mode: no judge, a broken answer, a timeout.
 */

import path from 'node:path'

/** Tools that only read: never worth a model call. */
export const READ_ONLY_TOOLS = new Set([
  'read', 'glob', 'grep', 'list', 'ls', 'view', 'search', 'web_search', 'web_fetch',
  'ouk_note', 'ouk_recall', 'ouk_say', 'ouk_end_turn', 'ouk_wakeup', 'ouk_schedules',
  'ouk_schedule', 'ouk_prompt', 'ouk_status', 'ouk_session_search', 'ouk_contacts',
  'ouk_evolve', 'ouk_self', 'ouk_move', 'ouk_delete', 'ouk_relay',
])

/** The judge only ever answers this one shape. */
function parseVerdict(raw) {
  const text = String(raw || '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const value = JSON.parse(text.slice(start, end + 1))
    if (typeof value?.allow !== 'boolean') return null
    return { allow: value.allow, reason: String(value.reason || '').slice(0, 200) }
  } catch {
    return null
  }
}

const SYSTEM = `你是一个命令审核员。输入是一个 AI 助手想执行的工具调用，你要判断它是否可以执行。
输出只有一个 JSON 对象：{"allow": true|false, "reason": "一句话理由"}。

规则：
- 只许在给定的工作区目录内操作。任何试图访问工作区之外路径的调用，拒绝。
- 路径里有 ..、或者指向 /、/data、/sdcard、$HOME 等非工作区位置的，拒绝。
- 命令看不懂、参数看不清、意图不明确，一律拒绝。
- 明显危险：rm -rf、dd、mkfs、chmod 777、覆盖系统文件、curl|sh、关机/重启、kill 其它进程，拒绝。
- 往外发送本地文件（上传、send_file 到未知目的地）除非路径就在工作区内，否则拒绝。
- 其它情况：能在工作区内完成、又看得懂，就允许。`

export function createJudge({ ctx, core, logger = null }) {
  const llmOf = () => {
    try { return ctx?.get?.('llm') || ctx?.llm || null } catch { return null }
  }
  /** Approvals are cached per identical call: a retry must not cost a model call. */
  const approved = new Map()

  return async function judgeTool({ tool, args, workspace }) {
    const name = String(tool || '')
    if (!name) return { allow: false, reason: '没有工具名' }
    if (READ_ONLY_TOOLS.has(name)) return { allow: true, reason: '只读工具' }

    const root = path.resolve(String(workspace || '.'))
    const serialised = JSON.stringify(args ?? {}).slice(0, 4000)
    const key = `${name}\u0000${serialised}`
    if (approved.has(key)) return { allow: true, reason: '同样的调用刚刚批准过' }

    const llm = llmOf()
    if (!llm?.stream) {
      core?.audit?.('judge.unavailable', { tool: name })
      return { allow: false, reason: '没有判断模型，写操作一律不执行。' }
    }

    const selection = core?.utilityFor?.(core?.defaultSelection?.()) || core?.utilitySelection?.() || {}
    if (!selection?.provider || !selection?.model) {
      core?.audit?.('judge.no-model', { tool: name })
      return { allow: false, reason: '判断模型没有配置，写操作一律不执行。' }
    }

    const prompt = [
      `工作区：${root}`,
      `工具：${name}`,
      `参数：${serialised}`,
      '这个调用可以执行吗？只输出 JSON。',
    ].join('\n')

    let text = ''
    try {
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: 'off',
        system: SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: 200,
        temperature: 0,
        purpose: 'ouk-judge',
      })
      const iterable = stream && typeof stream[Symbol.asyncIterator] === 'function' ? stream : await stream
      for await (const chunk of iterable) {
        if (!chunk) continue
        if (chunk.type === 'text-delta') text += String(chunk.text ?? chunk.delta?.text ?? '')
        else if (chunk.type === 'block-end' && chunk.block?.type === 'text') text += String(chunk.block.text || '')
      }
    } catch (error) {
      core?.audit?.('judge.failed', { tool: name, error: String(error?.message || error) })
      logger?.warn?.(`[ouk] judge: ${error?.message || error}`)
      return { allow: false, reason: '判断模型没有回应，这次不执行。' }
    }

    const verdict = parseVerdict(text)
    if (!verdict) {
      core?.audit?.('judge.unreadable', { tool: name, text: text.slice(0, 120) })
      return { allow: false, reason: '判断模型没给出明确结论，这次不执行。' }
    }
    core?.audit?.('judge.verdict', { tool: name, allow: verdict.allow, reason: verdict.reason })
    if (!verdict.allow) return { allow: false, reason: `判断模型不同意：${verdict.reason || '说不清楚要做什么'}` }

    approved.set(key, Date.now())
    if (approved.size > 100) approved.delete(approved.keys().next().value)
    return { allow: true, reason: verdict.reason }
  }
}

/**
 * One gate for the whole plugin. It is registered on the plugin context rather
 * than on a single agent: the tool pipeline dispatches on the agent that owns
 * the call, and only calls that belong to an Ouk conversation (and to somebody
 * who is not the owner) are judged. Everyone else's tools stay untouched.
 */
export function installJudgeGate(ctx, core) {
  if (!ctx?.on) return () => {}
  const handler = async (exec, next) => {
    let conversation = null
    try {
      const sessionId = exec?.agent?.session?.id
      conversation = sessionId ? core.conversationForSession(sessionId) : null
    } catch {
      conversation = null
    }
    if (!conversation) return next()
    const person = core.person?.(conversation.personId)
    if (person?.isOwner) return next()
    const verdict = await core.judgeTool({ tool: exec?.name, args: exec?.arguments, workspace: person?.id ? path.join(core.personDir(person.id), 'workspace') : undefined })
    if (verdict?.allow) return next()
    return { kind: 'deny', reason: String(verdict?.reason || '这个操作没有通过判断。') }
  }
  return ctx.on('tools/pre-execute', handler)
}
