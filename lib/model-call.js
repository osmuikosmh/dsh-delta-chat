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
