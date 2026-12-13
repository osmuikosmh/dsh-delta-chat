/**
 * 2.0 renamed the tools from `delta_chat_*` to `ouk_*`. Prompts, memories and
 * habits written against the old names still call them, so every new tool is
 * also registered under its old name (disable with `legacyToolNames: false`).
 */
export function legacyName(name) {
  return String(name).startsWith('ouk_') ? `delta_chat_${String(name).slice(4)}` : ''
}

/** Register a tool definition under its new name and, unless disabled, its old one. */
export function registerTool(ctx, definition, { legacy = true } = {}) {
  const handle = ctx.tools.register(definition)
  const old = legacy ? legacyName(definition.name) : ''
  if (old && old !== definition.name) {
    const alias = {
      ...definition,
      name: old,
      description: `（旧名，等价于 ${definition.name}）${definition.description || ''}`,
    }
    try {
      ctx.tools.register(alias)
    } catch {}
  }
  return handle
}
