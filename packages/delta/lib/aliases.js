/**
 * Same rule as the core's `lib/aliases.js`, kept local so the adapter imports
 * nothing from a sibling package (a linked checkout does not guarantee the
 * core is resolvable from the adapter's own directory).
 */
export function legacyName(name) {
  return String(name).startsWith('ouk_') ? `delta_chat_${String(name).slice(4)}` : ''
}

export function registerTool(ctx, definition, { legacy = true } = {}) {
  const handle = ctx.tools.register(definition)
  const old = legacy ? legacyName(definition.name) : ''
  if (old && old !== definition.name) {
    try {
      ctx.tools.register({ ...definition, name: old, description: `（旧名，等价于 ${definition.name}）${definition.description || ''}` })
    } catch {}
  }
  return handle
}
