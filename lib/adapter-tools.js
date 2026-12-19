import { registerTool } from './aliases.js'

/**
 * Tools an adapter brings with it.
 *
 * The core never learns what "a relay" or "a contact list" is: the adapter
 * hands over tool definitions (name, schema, execute) and the core only does
 * the two things it owns - the on/off lifecycle and the owner gate.
 */
export function mountAdapterTools(core, record) {
  const ctx = core.ctx
  if (!ctx?.tools?.register) return []
  if (record.toolDisposers?.length) return record.toolDisposers
  const source = typeof record.adapter.tools === 'function'
    ? record.adapter.tools({ core, adapterId: record.id })
    : record.adapter.tools
  const defs = Array.isArray(source) ? source : []
  const disposers = []
  for (const def of defs) {
    if (!def || typeof def.name !== 'string' || typeof def.execute !== 'function') continue
    const access = def.access === 'friend' || def.access === 'both' ? def.access : 'owner'
    const wrapped = {
      ...def,
      execute: async (exec, args) => {
        if (access === 'owner' && !core.isOwnerExecution(exec)) {
          return { ok: false, text: 'Only the owner can do that with the transport.' }
        }
        return def.execute(exec, args)
      },
    }
    try {
      disposers.push(registerTool(ctx, wrapped))
    } catch (error) {
      core.audit('adapter.tool_failed', { adapterId: record.id, tool: def.name, error: String(error?.message || error) })
    }
  }
  record.toolDisposers = disposers
  return disposers
}

export function unmountAdapterTools(record) {
  for (const dispose of record.toolDisposers || []) {
    try { dispose() } catch {}
  }
  record.toolDisposers = []
}
