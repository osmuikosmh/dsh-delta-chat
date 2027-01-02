/**
 * Build the config of a background utility call (translation, judging).
 * Utility calls prefer reasoning-off, but only when the exact model advertises
 * it; forcing "off" on models that do not support it makes DSH reject the call.
 */
export async function utilityCallConfig(llm, selection) {
  const provider = selection?.provider ? String(selection.provider) : ''
  const model = selection?.model ? String(selection.model) : ''
  if (!provider || !model) return null
  const requested = String(selection?.reasoningEffort || '').trim()
  let reasoningEffort
  let efforts = null
  try {
    const info = typeof llm?.resolveModelInfo === 'function'
      ? await llm.resolveModelInfo(provider, model)
      : null
    efforts = info?.reasoning?.efforts
    if (requested && (!Array.isArray(efforts) || !efforts.length || efforts.some((effort) => effort.id === requested))) {
      reasoningEffort = requested
    }
    if (!reasoningEffort && Array.isArray(efforts) && efforts.some((effort) => effort.id === 'off')) {
      reasoningEffort = 'off'
    }
  } catch {
    if (requested) reasoningEffort = requested
  }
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
export async function askUtility({ ctx, core, system = '', prompt, images = [], maxTokens = 400, temperature = 0, purpose = 'ouk-utility', selection: selectionOverride, preset, signal = null, diagnostics = null }) {
  const llm = ctx?.get?.('llm') || ctx?.llm || null
  if (!llm?.stream) throw new Error('没有可用的判断模型')
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('请求已取消')
  const selection = selectionOverride !== undefined
    ? selectionOverride
    : (await core?.resolveUtilitySelection?.())
      || core?.utilityFor?.(core?.defaultSelection?.())
      || core?.utilitySelection?.()
      || null
  const config = await utilityCallConfig(llm, selection)
  if (!config) throw new Error('判断模型没有配置')
  const presetId = preset !== undefined ? preset : core?.setting?.('utilityPreset') || ''
  const presetText = presetId ? await core?.agentPresetPrompt?.(presetId) : ''
  const composedSystem = [presetText, system].filter(Boolean).join('\n\n')
  const content = [{ type: 'text', text: String(prompt || '') }]
  for (const image of Array.isArray(images) ? images : []) {
    if (!image) continue
    if (image.type === 'image' && image.attachment) content.push(image)
    else if (image.attachmentId) content.push({ type: 'image', attachment: image })
  }
  const stream = llm.stream({
    ...config,
    system: composedSystem,
    messages: [{ role: 'user', content }],
    maxTokens,
    temperature,
    purpose,
    ...(signal ? { signal } : {}),
  })
  const iterable = stream && typeof stream[Symbol.asyncIterator] === 'function' ? stream : await stream
  let text = ''
  const streamedBlocks = new Set()
  let blockIndex = 0
  let finish = null
  let sawReasoning = false
  for await (const chunk of iterable) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('请求已取消')
    if (!chunk) continue
    if (chunk.type === 'text-delta') {
      text += String(chunk.text ?? chunk.delta?.text ?? '')
      streamedBlocks.add(chunk.index ?? blockIndex)
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
      const index = chunk.index ?? blockIndex
      if (!streamedBlocks.has(index)) text += String(chunk.block.text || '')
    } else if (chunk.type === 'block-start') {
      blockIndex = chunk.index ?? blockIndex
    } else if (chunk.type === 'reasoning-delta') {
      sawReasoning = true
    } else if (chunk.type === 'finish') {
      finish = chunk.reason || null
    }
  }
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('请求已取消')
  if (diagnostics && typeof diagnostics === 'object') {
    diagnostics.finish = finish
    diagnostics.sawReasoning = sawReasoning
    diagnostics.textLength = text.length
  }
  return text.trim()
}
