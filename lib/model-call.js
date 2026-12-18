/**
 * Build the config of a background utility call (translation, judging).
 * Utility calls prefer reasoning-off, but only when the exact model advertises
 * it; forcing "off" on models that do not support it makes DSH reject the call.
 */
export async function utilityCallConfig(llm, selection) {
  const provider = selection?.provider ? String(selection.provider) : ''
  const model = selection?.model ? String(selection.model) : ''
  if (!provider || !model) return null
  let reasoningEffort
  try {
    const info = typeof llm?.resolveModelInfo === 'function'
      ? await llm.resolveModelInfo(provider, model)
      : null
    const efforts = info?.reasoning?.efforts
    if (Array.isArray(efforts) && efforts.some((effort) => effort.id === 'off')) {
      reasoningEffort = 'off'
    }
  } catch {}
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

/** First balanced JSON object in text, ignoring anything around it. */
export function firstJsonObject(text) {
  const value = String(text || '')
  const start = value.indexOf('{')
  if (start < 0) return ''
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < value.length; index += 1) {
    const char = value[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return value.slice(start, index + 1)
    }
  }
  return ''
}

export function parseJsonObject(text) {
  const body = firstJsonObject(text)
  if (!body) return null
  try {
    const value = JSON.parse(body)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** Run one small background utility call and return its plain text. */
export async function askUtility({ ctx, core, system = '', prompt, maxTokens = 400, temperature = 0, purpose = 'ouk-utility' }) {
  const llm = ctx?.get?.('llm') || ctx?.llm || null
  if (!llm?.stream) throw new Error('没有可用的判断模型')
  const selection = (await core?.resolveUtilitySelection?.())
    || core?.utilityFor?.(core?.defaultSelection?.())
    || core?.utilitySelection?.()
    || null
  const config = await utilityCallConfig(llm, selection)
  if (!config) throw new Error('判断模型没有配置')
  const stream = llm.stream({
    ...config,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt || '') }] }],
    maxTokens,
    temperature,
    purpose,
  })
  const iterable = stream && typeof stream[Symbol.asyncIterator] === 'function' ? stream : await stream
  let text = ''
  const streamedBlocks = new Set()
  let blockIndex = 0
  for await (const chunk of iterable) {
    if (!chunk) continue
    if (chunk.type === 'text-delta') {
      text += String(chunk.text ?? chunk.delta?.text ?? '')
      streamedBlocks.add(chunk.index ?? blockIndex)
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
      const index = chunk.index ?? blockIndex
      if (!streamedBlocks.has(index)) text += String(chunk.block.text || '')
    } else if (chunk.type === 'block-start') {
      blockIndex = chunk.index ?? blockIndex
    }
  }
  return text.trim()
}
